//! StateKernel — Rust kernel (full port of src/kernel-js.js)
//!
//! Drop-in Wasm replacement for the JS kernel: same SAB, same command ring
//! protocol, same undo/spill/dynamic-field semantics. All layout constants come
//! from schema_generated.rs (auto-generated from src/schema.js).
//!
//! Concurrency model matches the JS kernel exactly:
//!   - boot() sets up views + regions, then publishes READY and bumps VERSION.
//!   - run_loop() drains the command ring (multi-slot batches consume their
//!     continuation slots), pushes changed byte offsets into the LOG ring, and
//!     bumps VERSION once per drained batch.
//!   - HDR.SHUTDOWN ends the loop cleanly (R2) instead of dying to
//!     worker.terminate() while parked in Atomics.wait.
//!
//! Views live in thread_locals (R2: no `static mut`); every Atomics result is
//! unwrapped with an expect() naming the header word. Bounds are debug_asserted
//! in the byte helpers — a bad offset here is memory corruption, not a panic to
//! be caught in prod.

mod schema_generated;
use schema_generated::*;

use js_sys::{Atomics, Int32Array, SharedArrayBuffer, Uint32Array, Uint8Array};
use std::cell::{Cell, RefCell};
use wasm_bindgen::prelude::*;

// ============================================================================
// Views (R2: thread-local instead of `static mut`)
// ============================================================================

struct Views {
    i32: Int32Array,
    u32: Uint32Array,
    u8: Uint8Array,
}

thread_local! {
    static VIEWS: RefCell<Option<Views>> = const { RefCell::new(None) };
}

#[inline(always)]
fn i32v() -> Int32Array {
    VIEWS.with_borrow(|v| {
        v.as_ref()
            .expect("i32 view missing: boot() must run before the loop")
            .i32
            .clone()
    })
}
#[inline(always)]
fn u32v() -> Uint32Array {
    VIEWS.with_borrow(|v| {
        v.as_ref()
            .expect("u32 view missing: boot() must run before the loop")
            .u32
            .clone()
    })
}
#[inline(always)]
fn u8v() -> Uint8Array {
    VIEWS.with_borrow(|v| {
        v.as_ref()
            .expect("u8 view missing: boot() must run before the loop")
            .u8
            .clone()
    })
}

// Opcode of the command being processed; stamped into undo records.
thread_local! {
    // Opcode of the command being processed; stamped into undo records.
    static CURRENT_OPCODE: Cell<u32> = const { Cell::new(0) };
}

// Undo engine module state (JS kernel's module-locals, 1:1).
thread_local! {
    static UNDO_BUILDING: Cell<bool> = const { Cell::new(false) };
    // Byte offset of the record being written, or -1.
    static PENDING_SLOT: Cell<i32> = const { Cell::new(-1) };
    // Byte offset of THIS command's record, for post-state capture.
    static POST_SLOT: Cell<i32> = const { Cell::new(-1) };
    // True while the current command's write was MERGED into an existing record.
    static UNDO_MERGED: Cell<bool> = const { Cell::new(false) };
    // Set while redo_apply replays an op, so replay records no history.
    static UNDO_SUPPRESSED: Cell<bool> = const { Cell::new(false) };
    // True while a CHECKPOINT_BEGIN..CHECKPOINT_END group is open (F3).
    static CHECKPOINTING: Cell<bool> = const { Cell::new(false) };
    // Slot of the open checkpoint's record, for the END command's post-state.
    static CHECKPOINT_SLOT: Cell<i32> = const { Cell::new(-1) };
}

// ============================================================================
// Atomics helpers (R2: expect() naming the word, never bare unwrap)
// ============================================================================

#[inline(always)]
fn a_load(a: &Int32Array, byte_off: u32, what: &str) -> i32 {
    Atomics::load(a, byte_off >> 2)
        .unwrap_or_else(|_| panic!("Atomics.load failed on {}", what))
}
#[inline(always)]
fn a_store(a: &Int32Array, byte_off: u32, value: i32, what: &str) {
    Atomics::store(a, byte_off >> 2, value)
        .unwrap_or_else(|_| panic!("Atomics.store failed on {}", what));
}
#[inline(always)]
fn a_add(a: &Int32Array, byte_off: u32, value: i32, what: &str) -> i32 {
    Atomics::add(a, byte_off >> 2, value)
        .unwrap_or_else(|_| panic!("Atomics.add failed on {}", what))
}
#[inline(always)]
fn a_notify(a: &Int32Array, byte_off: u32, what: &str) {
    Atomics::notify(a, byte_off >> 2)
        .unwrap_or_else(|_| panic!("Atomics.notify failed on {}", what));
}
#[inline(always)]
fn a_wait(a: &Int32Array, byte_off: u32, expected: i32, what: &str) {
    let _ = Atomics::wait(a, byte_off >> 2, expected)
        .unwrap_or_else(|e| panic!("Atomics.wait failed on {}: {:?}", what, e));
}

// ============================================================================
// Public API
// ============================================================================

#[wasm_bindgen]
pub fn boot(sab: SharedArrayBuffer) {
    let views = Views {
        i32: Int32Array::new(&sab),
        u32: Uint32Array::new(&sab),
        u8: Uint8Array::new(&sab),
    };
    VIEWS.with_borrow_mut(|v| *v = Some(views));

    region_init(&SLAB);
    region_init(&SPILL);
    dyn_init();

    let i32 = i32v();
    a_store(&i32, HDR_READY, 1, "READY");
    a_add(&i32, HDR_VERSION, 1, "VERSION");
    a_notify(&i32, HDR_VERSION, "VERSION");
}

#[wasm_bindgen]
pub fn run_loop() {
    let i32 = i32v();

    loop {
        // R2: dispose() sets SHUTDOWN so the loop can end cleanly instead of
        // only dying to worker.terminate() while parked in Atomics.wait.
        if a_load(&i32, HDR_SHUTDOWN, "SHUTDOWN") == 1 {
            return;
        }

        let mut head = a_load(&i32, HDR_CMD_HEAD, "CMD_HEAD");
        let mut tail = a_load(&i32, HDR_CMD_TAIL, "CMD_TAIL");

        if tail >= head {
            a_store(&i32, HDR_CMD_WAKER, 0, "CMD_WAKER");
            head = a_load(&i32, HDR_CMD_HEAD, "CMD_HEAD");
            if tail >= head {
                if a_load(&i32, HDR_SHUTDOWN, "SHUTDOWN") == 1 {
                    return;
                }
                a_wait(&i32, HDR_CMD_WAKER, 0, "CMD_WAKER");
                continue;
            }
        }

        let mut dirty = false;
        while tail < head {
            // A command returns how many ring slots it consumed, which is >1
            // for a multi-slot batch. Skipping that many is what stops the loop
            // from re-dispatching a batch's continuation slots.
            tail += process_command(cmd_slot_offset(tail as usize), tail as usize, head as usize)
                as i32;
            dirty = true;
        }
        a_store(&i32, HDR_CMD_TAIL, tail, "CMD_TAIL");

        if dirty {
            a_add(&i32, HDR_VERSION, 1, "VERSION");
            a_notify(&i32, HDR_VERSION, "VERSION");
        }
    }
}

// ============================================================================
// Byte helpers (bounds are memory safety here — debug_assert them)
// ============================================================================

#[inline(always)]
fn cmd_slot_offset(index: usize) -> usize {
    CMD_RING_OFFSET + (index & CMD_RING_LEN_MASK) * CMD_SLOT_SIZE
}
#[inline(always)]
fn log_slot_offset(index: usize) -> usize {
    LOG_RING_OFFSET + (index & LOG_RING_LEN_MASK) * LOG_SLOT_SIZE
}
#[inline(always)]
fn undo_slot_offset(index: i32) -> usize {
    UNDO_LOG_OFFSET + ((index as usize) & UNDO_RING_LEN_MASK) * UNDO_RECORD_SIZE
}

#[inline(always)]
fn read_u32_at(byte_offset: usize) -> u32 {
    debug_assert!(byte_offset + 4 <= SAB_SIZE, "u32 read OOB at {byte_offset}");
    u32v().get_index((byte_offset >> 2) as u32)
}
#[inline(always)]
fn write_u32_at(byte_offset: usize, value: u32) {
    debug_assert!(byte_offset + 4 <= SAB_SIZE, "u32 write OOB at {byte_offset}");
    u32v().set_index((byte_offset >> 2) as u32, value);
}
#[inline(always)]
fn read_u8_at(byte_offset: usize) -> u8 {
    debug_assert!(byte_offset < SAB_SIZE, "u8 read OOB at {byte_offset}");
    u8v().get_index(byte_offset as u32)
}
#[inline(always)]
fn write_u8_at(byte_offset: usize, value: u8) {
    debug_assert!(byte_offset < SAB_SIZE, "u8 write OOB at {byte_offset}");
    u8v().set_index(byte_offset as u32, value);
}

// ============================================================================
// Error reporting
// ============================================================================

fn fail(code: u32, detail: u32) {
    let i32 = i32v();
    a_store(&i32, HDR_ERROR_CODE, code as i32, "ERROR_CODE");
    a_store(&i32, HDR_ERROR_DETAIL, detail as i32, "ERROR_DETAIL");
}

fn set_dyn_status(code: u32) {
    let i32 = i32v();
    a_store(&i32, HDR_DYN_STATUS, code as i32, "DYN_STATUS");
}

// ============================================================================
// Command dispatch — returns ring slots consumed (multi-slot batches > 1)
// ============================================================================

fn process_command(slot_offset: usize, tail: usize, head: usize) -> u32 {
    let opcode = read_u32_at(slot_offset);
    CURRENT_OPCODE.set(opcode);

    match opcode {
        OP_NOOP => {}

        OP_SET_USER_NAME => {
            let byte_len = read_u32_at(slot_offset + 4) as usize;
            if byte_len > F_USER_NAME_SIZE {
                fail(ERR_BAD_ARG, byte_len as u32);
            } else {
                let name_offset = F_USER_NAME;
                undo_record_bytes(name_offset, F_USER_NAME_SIZE);
                for i in 0..F_USER_NAME_SIZE {
                    write_u8_at(name_offset + i, 0);
                }
                let copy_len = byte_len.min(F_USER_NAME_SIZE);
                for i in 0..copy_len {
                    let b = read_u8_at(slot_offset + CMD_SLOT_PAYLOAD + i);
                    write_u8_at(name_offset + i, b);
                }
                log_change(F_USER_NAME as u32);
                recalculate_permissions();
                undo_record_post_bytes(name_offset, F_USER_NAME_SIZE);
                undo_commit();
            }
        }

        OP_SET_USER_AGE => {
            undo_record_u32(F_USER_AGE);
            let new_age = read_u32_at(slot_offset + 4);
            write_u32_at(F_USER_AGE, new_age);
            log_change(F_USER_AGE as u32);
            recalculate_permissions();
            undo_record_post_u32(F_USER_AGE);
            undo_commit();
        }

        OP_INCREMENT_COUNTER => {
            undo_record_u32(F_COUNTER);
            let current = read_u32_at(F_COUNTER);
            write_u32_at(F_COUNTER, current.wrapping_add(1));
            log_change(F_COUNTER as u32);
            undo_record_post_u32(F_COUNTER);
            undo_commit();
        }

        OP_RESET => {
            undo_record_reset();
            reset_fixed_fields();
            recalculate_permissions();
            undo_commit();
        }

        OP_SET_NUMERIC => {
            // Generic numeric write: arg0=field offset, arg1=value bits (low
            // word), arg2=high word (f64 only). Width + validation come from
            // the field def.
            let field_offset = read_u32_at(slot_offset + 4) as usize;
            let lo = read_u32_at(slot_offset + 8);
            let hi = read_u32_at(slot_offset + 12);
            set_numeric_field(field_offset, lo, hi);
        }

        OP_SLAB_REALLOC_WRITE => {
            let field_offset = read_u32_at(slot_offset + 4) as usize;
            let byte_len = read_u32_at(slot_offset + 8) as usize;
            if byte_len > CMD_FIRST_PAYLOAD {
                fail(ERR_BAD_ARG, byte_len as u32);
            } else {
                undo_record_slab_pre(field_offset);
                if slab_write(field_offset, slot_offset + CMD_SLOT_PAYLOAD, byte_len) {
                    log_change(field_offset as u32);
                    undo_record_slab_post(field_offset);
                } else {
                    // The failed write may have mutated state (slab_write frees
                    // the old block before allocating, leaving the field
                    // cleared). Record the actual post-state so a merged
                    // record's redo cannot replay a stale pre-failure POST.
                    undo_record_slab_post(field_offset);
                }
                undo_commit();
            }
        }

        OP_SLAB_MULTI_WRITE => {
            let field_offset = read_u32_at(slot_offset + 4) as usize;
            let total_bytes = read_u32_at(slot_offset + 8) as usize;
            let slot_count = read_u32_at(slot_offset + 12) as usize;
            if !valid_batch(total_bytes, slot_count, tail, head) {
                return 1;
            }

            undo_record_slab_pre(field_offset);
            if write_assembled(field_offset, slot_offset, tail, slot_count, total_bytes) {
                log_change(field_offset as u32);
                undo_record_slab_post(field_offset);
            }
            undo_commit();
            return slot_count as u32; // consumes its own continuation slots
        }

        OP_CONTINUATION => {
            // Reached only if a batch was mis-framed (the dispatcher above
            // normally consumes these). Never expected, never silent.
            fail(ERR_BAD_OPCODE, OP_CONTINUATION);
        }

        OP_LIST_PUSH => {
            list_command(read_u32_at(slot_offset + 4) as usize, 0, read_u32_at(slot_offset + 8) as u32, 0);
        }
        OP_LIST_POP => {
            list_command(read_u32_at(slot_offset + 4) as usize, 1, 0, 0);
        }
        OP_LIST_SET_AT => {
            list_command(
                read_u32_at(slot_offset + 4) as usize,
                2,
                read_u32_at(slot_offset + 8),
                read_u32_at(slot_offset + 12),
            );
        }
        OP_LIST_CLEAR => {
            list_command(read_u32_at(slot_offset + 4) as usize, 3, 0, 0);
        }

        OP_DEFINE_FIELD => {
            let type_code = read_u32_at(slot_offset + 4);
            let size = read_u32_at(slot_offset + 8);
            let name_hash = read_u32_at(slot_offset + 12);
            let name_hash2 = read_u32_at(slot_offset + 16);
            let name_len = read_u32_at(slot_offset + 20);
            dyn_define_field(name_hash, name_hash2, type_code, size, name_len);
            log_change(HDR_DYN_COUNT);
            undo_commit();
        }

        OP_SET_DYNAMIC => {
            // 4-byte numeric dynamic fields: U32 verbatim, F32/I32 bit-cast,
            // BOOL normalized to 0/1. Str/slab/undefined are rejected.
            let name_hash = read_u32_at(slot_offset + 4);
            let value = read_u32_at(slot_offset + 8);
            match dyn_find_entry(name_hash) {
                None => fail(ERR_DYN_NOT_FOUND, name_hash),
                Some(entry) => {
                    let t = dyn_type_of(entry.packed);
                    if t != DYN_TYPE_U32
                        && t != DYN_TYPE_F32
                        && t != DYN_TYPE_I32
                        && t != DYN_TYPE_BOOL
                    {
                        fail(ERR_FIELD_TYPE_MISMATCH, name_hash);
                    } else {
                        let v = if t == DYN_TYPE_BOOL {
                            if value != 0 { 1 } else { 0 }
                        } else {
                            value
                        };
                        write_u32_at(entry.offset, v);
                        log_change(entry.offset as u32);
                        undo_commit();
                    }
                }
            }
        }

        OP_SET_DYNAMIC_F64 => {
            let name_hash = read_u32_at(slot_offset + 4);
            let lo = read_u32_at(slot_offset + 8);
            let hi = read_u32_at(slot_offset + 12);
            match dyn_find_entry(name_hash) {
                None => fail(ERR_DYN_NOT_FOUND, name_hash),
                Some(entry) => {
                    if dyn_type_of(entry.packed) != DYN_TYPE_F64 {
                        fail(ERR_FIELD_TYPE_MISMATCH, name_hash);
                    } else {
                        write_u32_at(entry.offset, lo);
                        write_u32_at(entry.offset + 4, hi);
                        log_change(entry.offset as u32);
                        undo_commit();
                    }
                }
            }
        }

        OP_SET_DYNAMIC_STR => {
            let name_hash = read_u32_at(slot_offset + 4);
            let byte_len = read_u32_at(slot_offset + 8) as usize;
            match dyn_find_entry(name_hash) {
                None => fail(ERR_DYN_NOT_FOUND, name_hash),
                Some(entry) => {
                    if dyn_type_of(entry.packed) != DYN_TYPE_STR {
                        fail(ERR_FIELD_TYPE_MISMATCH, name_hash);
                    } else {
                        let size = dyn_size_of(entry.packed) as usize;
                        if byte_len > size {
                            fail(ERR_BAD_ARG, byte_len as u32);
                        } else {
                            for i in 0..size {
                                write_u8_at(entry.offset + i, 0);
                            }
                            for i in 0..byte_len {
                                let b = read_u8_at(slot_offset + CMD_SLOT_PAYLOAD + i);
                                write_u8_at(entry.offset + i, b);
                            }
                            log_change(entry.offset as u32);
                            undo_commit();
                        }
                    }
                }
            }
        }

        OP_SET_DYNAMIC_SLAB => {
            let name_hash = read_u32_at(slot_offset + 4);
            let total_bytes = read_u32_at(slot_offset + 8) as usize;
            let slot_count = read_u32_at(slot_offset + 12) as usize;
            let entry = dyn_find_entry(name_hash);
            match entry {
                // The batch physically occupies slot_count slots regardless of
                // success: every failure path must consume them (return
                // slot_count), or the leftover CONTINUATION slots get
                // re-dispatched as bogus commands.
                None => {
                    fail(ERR_DYN_NOT_FOUND, name_hash);
                    return slot_count as u32;
                }
                Some(entry) => {
                    if dyn_type_of(entry.packed) != DYN_TYPE_SLAB {
                        fail(ERR_FIELD_TYPE_MISMATCH, name_hash);
                        return slot_count as u32;
                    }
                    if !valid_batch(total_bytes, slot_count, tail, head) {
                        return slot_count as u32;
                    }
                    if !write_assembled(entry.offset, slot_offset, tail, slot_count, total_bytes) {
                        undo_commit();
                        return slot_count as u32;
                    }
                    log_change(entry.offset as u32);
                    undo_commit();
                    return slot_count as u32;
                }
            }
        }

        OP_CHECKPOINT_BEGIN => {
            if CHECKPOINTING.get() {
                fail(ERR_BAD_ARG, 0); // nested checkpoints are not supported
            } else if undo_record_checkpoint() {
                CHECKPOINTING.set(true);
            }
        }

        OP_CHECKPOINT_END => {
            if !CHECKPOINTING.get() {
                fail(ERR_BAD_ARG, 0); // no open checkpoint
            } else {
                CHECKPOINTING.set(false);
                undo_record_checkpoint_post();
                undo_commit();
            }
        }

        OP_UNDO => {
            undo_apply();
        }

        OP_REDO => {
            redo_apply();
        }

        _ => {
            fail(ERR_BAD_OPCODE, opcode);
        }
    }

    1
}

// ============================================================================
// Field metadata (schema.js FIELDS, 1:1)
// ============================================================================

#[derive(Clone, Copy, PartialEq, Eq)]
enum FieldKind {
    /// 4-byte word (u32, i32 bit-cast, f32 bit-cast, bool 0/1).
    U32,
    /// Fixed byte field (user_name): contents live at the field offset.
    Bytes,
    /// Slab pointer field: [u32 offset, u32 byteLength].
    Slab,
    /// List field: [u32 slabOffset, u32 count, u32 capacity].
    List,
    /// 8-byte float (price, last_seen): low/high u32 words, 8-byte aligned.
    F64,
}

struct FieldDef {
    offset: usize,
    kind: FieldKind,
    /// Fixed size for U32/Bytes; element size for List; 0 for Slab.
    elem: usize,
    max_len: usize,
}

const FIELD_DEFS: [FieldDef; 13] = [
    FieldDef { offset: F_USER_ID, kind: FieldKind::U32, elem: 4, max_len: 1 },
    FieldDef { offset: F_USER_NAME, kind: FieldKind::Bytes, elem: 1, max_len: F_USER_NAME_SIZE },
    FieldDef { offset: F_USER_AGE, kind: FieldKind::U32, elem: 4, max_len: 1 },
    FieldDef { offset: F_COUNTER, kind: FieldKind::U32, elem: 4, max_len: 1 },
    FieldDef { offset: F_PERMISSIONS, kind: FieldKind::U32, elem: 4, max_len: 1 },
    FieldDef { offset: F_USER_BIO, kind: FieldKind::Slab, elem: 0, max_len: 0 },
    FieldDef { offset: F_SCORES, kind: FieldKind::List, elem: 4, max_len: 256 },
    FieldDef { offset: F_BALANCE, kind: FieldKind::U32, elem: 4, max_len: 1 },
    FieldDef { offset: F_DELTA, kind: FieldKind::U32, elem: 4, max_len: 1 },
    FieldDef { offset: F_ACTIVE, kind: FieldKind::U32, elem: 4, max_len: 1 },
    FieldDef { offset: F_PRICE, kind: FieldKind::F64, elem: 8, max_len: 1 },
    FieldDef { offset: F_TAGS, kind: FieldKind::Slab, elem: 0, max_len: 0 },
    FieldDef { offset: F_LAST_SEEN, kind: FieldKind::F64, elem: 8, max_len: 1 },
];

fn field_def_for_offset(field_offset: usize) -> Option<&'static FieldDef> {
    FIELD_DEFS.iter().find(|f| f.offset == field_offset)
}

/// Generic numeric write used by OP_SET_NUMERIC: 4-byte kinds take the value
/// bits verbatim (f32/i32 bit-cast, bool normalized), f64 writes lo+hi.
fn set_numeric_field(field_offset: usize, lo: u32, hi: u32) {
    let def = match field_def_for_offset(field_offset) {
        Some(d) if matches!(d.kind, FieldKind::U32 | FieldKind::F64) => d,
        _ => {
            fail(ERR_FIELD_TYPE_MISMATCH, field_offset as u32);
            return;
        }
    };
    if def.kind == FieldKind::F64 {
        undo_record_bytes(field_offset, 8);
        write_u32_at(field_offset, lo);
        write_u32_at(field_offset + 4, hi);
        log_change(field_offset as u32);
        undo_record_post_bytes(field_offset, 8);
    } else {
        undo_record_u32(field_offset);
        let v = if field_offset == F_ACTIVE {
            if lo != 0 { 1 } else { 0 }
        } else {
            lo
        };
        write_u32_at(field_offset, v);
        log_change(field_offset as u32);
        undo_record_post_u32(field_offset);
    }
    undo_commit();
}

/// Variable-length fixed fields (slab + list), in declaration order.
const VAR_FIELDS: [usize; 3] = [F_USER_BIO, F_SCORES, F_TAGS];

// ============================================================================
// DERIVED STATE
// ============================================================================

fn recalculate_permissions() {
    let age = read_u32_at(F_USER_AGE);

    let mut has_name = false;
    for i in 0..F_USER_NAME_SIZE {
        if read_u8_at(F_USER_NAME + i) != 0 {
            has_name = true;
            break;
        }
    }

    let mut mask: u32 = 0;
    if age >= 18 {
        mask |= PERM_ADULT;
    }
    if has_name {
        mask |= PERM_NAMED;
    }
    if age >= 65 {
        mask |= PERM_ELDER;
    }

    let perm_offset = F_PERMISSIONS;
    if read_u32_at(perm_offset) != mask {
        write_u32_at(perm_offset, mask);
        log_change(perm_offset as u32);
    }
}

/// Zero the fixed schema fields and release their slab/list blocks.
fn reset_fixed_fields() {
    write_u32_at(F_USER_ID, 0);
    for i in 0..F_USER_NAME_SIZE {
        write_u8_at(F_USER_NAME + i, 0);
    }
    write_u32_at(F_USER_AGE, 0);
    write_u32_at(F_COUNTER, 0);
    write_u32_at(F_BALANCE, 0);
    write_u32_at(F_DELTA, 0);
    write_u32_at(F_ACTIVE, 0);
    write_u32_at(F_PRICE, 0);
    write_u32_at(F_PRICE + 4, 0);
    write_u32_at(F_LAST_SEEN, 0);
    write_u32_at(F_LAST_SEEN + 4, 0);

    log_change(F_USER_ID as u32);
    log_change(F_USER_NAME as u32);
    log_change(F_USER_AGE as u32);
    log_change(F_COUNTER as u32);
    log_change(F_BALANCE as u32);
    log_change(F_DELTA as u32);
    log_change(F_ACTIVE as u32);
    log_change(F_PRICE as u32);
    log_change(F_LAST_SEEN as u32);

    for &off in VAR_FIELDS.iter() {
        let def = field_def_for_offset(off).expect("VAR_FIELDS entry must have a def");
        let cur = read_u32_at(off);
        // Free by the stored requested length so alloc and free agree on the class.
        if cur != 0 {
            let requested_len = requested_len_of(off, def);
            region_free(&SLAB, cur, requested_len);
        }
        write_u32_at(off, 0);
        write_u32_at(off + 4, 0);
        if def.kind == FieldKind::List {
            write_u32_at(off + 8, 0);
        }
        log_change(off as u32);
    }
}

/// The byte length originally requested when the field's block was allocated.
/// slab: the stored payload length. list: capacity * elementSize.
fn requested_len_of(field_offset: usize, def: &FieldDef) -> usize {
    match def.kind {
        FieldKind::List => read_u32_at(field_offset + 8) as usize * def.elem,
        _ => read_u32_at(field_offset + 4) as usize,
    }
}

// ============================================================================
// CHANGE LOG WRITER
// ============================================================================

/// Bounded spin so a wedged UI thread cannot hang the kernel forever.
const LOG_SPIN_LIMIT: u32 = 50_000_000;

fn log_change(offset: u32) {
    let i32 = i32v();
    // Bounded wait: a full LOG ring means the UI thread is not draining (tight
    // sync send loops starve the pump). Spinning here burns worker CPU for the
    // spin's whole duration - fail fast instead so the store surfaces
    // LOG_OVERFLOW and the send loop's yield points let the pump catch up.
    // (5e7 iterations measured ~400ms of burned CPU per stall; 1e5 is ~1ms.)
    let mut spins = 0u32;
    loop {
        let head = a_load(&i32, HDR_LOG_HEAD, "LOG_HEAD");
        let tail = a_load(&i32, HDR_LOG_TAIL, "LOG_TAIL");
        if head.wrapping_sub(tail) < LOG_RING_LEN as i32 {
            write_u32_at(log_slot_offset(head as usize), offset);
            a_store(&i32, HDR_LOG_HEAD, head + 1, "LOG_HEAD");
            return;
        }
        spins += 1;
        if spins > 100_000 {
            fail(ERR_LOG_OVERFLOW, offset); // log overflow: UI not draining
            return;
        }
    }
}

// ============================================================================
// REGION ALLOCATOR (slab heap + spill arena — one code path, like the JS kernel)
// ============================================================================

struct Region {
    header: usize,
    start: usize,
    end: usize,
}

const SLAB: Region = Region { header: SLAB_OFFSET, start: SLAB_HEAP_OFFSET, end: SLAB_HEAP_END };
const SPILL: Region = Region { header: SPILL_OFFSET, start: SPILL_HEAP_OFFSET, end: SPILL_HEAP_END };

fn region_init(r: &Region) {
    write_u32_at(r.header, r.start as u32);
    for c in 0..SLAB_NUM_CLASSES {
        write_u32_at(r.header + 4 + c * 4, 0);
    }
}

/// Size-class block size covering `length`, or 0 when it exceeds the max class.
fn slab_block_size(length: usize) -> usize {
    for c in 0..SLAB_NUM_CLASSES {
        if SLAB_SIZE_CLASSES[c] >= length {
            return SLAB_SIZE_CLASSES[c];
        }
    }
    0
}

fn region_alloc(r: &Region, length: usize) -> u32 {
    // Zero-length allocations are refused: slab_block_size(0) would hand out a
    // 16-byte block that region_free (which no-ops on length 0) could never
    // reclaim - a permanent arena leak.
    if length == 0 {
        return 0;
    }
    let block_size = slab_block_size(length);
    if block_size == 0 {
        return 0;
    }

    let mut class_idx = 0usize;
    while SLAB_SIZE_CLASSES[class_idx] != block_size {
        class_idx += 1;
    }

    let free_list_addr = r.header + 4 + class_idx * 4;
    let free_head = read_u32_at(free_list_addr);
    if free_head != 0 {
        let next_ptr = read_u32_at(free_head as usize);
        write_u32_at(free_list_addr, next_ptr);
        return free_head;
    }

    let bump_ptr = read_u32_at(r.header);
    if (bump_ptr as usize) + block_size > r.end {
        return 0;
    }
    write_u32_at(r.header, bump_ptr + block_size as u32);
    bump_ptr
}

/// Free a block. `length` MUST be the length originally requested at allocation
/// time — passing the used length instead lands the block on a smaller class
/// and leaks the remainder permanently.
fn region_free(r: &Region, offset: u32, length: usize) {
    if offset == 0 || length == 0 {
        return;
    }
    let block_size = slab_block_size(length);
    if block_size == 0 {
        fail(ERR_BAD_ARG, length as u32);
        return;
    }
    let mut class_idx = 0usize;
    while SLAB_SIZE_CLASSES[class_idx] != block_size {
        class_idx += 1;
    }
    let free_list_addr = r.header + 4 + class_idx * 4;
    let prev_head = read_u32_at(free_list_addr);
    write_u32_at(offset as usize, prev_head);
    write_u32_at(free_list_addr, offset);
}

// ============================================================================
// SLAB FIELD WRITES
// ============================================================================

/// Write a payload into a slab-pointer field ([u32 slabOffset, u32 byteLength]).
/// Frees the old block, allocates a new one, copies, publishes the pointer.
/// Returns false on allocation failure (field left cleared).
fn slab_write(field_offset: usize, src_offset: usize, payload_len: usize) -> bool {
    let old_offset = read_u32_at(field_offset);
    let old_length = read_u32_at(field_offset + 4) as usize;
    if old_offset != 0 {
        region_free(&SLAB, old_offset, old_length);
    }
    write_u32_at(field_offset, 0);
    write_u32_at(field_offset + 4, 0);

    if payload_len == 0 {
        return true;
    }

    let new_offset = region_alloc(&SLAB, payload_len);
    if new_offset == 0 {
        fail(ERR_SLAB_OOM, payload_len as u32);
        return false;
    }
    for i in 0..payload_len {
        let b = read_u8_at(src_offset + i);
        write_u8_at(new_offset as usize + i, b);
    }
    write_u32_at(field_offset, new_offset);
    write_u32_at(field_offset + 4, payload_len as u32);
    true
}

/// Rebuild a field's block from a copy at `src_offset` and repoint the field.
fn slab_restore(field_offset: usize, src_offset: usize, src_len: usize) -> bool {
    let cur = read_u32_at(field_offset);
    if cur != 0 {
        region_free(&SLAB, cur, read_u32_at(field_offset + 4) as usize);
    }
    write_u32_at(field_offset, 0);
    write_u32_at(field_offset + 4, 0);

    if src_len == 0 {
        return true;
    }
    let off = region_alloc(&SLAB, src_len);
    if off == 0 {
        fail(ERR_SLAB_OOM, src_len as u32);
        return false;
    }
    for i in 0..src_len {
        let b = read_u8_at(src_offset + i);
        write_u8_at(off as usize + i, b);
    }
    write_u32_at(field_offset, off);
    write_u32_at(field_offset + 4, src_len as u32);
    true
}

/// Validate a multi-slot batch's self-description before reading it. The client
/// publishes header + continuations as one atomic batch, so `head` bounds them.
fn valid_batch(total_bytes: usize, slot_count: usize, tail: usize, head: usize) -> bool {
    let expect = if total_bytes <= CMD_FIRST_PAYLOAD {
        1
    } else {
        1 + (total_bytes - CMD_FIRST_PAYLOAD).div_ceil(CMD_CONT_PAYLOAD)
    };
    if expect != slot_count || tail + slot_count > head {
        fail(ERR_BAD_ARG, slot_count as u32);
        return false;
    }
    true
}

/// Assemble a multi-slot payload into a slab-pointer field.
fn write_assembled(
    field_offset: usize,
    slot_offset: usize,
    tail: usize,
    slot_count: usize,
    total_bytes: usize,
) -> bool {
    let old_offset = read_u32_at(field_offset);
    let old_length = read_u32_at(field_offset + 4) as usize;
    if old_offset != 0 {
        region_free(&SLAB, old_offset, old_length);
    }
    write_u32_at(field_offset, 0);
    write_u32_at(field_offset + 4, 0);

    if total_bytes == 0 {
        return true;
    }

    let new_offset = region_alloc(&SLAB, total_bytes);
    if new_offset == 0 {
        fail(ERR_SLAB_OOM, total_bytes as u32);
        return false;
    }

    let mut written = 0usize;
    let first_len = total_bytes.min(CMD_FIRST_PAYLOAD);
    for i in 0..first_len {
        let b = read_u8_at(slot_offset + CMD_SLOT_PAYLOAD + i);
        write_u8_at(new_offset as usize + i, b);
    }
    written += first_len;

    let mut s = 1usize;
    while s < slot_count && written < total_bytes {
        let cont_slot = cmd_slot_offset(tail + s);
        let chunk_len = CMD_CONT_PAYLOAD.min(total_bytes - written);
        for i in 0..chunk_len {
            let b = read_u8_at(cont_slot + 4 + i);
            write_u8_at(new_offset as usize + written + i, b);
        }
        written += chunk_len;
        s += 1;
    }

    write_u32_at(field_offset, new_offset);
    write_u32_at(field_offset + 4, total_bytes as u32);
    true
}

// ============================================================================
// DYNAMIC FIELD REGISTRY
// ============================================================================

fn dyn_init() {
    let i32 = i32v();
    a_store(&i32, HDR_DYN_BUMP, DYN_DATA_OFFSET as i32, "DYN_BUMP");
    a_store(&i32, HDR_DYN_COUNT, 0, "DYN_COUNT");
    set_dyn_status(ERR_NONE);
}

struct DynEntry {
    offset: usize,
    packed: u32,
}

fn dyn_find_entry(name_hash: u32) -> Option<DynEntry> {
    let count = i32v().get_index(HDR_DYN_COUNT >> 2);
    for n in 0..count as usize {
        let entry_off = DYN_REGISTRY_OFFSET + n * DYN_ENTRY_SIZE;
        if read_u32_at(entry_off) == name_hash {
            return Some(DynEntry {
                offset: read_u32_at(entry_off + 8) as usize,
                packed: read_u32_at(entry_off + 4),
            });
        }
    }
    None
}

fn dyn_pack_type_size(type_code: u32, size: u32) -> u32 {
    (type_code & 0xf) | ((size & 0x0fff_ffff) << 4)
}
fn dyn_type_of(packed: u32) -> u32 {
    packed & 0xf
}
fn dyn_size_of(packed: u32) -> u32 {
    (packed >> 4) & 0x0fff_ffff
}

/// Define a dynamic field. Entry layout: [nameHash, packed(type,size), offset, nameHash2].
/// Identity is the (nameHash, nameHash2) pair: both equal = same name, primary
/// equal but secondary differs = a real FNV-1a collision, which is refused.
fn dyn_define_field(name_hash: u32, name_hash2: u32, type_code: u32, size: u32, name_len: u32) {
    set_dyn_status(ERR_NONE);

    let mut bad: u32 = 0;
    if name_len == 0 || name_len > DYN_MAX_NAME_BYTES as u32 {
        bad = ERR_NAME_TOO_LONG;
    } else if type_code > DYN_TYPE_BOOL {
        bad = ERR_BAD_ARG;
    } else if size == 0 || size > DYN_DATA_SIZE as u32 {
        bad = ERR_DEFINE_BAD_SIZE;
    }
    if bad != 0 {
        fail(bad, name_len);
        set_dyn_status(bad);
        return;
    }

    // Numerics are fixed-width; only str/slab take the caller's size.
    let width: usize = match type_code {
        DYN_TYPE_F64 => 8,
        DYN_TYPE_STR | DYN_TYPE_SLAB => size as usize,
        _ => 4,
    };

    let count = i32v().get_index(HDR_DYN_COUNT >> 2) as usize;

    for n in 0..count {
        let entry_off = DYN_REGISTRY_OFFSET + n * DYN_ENTRY_SIZE;
        if read_u32_at(entry_off) != name_hash {
            continue;
        }
        let status = if read_u32_at(entry_off + 12) == name_hash2 {
            ERR_DEFINE_EXISTS
        } else {
            ERR_DEFINE_NAME_COLLISION
        };
        fail(status, name_hash);
        set_dyn_status(status);
        return;
    }

    if count >= DYN_MAX_FIELDS {
        fail(ERR_DEFINE_REGISTRY_FULL, DYN_MAX_FIELDS as u32);
        set_dyn_status(ERR_DEFINE_REGISTRY_FULL);
        return;
    }

    let bump_raw = i32v().get_index(HDR_DYN_BUMP >> 2) as usize;
    let bump = if width == 8 { (bump_raw + 7) & !7 } else { bump_raw };
    if bump + width > DYN_DATA_OFFSET + DYN_DATA_SIZE {
        fail(ERR_DEFINE_OOM, width as u32);
        set_dyn_status(ERR_DEFINE_OOM);
        return;
    }

    let data_offset = bump;
    a_store(&i32v(), HDR_DYN_BUMP, (bump + width) as i32, "DYN_BUMP");
    for i in 0..width {
        write_u8_at(data_offset + i, 0);
    }

    let entry_off = DYN_REGISTRY_OFFSET + count * DYN_ENTRY_SIZE;
    let packed_size = match type_code {
        DYN_TYPE_STR | DYN_TYPE_SLAB => size,
        _ => width as u32,
    };
    write_u32_at(entry_off, name_hash);
    write_u32_at(entry_off + 4, dyn_pack_type_size(type_code, packed_size));
    write_u32_at(entry_off + 8, data_offset as u32);
    write_u32_at(entry_off + 12, name_hash2);
    // DYN_COUNT advances last: a UI reader never observes a half-written entry.
    a_store(&i32v(), HDR_DYN_COUNT, (count + 1) as i32, "DYN_COUNT");
}

// ============================================================================
// LIST OPERATIONS
// ============================================================================

fn list_command(field_offset: usize, op: u8, a: u32, b: u32) {
    let def = match field_def_for_offset(field_offset) {
        Some(d) if d.kind == FieldKind::List => d,
        _ => {
            fail(ERR_FIELD_TYPE_MISMATCH, field_offset as u32);
            return;
        }
    };

    match op {
        0 => list_push(field_offset, a, def),
        1 => list_pop(field_offset),
        2 => list_set_at(field_offset, a, b, def),
        _ => list_clear(field_offset, def),
    }
    log_change(field_offset as u32);
    undo_commit();
}

fn list_push(field_offset: usize, value: u32, def: &FieldDef) {
    let elem_size = def.elem;
    let max_len = def.max_len;

    let slab_off = read_u32_at(field_offset);
    let count = read_u32_at(field_offset + 4) as usize;
    let capacity = read_u32_at(field_offset + 8) as usize;

    if count >= max_len {
        fail(ERR_LIST_MAX_LEN, max_len as u32);
        return;
    }

    if slab_off != 0 && count < capacity {
        // In place — the only allocation-free list mutation.
        if undo_reserve(field_offset) {
            write_u32_at(PENDING_SLOT.get() as usize + UNDO_REC_TYPE, UNDO_TYPE_LIST);
            write_u32_at(PENDING_SLOT.get() as usize + UNDO_REC_KIND, UNDO_LIST_PUSH);
            write_u32_at(PENDING_SLOT.get() as usize + UNDO_REC_AUX0, count as u32);
            write_u32_at(PENDING_SLOT.get() as usize + UNDO_REC_AUX4, value);
            undo_advance();
        }
        write_u32_at(slab_off as usize + count * elem_size, value);
        write_u32_at(field_offset + 4, (count + 1) as u32);
        return;
    }

    // Grow: double capacity (min 8), copy existing, append, swap the pointer.
    let new_cap = (capacity.saturating_mul(2).max(8)).min(max_len);
    let new_off = region_alloc(&SLAB, new_cap * elem_size);
    if new_off == 0 {
        fail(ERR_SLAB_OOM, (new_cap * elem_size) as u32);
        return;
    }

    let pre_len = count * elem_size;
    let mut spill_off: u32 = 0;
    // Only copy the pre-state when a record will actually reference it; with
    // undo disabled (or suppressed during redo replay / inside a checkpoint) an
    // unconditional alloc would leak an unreferenced spill block.
    if pre_len > 0 && undo_is_enabled() {
        spill_off = region_alloc(&SPILL, pre_len);
        if spill_off == 0 {
            // Without the copy, undo of this growth could not rebuild the old list.
            fail(ERR_SPILL_OOM, pre_len as u32);
            region_free(&SLAB, new_off, new_cap * elem_size);
            return;
        }
        for i in 0..pre_len {
            let b = read_u8_at(slab_off as usize + i);
            write_u8_at(spill_off as usize + i, b);
        }
    }

    // Copy the existing elements into the fresh block before appending. Without
    // this the grown list reads back zeroed below the high-water mark.
    for i in 0..pre_len {
        let b = read_u8_at(slab_off as usize + i);
        write_u8_at(new_off as usize + i, b);
    }
    write_u32_at(new_off as usize + count * elem_size, value);

    if undo_reserve(field_offset) {
        let slot = PENDING_SLOT.get() as usize;
        write_u32_at(slot + UNDO_REC_TYPE, UNDO_TYPE_LIST);
        write_u32_at(slot + UNDO_REC_KIND, UNDO_LIST_PUSH_GROW);
        write_u32_at(slot + UNDO_REC_PRE_OFF, spill_off);
        write_u32_at(slot + UNDO_REC_PRE_LEN, pre_len as u32);
        write_u32_at(slot + UNDO_REC_AUX0, count as u32);
        write_u32_at(slot + UNDO_REC_AUX1, capacity as u32);
        write_u32_at(slot + UNDO_REC_AUX4, value);
        undo_advance();
    }

    // The old block is freed now, not at eviction: the record holds its own copy.
    if slab_off != 0 {
        region_free(&SLAB, slab_off, capacity * elem_size);
    }

    write_u32_at(field_offset, new_off);
    write_u32_at(field_offset + 4, (count + 1) as u32);
    write_u32_at(field_offset + 8, new_cap as u32);
}

fn list_pop(field_offset: usize) {
    let count = read_u32_at(field_offset + 4);
    if count == 0 {
        return;
    }

    if undo_reserve(field_offset) {
        let slot = PENDING_SLOT.get() as usize;
        write_u32_at(slot + UNDO_REC_TYPE, UNDO_TYPE_LIST);
        write_u32_at(slot + UNDO_REC_KIND, UNDO_LIST_POP);
        write_u32_at(slot + UNDO_REC_AUX0, count);
        undo_advance();
    }
    write_u32_at(field_offset + 4, count - 1);
}

fn list_set_at(field_offset: usize, index: u32, value: u32, def: &FieldDef) {
    let count = read_u32_at(field_offset + 4);
    if index >= count {
        fail(ERR_LIST_INDEX_RANGE, index);
        return;
    }
    let word_addr = (read_u32_at(field_offset) as usize) + index as usize * def.elem;
    let old_value = read_u32_at(word_addr);

    if undo_reserve(field_offset) {
        let slot = PENDING_SLOT.get() as usize;
        write_u32_at(slot + UNDO_REC_TYPE, UNDO_TYPE_LIST);
        write_u32_at(slot + UNDO_REC_KIND, UNDO_LIST_SET_AT);
        write_u32_at(slot + UNDO_REC_AUX0, count);
        write_u32_at(slot + UNDO_REC_AUX2, index);
        write_u32_at(slot + UNDO_REC_AUX3, old_value);
        write_u32_at(slot + UNDO_REC_AUX4, value);
        undo_advance();
    }
    write_u32_at(word_addr, value);
}

fn list_clear(field_offset: usize, def: &FieldDef) {
    let slab_off = read_u32_at(field_offset);
    if slab_off == 0 {
        return;
    }

    let count = read_u32_at(field_offset + 4) as usize;
    let capacity = read_u32_at(field_offset + 8) as usize;
    let elem_size = def.elem;

    let pre_len = count * elem_size;
    let mut spill_off: u32 = 0;
    // Gate on undo being enabled: an unconditional spill copy would leak an
    // unreferenced block whenever undo_reserve() refuses the record.
    if pre_len > 0 && undo_is_enabled() {
        spill_off = region_alloc(&SPILL, pre_len);
        if spill_off == 0 {
            fail(ERR_SPILL_OOM, pre_len as u32);
            return; // refuse to clear what we could not make undoable
        }
        for i in 0..pre_len {
            let b = read_u8_at(slab_off as usize + i);
            write_u8_at(spill_off as usize + i, b);
        }
    }

    if undo_reserve(field_offset) {
        let slot = PENDING_SLOT.get() as usize;
        write_u32_at(slot + UNDO_REC_TYPE, UNDO_TYPE_LIST);
        write_u32_at(slot + UNDO_REC_KIND, UNDO_LIST_CLEAR);
        write_u32_at(slot + UNDO_REC_PRE_OFF, spill_off);
        write_u32_at(slot + UNDO_REC_PRE_LEN, pre_len as u32);
        write_u32_at(slot + UNDO_REC_AUX0, count as u32);
        write_u32_at(slot + UNDO_REC_AUX1, capacity as u32);
        undo_advance();
    }

    region_free(&SLAB, slab_off, capacity * elem_size);
    write_u32_at(field_offset, 0);
    write_u32_at(field_offset + 4, 0);
    write_u32_at(field_offset + 8, 0);
}

/// Rebuild a list field's block from a copy, replacing whatever it points at.
fn list_restore(field_offset: usize, capacity: usize, src_offset: usize, src_len: usize, def: &FieldDef) -> bool {
    let elem_size = def.elem;
    let cur = read_u32_at(field_offset);
    if cur != 0 {
        region_free(&SLAB, cur, read_u32_at(field_offset + 8) as usize * elem_size);
    }
    write_u32_at(field_offset, 0);
    write_u32_at(field_offset + 4, 0);
    write_u32_at(field_offset + 8, 0);

    if capacity == 0 || src_len == 0 {
        return true;
    }

    let off = region_alloc(&SLAB, capacity * elem_size);
    if off == 0 {
        fail(ERR_SLAB_OOM, (capacity * elem_size) as u32);
        return false;
    }
    for i in 0..src_len {
        let b = read_u8_at(src_offset + i);
        write_u8_at(off as usize + i, b);
    }
    write_u32_at(field_offset, off);
    write_u32_at(field_offset + 4, (src_len / elem_size) as u32);
    write_u32_at(field_offset + 8, capacity as u32);
    true
}

/// Smallest list capacity that holds `count` elements, respecting maxLen.
fn capacity_for_count(count: usize, def: &FieldDef) -> usize {
    let max_len = def.max_len;
    let mut cap = 8usize;
    while cap < count && cap < max_len {
        cap *= 2;
    }
    cap.min(max_len)
}

// ============================================================================
// UNDO / REDO LOG
// ============================================================================

fn undo_is_enabled() -> bool {
    !UNDO_SUPPRESSED.get()
        && !CHECKPOINTING.get()
        && i32v().get_index(HDR_UNDO_ENABLED >> 2) == 1
}

/// Reserve the record slot for a mutation of `field_offset`.
/// Returns true when PENDING_SLOT is live; the caller fills TYPE/payload then
/// calls undo_advance(). A coalesced merge returns true WITHOUT advancing, so
/// the cursor stays put and the pre-state from the first write is preserved.
fn undo_reserve(field_offset: usize) -> bool {
    PENDING_SLOT.set(-1);
    POST_SLOT.set(-1);
    if !undo_is_enabled() {
        return false;
    }

    let i32 = i32v();
    let cursor = a_load(&i32, HDR_UNDO_CURSOR, "UNDO_CURSOR");
    let floor = a_load(&i32, HDR_UNDO_FLOOR, "UNDO_FLOOR");

    // Recording new history invalidates the redo branch: those slots are about
    // to be overwritten, so release what they own before they become unreachable.
    let head = a_load(&i32, HDR_UNDO_HEAD, "UNDO_HEAD");
    if cursor < head {
        for idx in cursor..head {
            release_record_slot(undo_slot_offset(idx));
        }
        a_store(&i32, HDR_UNDO_HEAD, cursor, "UNDO_HEAD");
    }

    if is_coalescible(CURRENT_OPCODE.get())
        && a_load(&i32, HDR_UNDO_COALESCE, "UNDO_COALESCE") == 1
        && cursor > floor
        && cursor == a_load(&i32, HDR_UNDO_HEAD, "UNDO_HEAD")
    {
        let prev = undo_slot_offset(cursor - 1);
        if read_u32_at(prev + UNDO_REC_FIELD) == field_offset as u32
            && read_u32_at(prev + UNDO_REC_OPCODE) == CURRENT_OPCODE.get()
        {
            PENDING_SLOT.set(prev as i32);
            UNDO_MERGED.set(true);
            return true; // merged into the existing record
        }
    }
    UNDO_MERGED.set(false);

    if (cursor - floor) as usize >= UNDO_MAX_DEPTH {
        shift_out_floor();
    }

    let slot = undo_slot_offset(a_load(&i32, HDR_UNDO_CURSOR, "UNDO_CURSOR"));
    // Defined words are zeroed. Reserved tail bytes may hold stale data, but no
    // reader of the defined area can observe it because the cursor advances after.
    for i in 0..UNDO_REC_HEADER_BYTES {
        write_u8_at(slot + i, 0);
    }
    write_u32_at(slot + UNDO_REC_OPCODE, CURRENT_OPCODE.get());
    write_u32_at(slot + UNDO_REC_FIELD, field_offset as u32);
    PENDING_SLOT.set(slot as i32);
    UNDO_BUILDING.set(true);
    true
}

/// Commands whose pre/post pair round-trips as one group (docs/UNDO.md).
/// RESET and LIST_* are excluded: LIST_SET_AT keys on field+opcode (two writes
/// to different indices would merge wrongly) and the others carry no post-state.
fn is_coalescible(opcode: u32) -> bool {
    matches!(
        opcode,
        OP_SET_USER_NAME
            | OP_SET_USER_AGE
            | OP_INCREMENT_COUNTER
            | OP_SLAB_REALLOC_WRITE
            | OP_SLAB_MULTI_WRITE
    )
}

/// Publish the reserved record (advance cursor + head by one).
fn undo_advance() {
    // A coalesced merge never advanced, so UNDO_BUILDING is false here — but the
    // merged record is still the one this command's post-state belongs to.
    POST_SLOT.set(PENDING_SLOT.get());
    if !UNDO_BUILDING.get() {
        return;
    }
    UNDO_BUILDING.set(false);
    let i32 = i32v();
    let cursor = a_load(&i32, HDR_UNDO_CURSOR, "UNDO_CURSOR");
    a_store(&i32, HDR_UNDO_CURSOR, cursor + 1, "UNDO_CURSOR");
    a_store(&i32, HDR_UNDO_HEAD, cursor + 1, "UNDO_HEAD");
    PENDING_SLOT.set(-1);
}

/// Close a command's undo work. Called at the end of every mutating command —
/// including the ones that recorded nothing — so per-command state never leaks.
fn undo_commit() {
    PENDING_SLOT.set(-1);
    POST_SLOT.set(-1);
    UNDO_BUILDING.set(false);
}

// ---- record builders -------------------------------------------------------

fn undo_record_u32(field_offset: usize) {
    if !undo_reserve(field_offset) {
        return;
    }
    let slot = PENDING_SLOT.get() as usize;
    write_u32_at(slot + UNDO_REC_TYPE, UNDO_TYPE_U32);
    write_u32_at(slot + UNDO_REC_PRE_LEN, 4);
    if !UNDO_MERGED.get() {
        write_u32_at(slot + UNDO_REC_AUX0, read_u32_at(field_offset));
    }
    undo_advance();
}

fn undo_record_post_u32(field_offset: usize) {
    let post = POST_SLOT.get();
    if post < 0 {
        return;
    }
    write_u32_at(post as usize + UNDO_REC_POST_LEN, 4);
    write_u32_at(post as usize + UNDO_REC_AUX1, read_u32_at(field_offset));
}

fn undo_record_bytes(field_offset: usize, length: usize) {
    if !undo_reserve(field_offset) {
        return;
    }
    // A merge keeps the first command's copy; allocating a second one would
    // record "after the previous write" as the pre-state and lose the original.
    if UNDO_MERGED.get() {
        undo_advance();
        return;
    }
    let slot = PENDING_SLOT.get() as usize;
    let spill_off = region_alloc(&SPILL, length);
    if spill_off == 0 {
        // No room: record nothing rather than a lossy record.
        fail(ERR_SPILL_OOM, length as u32);
        PENDING_SLOT.set(-1);
        UNDO_BUILDING.set(false);
        return;
    }
    for i in 0..length {
        let b = read_u8_at(field_offset + i);
        write_u8_at(spill_off as usize + i, b);
    }
    write_u32_at(slot + UNDO_REC_TYPE, UNDO_TYPE_BYTES);
    write_u32_at(slot + UNDO_REC_PRE_OFF, spill_off);
    write_u32_at(slot + UNDO_REC_PRE_LEN, length as u32);
    undo_advance();
}

fn undo_record_post_bytes(field_offset: usize, length: usize) {
    let post = POST_SLOT.get();
    if post < 0 {
        return;
    }
    let post = post as usize;
    // A merge overwrites the previous POST block; without freeing it the old
    // block stays orphaned until the record itself is released.
    let old_post_off = read_u32_at(post + UNDO_REC_POST_OFF);
    if old_post_off != 0 {
        region_free(&SPILL, old_post_off, read_u32_at(post + UNDO_REC_POST_LEN) as usize);
    }
    let spill_off = region_alloc(&SPILL, length);
    if spill_off == 0 {
        fail(ERR_SPILL_OOM, length as u32);
        // The old post is already freed: record no post rather than pointing at
        // a released block (replay of a stale post would restore a wrong value).
        write_u32_at(post + UNDO_REC_POST_OFF, 0);
        write_u32_at(post + UNDO_REC_POST_LEN, 0);
        return;
    }
    for i in 0..length {
        let b = read_u8_at(field_offset + i);
        write_u8_at(spill_off as usize + i, b);
    }
    write_u32_at(post + UNDO_REC_POST_OFF, spill_off);
    write_u32_at(post + UNDO_REC_POST_LEN, length as u32);
}

fn undo_record_slab_pre(field_offset: usize) {
    if !undo_reserve(field_offset) {
        return;
    }
    let slot = PENDING_SLOT.get() as usize;
    write_u32_at(slot + UNDO_REC_TYPE, UNDO_TYPE_SLAB);
    if UNDO_MERGED.get() {
        undo_advance();
        return;
    }

    let old_offset = read_u32_at(field_offset);
    let old_length = read_u32_at(field_offset + 4) as usize;
    write_u32_at(slot + UNDO_REC_AUX0, old_offset);
    write_u32_at(slot + UNDO_REC_AUX1, old_length as u32);

    if old_offset != 0 && old_length != 0 {
        let spill_off = region_alloc(&SPILL, old_length);
        if spill_off == 0 {
            // Contents unrecoverable: undo can still restore "empty", so the
            // field never ends up in an inconsistent state — but the value is
            // not restored.
            fail(ERR_SPILL_OOM, old_length as u32);
        } else {
            for i in 0..old_length {
                let b = read_u8_at(old_offset as usize + i);
                write_u8_at(spill_off as usize + i, b);
            }
            write_u32_at(slot + UNDO_REC_PRE_OFF, spill_off);
            write_u32_at(slot + UNDO_REC_PRE_LEN, old_length as u32);
        }
    }
    undo_advance();
}

fn undo_record_slab_post(field_offset: usize) {
    let post = POST_SLOT.get();
    if post < 0 {
        return;
    }
    let post = post as usize;
    let new_offset = read_u32_at(field_offset);
    let new_length = read_u32_at(field_offset + 4) as usize;

    // Same merge-overwrite rule as undo_record_post_bytes: release the previous
    // POST block before replacing it. This MUST also happen when the new state
    // is empty - otherwise a merged record keeps a stale POST and redo would
    // replay the previous write instead of the clear.
    let old_post_off = read_u32_at(post + UNDO_REC_POST_OFF);
    if old_post_off != 0 {
        region_free(&SPILL, old_post_off, read_u32_at(post + UNDO_REC_POST_LEN) as usize);
    }
    if new_offset == 0 || new_length == 0 {
        write_u32_at(post + UNDO_REC_POST_OFF, 0);
        write_u32_at(post + UNDO_REC_POST_LEN, 0);
        return;
    }
    let spill_off = region_alloc(&SPILL, new_length);
    if spill_off == 0 {
        fail(ERR_SPILL_OOM, new_length as u32);
        write_u32_at(post + UNDO_REC_POST_OFF, 0);
        write_u32_at(post + UNDO_REC_POST_LEN, 0);
        return;
    }
    for i in 0..new_length {
        let b = read_u8_at(new_offset as usize + i);
        write_u8_at(spill_off as usize + i, b);
    }
    write_u32_at(post + UNDO_REC_POST_OFF, spill_off);
    write_u32_at(post + UNDO_REC_POST_LEN, new_length as u32);
}

/// Capture the primary fields plus every variable field's contents in one spill
/// block (payload format parsed by restore_reset). Used by RESET (pre-state)
/// and CHECKPOINT (pre- and post-state). Returns (0, 0) on OOM.
fn capture_state_spill() -> (u32, usize) {
    let name_size = F_USER_NAME_SIZE;
    const NUMERIC_FIELDS: [usize; 5] = [F_BALANCE, F_DELTA, F_ACTIVE, F_PRICE, F_LAST_SEEN];
    let numeric_words: usize = NUMERIC_FIELDS
        .iter()
        .map(|&f| if f == F_PRICE || f == F_LAST_SEEN { 2 } else { 1 })
        .sum();

    // Pass 1: measure.
    let mut payload_len = 12 + name_size + numeric_words * 4 + 4;
    let mut captured: Vec<(usize, u32, usize)> = Vec::new(); // (field offset, block offset, byte len)
    for &off in VAR_FIELDS.iter() {
        let def = field_def_for_offset(off).expect("VAR_FIELDS entry must have a def");
        let block = read_u32_at(off);
        if block == 0 {
            continue;
        }
        // Slab stores its byte length; lists store a capacity, so the element
        // count must become a byte length here.
        let len = match def.kind {
            FieldKind::List => read_u32_at(off + 4) as usize * def.elem,
            _ => read_u32_at(off + 4) as usize,
        };
        if len == 0 {
            continue;
        }
        captured.push((off, block, len));
        payload_len += 8 + len;
    }

    let spill_off = region_alloc(&SPILL, payload_len);
    if spill_off == 0 {
        fail(ERR_SPILL_OOM, payload_len as u32);
        return (0, 0);
    }

    write_u32_at(spill_off as usize, read_u32_at(F_USER_ID));
    write_u32_at(spill_off as usize + 4, read_u32_at(F_USER_AGE));
    write_u32_at(spill_off as usize + 8, read_u32_at(F_COUNTER));
    for i in 0..name_size {
        let b = read_u8_at(F_USER_NAME + i);
        write_u8_at(spill_off as usize + 12 + i, b);
    }
    let mut num_cursor = 12 + name_size;
    for &f in NUMERIC_FIELDS.iter() {
        let words = if f == F_PRICE || f == F_LAST_SEEN { 2 } else { 1 };
        for w in 0..words {
            let v = read_u32_at(f + w * 4);
            write_u32_at(spill_off as usize + num_cursor, v);
            num_cursor += 4;
        }
    }

    let mut cursor = 12 + name_size + numeric_words * 4;
    write_u32_at(spill_off as usize + cursor, captured.len() as u32);
    cursor += 4;
    let table_size = captured.len() * 8;
    let mut data_at = spill_off as usize + cursor + table_size;
    for (off, block, len) in captured {
        write_u32_at(spill_off as usize + cursor, off as u32);
        write_u32_at(spill_off as usize + cursor + 4, len as u32);
        cursor += 8;
        for i in 0..len {
            let b = read_u8_at(block as usize + i);
            write_u8_at(data_at + i, b);
        }
        data_at += len;
    }

    (spill_off, payload_len)
}

/// Record the pre-state of a RESET.
fn undo_record_reset() {
    if !undo_is_enabled() {
        return;
    }
    // undo_reserve(0) can't coalesce (RESET isn't coalescible), so FIELD=0 is
    // just a marker; the record's own payload identifies what it restored.
    if !undo_reserve(0) {
        return;
    }
    let slot = PENDING_SLOT.get() as usize;
    write_u32_at(slot + UNDO_REC_TYPE, UNDO_TYPE_RESET);

    let (spill_off, payload_len) = capture_state_spill();
    if spill_off == 0 {
        PENDING_SLOT.set(-1);
        UNDO_BUILDING.set(false);
        return;
    }

    write_u32_at(slot + UNDO_REC_PRE_OFF, spill_off);
    write_u32_at(slot + UNDO_REC_PRE_LEN, payload_len as u32);
    undo_advance();
}

/// Record the pre-state of a CHECKPOINT group. One undo() step later unwinds
/// every mutation made until CHECKPOINT_END, because none of them record.
/// Returns false when no record was written (undo disabled or OOM).
fn undo_record_checkpoint() -> bool {
    if !undo_is_enabled() {
        return false;
    }
    if !undo_reserve(0) {
        return false;
    }
    let slot = PENDING_SLOT.get() as usize;
    write_u32_at(slot + UNDO_REC_TYPE, UNDO_TYPE_CHECKPOINT);

    let (spill_off, payload_len) = capture_state_spill();
    if spill_off == 0 {
        PENDING_SLOT.set(-1);
        UNDO_BUILDING.set(false);
        return false;
    }

    write_u32_at(slot + UNDO_REC_PRE_OFF, spill_off);
    write_u32_at(slot + UNDO_REC_PRE_LEN, payload_len as u32);
    undo_advance();
    CHECKPOINT_SLOT.set(slot as i32);
    true
}

/// Capture the group's post-state into the open checkpoint record so redo() can
/// replay it. Called by CHECKPOINT_END.
fn undo_record_checkpoint_post() {
    let slot = CHECKPOINT_SLOT.get();
    if slot < 0 {
        return;
    }
    let (spill_off, payload_len) = capture_state_spill();
    if spill_off == 0 {
        // Post lost to OOM: undo still works, redo of the group will not replay.
        CHECKPOINT_SLOT.set(-1);
        return;
    }
    write_u32_at(slot as usize + UNDO_REC_POST_OFF, spill_off);
    write_u32_at(slot as usize + UNDO_REC_POST_LEN, payload_len as u32);
    CHECKPOINT_SLOT.set(-1);
}

// ---- history window maintenance -------------------------------------------

/// Release the spill blocks a record references.
fn release_record_slot(slot: usize) {
    let pre_off = read_u32_at(slot + UNDO_REC_PRE_OFF);
    if pre_off != 0 {
        region_free(&SPILL, pre_off, read_u32_at(slot + UNDO_REC_PRE_LEN) as usize);
    }
    let post_off = read_u32_at(slot + UNDO_REC_POST_OFF);
    if post_off != 0 {
        region_free(&SPILL, post_off, read_u32_at(slot + UNDO_REC_POST_LEN) as usize);
    }
}

/// Evict the oldest record and shift the whole ring down by one slot.
///
/// Shifting every physical slot (not just the live window) is deliberate: the
/// window can straddle the ring's wrap point, and a uniform shift is a
/// relabeling that is correct regardless. FLOOR stays put while CURSOR and HEAD
/// step down by one.
fn shift_out_floor() {
    let i32 = i32v();
    let floor = a_load(&i32, HDR_UNDO_FLOOR, "UNDO_FLOOR");
    release_record_slot(undo_slot_offset(floor));

    // u8.copyWithin(UNDO_LOG_OFFSET, +REC, +LOG_SIZE): forward copy handles the
    // overlapping dst<src case.
    let base = UNDO_LOG_OFFSET;
    let n = UNDO_LOG_SIZE - UNDO_RECORD_SIZE;
    for i in 0..n {
        let b = read_u8_at(base + UNDO_RECORD_SIZE + i);
        write_u8_at(base + i, b);
    }

    let head = a_load(&i32, HDR_UNDO_HEAD, "UNDO_HEAD");
    a_store(&i32, HDR_UNDO_HEAD, head - 1, "UNDO_HEAD");
    let cursor = a_load(&i32, HDR_UNDO_CURSOR, "UNDO_CURSOR");
    a_store(&i32, HDR_UNDO_CURSOR, cursor - 1, "UNDO_CURSOR");
}

// ---- apply ----------------------------------------------------------------

fn undo_apply() {
    let i32 = i32v();
    let cursor = a_load(&i32, HDR_UNDO_CURSOR, "UNDO_CURSOR");
    let floor = a_load(&i32, HDR_UNDO_FLOOR, "UNDO_FLOOR");
    if cursor <= floor {
        fail(ERR_UNDO_UNDERRUN, 0);
        return;
    }

    let new_cursor = cursor - 1;
    let slot = undo_slot_offset(new_cursor);
    let rec_type = read_u32_at(slot + UNDO_REC_TYPE);
    let field_offset = read_u32_at(slot + UNDO_REC_FIELD) as usize;
    let pre_off = read_u32_at(slot + UNDO_REC_PRE_OFF) as usize;
    let pre_len = read_u32_at(slot + UNDO_REC_PRE_LEN) as usize;

    match rec_type {
        x if x == UNDO_TYPE_U32 => {
            write_u32_at(field_offset, read_u32_at(slot + UNDO_REC_AUX0));
            log_change(field_offset as u32);
            recalculate_permissions();
        }
        x if x == UNDO_TYPE_BYTES => {
            if pre_off != 0 {
                for i in 0..pre_len {
                    let b = read_u8_at(pre_off + i);
                    write_u8_at(field_offset + i, b);
                }
            }
            log_change(field_offset as u32);
            recalculate_permissions();
        }
        x if x == UNDO_TYPE_SLAB => {
            if pre_off != 0 {
                slab_restore(field_offset, pre_off, pre_len);
            } else {
                slab_write(field_offset, 0, 0);
            }
            log_change(field_offset as u32);
        }
        x if x == UNDO_TYPE_LIST => {
            undo_list_apply(slot, field_offset);
            log_change(field_offset as u32);
        }
        x if x == UNDO_TYPE_RESET => {
            if pre_off != 0 {
                restore_reset(pre_off, pre_len);
            }
            recalculate_permissions();
        }
        x if x == UNDO_TYPE_CHECKPOINT => {
            // Same payload format as RESET: restore_reset unwinds the whole group.
            if pre_off != 0 {
                restore_reset(pre_off, pre_len);
            }
            recalculate_permissions();
        }
        _ => {
            fail(ERR_BAD_OPCODE, rec_type);
        }
    }

    a_store(&i32, HDR_UNDO_CURSOR, new_cursor, "UNDO_CURSOR");
}

fn redo_apply() {
    let i32 = i32v();
    let cursor = a_load(&i32, HDR_UNDO_CURSOR, "UNDO_CURSOR");
    let head = a_load(&i32, HDR_UNDO_HEAD, "UNDO_HEAD");
    if cursor >= head {
        fail(ERR_UNDO_UNDERRUN, 0);
        return;
    }

    let slot = undo_slot_offset(cursor);
    let rec_type = read_u32_at(slot + UNDO_REC_TYPE);
    let field_offset = read_u32_at(slot + UNDO_REC_FIELD) as usize;
    let post_off = read_u32_at(slot + UNDO_REC_POST_OFF) as usize;
    let post_len = read_u32_at(slot + UNDO_REC_POST_LEN) as usize;

    UNDO_SUPPRESSED.set(true);
    match rec_type {
        x if x == UNDO_TYPE_U32 => {
            write_u32_at(field_offset, read_u32_at(slot + UNDO_REC_AUX1));
            log_change(field_offset as u32);
            recalculate_permissions();
        }
        x if x == UNDO_TYPE_BYTES => {
            if post_off != 0 {
                for i in 0..post_len {
                    let b = read_u8_at(post_off + i);
                    write_u8_at(field_offset + i, b);
                }
            }
            log_change(field_offset as u32);
            recalculate_permissions();
        }
        x if x == UNDO_TYPE_SLAB => {
            if post_off != 0 {
                slab_restore(field_offset, post_off, post_len);
            } else {
                slab_write(field_offset, 0, 0);
            }
            log_change(field_offset as u32);
        }
        x if x == UNDO_TYPE_LIST => {
            redo_list_apply(slot, field_offset);
            log_change(field_offset as u32);
        }
        x if x == UNDO_TYPE_RESET => {
            reset_fixed_fields();
            recalculate_permissions();
        }
        x if x == UNDO_TYPE_CHECKPOINT => {
            // Replay the group's post-state captured at CHECKPOINT_END. Without
            // a post payload (spill OOM at END) the group cannot be replayed;
            // the cursor still advances so history stays consistent.
            if post_off != 0 {
                restore_reset(post_off, post_len);
            }
            recalculate_permissions();
        }
        _ => {
            fail(ERR_BAD_OPCODE, rec_type);
        }
    }
    UNDO_SUPPRESSED.set(false);

    a_store(&i32, HDR_UNDO_CURSOR, cursor + 1, "UNDO_CURSOR");
}

fn undo_list_apply(slot: usize, field_offset: usize) {
    let kind = read_u32_at(slot + UNDO_REC_KIND);
    let def = match field_def_for_offset(field_offset) {
        Some(d) => d,
        None => {
            fail(ERR_FIELD_TYPE_MISMATCH, field_offset as u32);
            return;
        }
    };
    let elem_size = def.elem;

    match kind {
        x if x == UNDO_LIST_PUSH || x == UNDO_LIST_POP => {
            // push undo: drop the appended element. pop undo: restore the count.
            write_u32_at(field_offset + 4, read_u32_at(slot + UNDO_REC_AUX0));
        }
        x if x == UNDO_LIST_SET_AT => {
            let index = read_u32_at(slot + UNDO_REC_AUX2) as usize;
            let slab_off = read_u32_at(field_offset);
            if slab_off != 0 && index < read_u32_at(field_offset + 8) as usize {
                write_u32_at(slab_off as usize + index * elem_size, read_u32_at(slot + UNDO_REC_AUX3));
            }
            write_u32_at(field_offset + 4, read_u32_at(slot + UNDO_REC_AUX0));
        }
        x if x == UNDO_LIST_PUSH_GROW || x == UNDO_LIST_CLEAR => {
            let count = read_u32_at(slot + UNDO_REC_AUX0) as usize;
            let capacity = read_u32_at(slot + UNDO_REC_AUX1) as usize;
            let pre_off = read_u32_at(slot + UNDO_REC_PRE_OFF) as usize;
            let pre_len = read_u32_at(slot + UNDO_REC_PRE_LEN) as usize;
            if list_restore(field_offset, capacity, pre_off, pre_len, def) {
                write_u32_at(field_offset + 4, count as u32);
            }
        }
        _ => {
            fail(ERR_BAD_OPCODE, kind);
        }
    }
}

/// Re-runs the forward mutation from the record's AUX words.
fn redo_list_apply(slot: usize, field_offset: usize) {
    let kind = read_u32_at(slot + UNDO_REC_KIND);
    let def = match field_def_for_offset(field_offset) {
        Some(d) => d,
        None => {
            fail(ERR_FIELD_TYPE_MISMATCH, field_offset as u32);
            return;
        }
    };

    match kind {
        x if x == UNDO_LIST_PUSH || x == UNDO_LIST_PUSH_GROW => {
            let want = read_u32_at(slot + UNDO_REC_AUX0) + 1;
            let value = read_u32_at(slot + UNDO_REC_AUX4);
            let mut i = read_u32_at(field_offset + 4);
            while i < want {
                list_push(field_offset, value, def);
                i = read_u32_at(field_offset + 4);
            }
        }
        x if x == UNDO_LIST_POP => {
            list_pop(field_offset);
        }
        x if x == UNDO_LIST_SET_AT => {
            let index = read_u32_at(slot + UNDO_REC_AUX2) as usize;
            let slab_off = read_u32_at(field_offset);
            let elem_size = def.elem;
            if slab_off != 0 && index < read_u32_at(field_offset + 8) as usize {
                write_u32_at(slab_off as usize + index * elem_size, read_u32_at(slot + UNDO_REC_AUX4));
            }
        }
        x if x == UNDO_LIST_CLEAR => {
            list_clear(field_offset, def);
        }
        _ => {
            fail(ERR_BAD_OPCODE, kind);
        }
    }
}

/// Undo a RESET (or a CHECKPOINT's pre/post payload): restore the scalars, the
/// name, and every captured variable block by rebuilding it from the copy.
fn restore_reset(off: usize, _len: usize) {
    const NUMERIC_FIELDS: [usize; 5] = [F_BALANCE, F_DELTA, F_ACTIVE, F_PRICE, F_LAST_SEEN];
    let name_size = F_USER_NAME_SIZE;
    let numeric_words: usize = NUMERIC_FIELDS
        .iter()
        .map(|&f| if f == F_PRICE || f == F_LAST_SEEN { 2 } else { 1 })
        .sum();

    write_u32_at(F_USER_ID, read_u32_at(off));
    write_u32_at(F_USER_AGE, read_u32_at(off + 4));
    write_u32_at(F_COUNTER, read_u32_at(off + 8));
    for i in 0..name_size {
        let b = read_u8_at(off + 12 + i);
        write_u8_at(F_USER_NAME + i, b);
    }
    let mut num_cursor = 12 + name_size;
    for &f in NUMERIC_FIELDS.iter() {
        let words = if f == F_PRICE || f == F_LAST_SEEN { 2 } else { 1 };
        for w in 0..words {
            let v = read_u32_at(off + num_cursor);
            write_u32_at(f + w * 4, v);
            num_cursor += 4;
        }
    }

    log_change(F_USER_ID as u32);
    log_change(F_USER_NAME as u32);
    log_change(F_USER_AGE as u32);
    log_change(F_COUNTER as u32);
    for &f in NUMERIC_FIELDS.iter() {
        log_change(f as u32);
    }

    let mut cursor = 12 + name_size + numeric_words * 4;
    let n = read_u32_at(off + cursor) as usize;
    cursor += 4;
    let mut data_at = off + cursor + n * 8;
    let mut restored: Vec<usize> = Vec::new();
    for _ in 0..n {
        let field_offset = read_u32_at(off + cursor) as usize;
        let byte_len = read_u32_at(off + cursor + 4) as usize;
        cursor += 8;
        if let Some(def) = field_def_for_offset(field_offset) {
            if def.kind == FieldKind::List {
                let need = byte_len / def.elem;
                let capacity = capacity_for_count(need, def);
                list_restore(field_offset, capacity, data_at, byte_len, def);
            } else {
                slab_restore(field_offset, data_at, byte_len);
            }
        }
        restored.push(field_offset);
        log_change(field_offset as u32);
        data_at += byte_len;
    }

    // Fields absent from the payload were empty at capture time: free whatever
    // they point at now, or a checkpoint group that wrote them would keep the
    // write after undo.
    for &name_off in VAR_FIELDS.iter() {
        if restored.contains(&name_off) {
            continue;
        }
        let cur = read_u32_at(name_off);
        if cur == 0 {
            continue;
        }
        let def = field_def_for_offset(name_off).expect("VAR_FIELDS entry must have a def");
        region_free(&SLAB, cur, requested_len_of(name_off, def));
        write_u32_at(name_off, 0);
        write_u32_at(name_off + 4, 0);
        if def.kind == FieldKind::List {
            write_u32_at(name_off + 8, 0);
        }
        log_change(name_off as u32);
    }
}
