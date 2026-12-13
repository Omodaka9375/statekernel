/**
 * StateKernel JS Kernel
 * Implements: command processing, derived state, slab allocator, spill arena,
 * undo/redo log, dynamic field registry.
 *
 * Module-internal; entered via init(sab) from kernel.worker.js.
 *
 * Invariants
 *   - The kernel is the sole writer of state bytes in steady state.
 *     store.restore() is a controlled bulk exception (docs/PROTOCOL.md §6.1).
 *   - No heap allocation on the per-command hot path.
 *   - Every failure path sets HDR.ERROR_CODE + HDR.ERROR_DETAIL. No silent no-ops.
 *
 * Undo model
 *   Records are fixed-size. Anything variable-length is copied into the spill
 *   arena and referenced by offset+length, so no undo path can truncate. A
 *   record therefore owns NO slab block: undo always rebuilds a block from the
 *   record's own copy. Eviction frees spill blocks and nothing else.
 *
 * @see src/schema.js for the authoritative memory layout.
 */

import * as S from "./schema.js";

const {
  HDR,
  CMD,
  ERR,
  PERM,
  FIELDS,
  DYN_TYPE,
  UNDO_TYPE,
  UNDO_LIST,
  UNDO_REC,
  UNDO_REC_HEADER_BYTES,
  UNDO_MAX_DEPTH,
  UNDO_LOG_OFFSET,
  UNDO_RECORD_SIZE,
  LOG_RING_LEN,
  CMD_FIRST_PAYLOAD,
  CMD_CONT_PAYLOAD,
  SLAB_NUM_CLASSES,
  DYN_MAX_NAME_BYTES,
  dynTypeOf,
  dynSizeOf,
  dynPackTypeSize,
  slabBlockSize,
  cmdSlotOffset,
  logSlotOffset,
  undoSlotOffset,
} = S;

// ============================================================================
// VIEWS + REGIONS
// ============================================================================

/** @type {Int32Array} */ let i32;
/** @type {Uint32Array} */ let u32;
/** @type {Uint8Array} */ let u8;

/**
 * A free-list region: slab heap and spill arena share one code path.
 * @typedef {Object} Region
 * @property {number} header - base of the region's control words
 * @property {number} start  - first allocatable byte
 * @property {number} end    - one past the last allocatable byte
 */

/** @type {Region} */
const SLAB = { header: 0, start: 0, end: 0 };
/** @type {Region} */
const SPILL = { header: 0, start: 0, end: 0 };

// ============================================================================
// BOOT
// ============================================================================

/**
 * Initialize the JS kernel and start the main loop.
 * Blocks the worker thread indefinitely via Atomics.wait.
 * @param {SharedArrayBuffer} buffer
 */
export function init(buffer) {
  i32 = new Int32Array(buffer);
  u32 = new Uint32Array(buffer);
  u8 = new Uint8Array(buffer);

  SLAB.header = S.SLAB_OFFSET;
  SLAB.start = S.SLAB_HEAP_OFFSET;
  SLAB.end = S.SLAB_HEAP_END;
  SPILL.header = S.SPILL_OFFSET;
  SPILL.start = S.SPILL_HEAP_OFFSET;
  SPILL.end = S.SPILL_HEAP_END;

  regionInit(SLAB);
  regionInit(SPILL);
  dynInit();

  Atomics.store(i32, HDR.READY >> 2, 1);
  Atomics.add(i32, HDR.VERSION >> 2, 1);
  Atomics.notify(i32, HDR.VERSION >> 2);

  runLoop();
}

// ============================================================================
// MAIN LOOP
// ============================================================================

function runLoop() {
  const wakerIdx = HDR.CMD_WAKER >> 2;
  const cmdHeadIdx = HDR.CMD_HEAD >> 2;
  const cmdTailIdx = HDR.CMD_TAIL >> 2;
  const versionIdx = HDR.VERSION >> 2;

  for (;;) {
    // R2: dispose() sets SHUTDOWN so the loop can end cleanly instead of only
    // dying to worker.terminate() while parked in Atomics.wait.
    if (Atomics.load(i32, HDR.SHUTDOWN >> 2) === 1) return;

    let head = Atomics.load(i32, cmdHeadIdx);
    let tail = Atomics.load(i32, cmdTailIdx);

    if (tail >= head) {
      Atomics.store(i32, wakerIdx, 0);
      head = Atomics.load(i32, cmdHeadIdx);
      if (tail >= head) {
        Atomics.wait(i32, wakerIdx, 0);
        continue;
      }
    }

    let dirty = false;
    while (tail < head) {
      // A command returns how many ring slots it consumed, which is >1 for a
      // multi-slot batch. Skipping that many is what stops the loop from
      // re-dispatching a batch's continuation slots as independent commands.
      tail += processCommand(cmdSlotOffset(tail), tail, head);
      dirty = true;
    }
    Atomics.store(i32, cmdTailIdx, tail);

    if (dirty) {
      Atomics.add(i32, versionIdx, 1);
      Atomics.notify(i32, versionIdx);
    }
  }
}

// ============================================================================
// ERROR REPORTING
// ============================================================================

/**
 * Record a failure. The UI samples HDR.ERROR_CODE after each batch and routes
 * new values to `on("error")`; `store.getErrorCode()` exposes it synchronously.
 * The kernel is the only writer, so the UI reads and never clears.
 * @param {number} code
 * @param {number} [detail]
 */
function fail(code, detail = 0) {
  Atomics.store(i32, HDR.ERROR_CODE >> 2, code);
  Atomics.store(i32, HDR.ERROR_DETAIL >> 2, detail >>> 0);
}

/** @param {number} code */
function setDynStatus(code) {
  Atomics.store(i32, HDR.DYN_STATUS >> 2, code);
}

// ============================================================================
// COMMAND DISPATCH
// ============================================================================

/** Opcode of the command being processed; stamped into undo records. */
let currentOpcode = 0;

/**
 * @param {number} slotOffset - byte offset of this command's first slot
 * @param {number} tail - logical ring index of this command's first slot
 * @param {number} head - published-command bound
 * @returns {number} ring slots consumed (>= 1); the caller advances CMD_TAIL by this
 */
function processCommand(slotOffset, tail, head) {
  currentOpcode = u32[slotOffset >> 2];
  // Every arm falls through to the shared `return 1` unless it says otherwise.
  switch (currentOpcode) {
    case CMD.NOOP:
      break;

    case CMD.SET_USER_NAME: {
      const byteLen = u32[(slotOffset + 4) >> 2];
      if (byteLen > FIELDS.user_name.size) {
        fail(ERR.BAD_ARG, byteLen);
        break;
      }
      const nameOffset = FIELDS.user_name.offset;
      undoRecordBytes(nameOffset, FIELDS.user_name.size);
      u8.fill(0, nameOffset, nameOffset + FIELDS.user_name.size);
      for (let i = 0; i < byteLen; i++) u8[nameOffset + i] = u8[slotOffset + 16 + i];
      logChange(nameOffset);
      recalculatePermissions();
      undoRecordPostBytes(nameOffset, FIELDS.user_name.size);
      undoCommit();
      break;
    }

    case CMD.SET_USER_AGE: {
      const v = u32[(slotOffset + 4) >> 2];
      undoRecordU32(FIELDS.user_age.offset);
      u32[FIELDS.user_age.offset >> 2] = v;
      logChange(FIELDS.user_age.offset);
      recalculatePermissions();
      undoRecordPostU32(FIELDS.user_age.offset);
      undoCommit();
      break;
    }

    case CMD.INCREMENT_COUNTER: {
      undoRecordU32(FIELDS.counter.offset);
      u32[FIELDS.counter.offset >> 2]++;
      logChange(FIELDS.counter.offset);
      undoRecordPostU32(FIELDS.counter.offset);
      undoCommit();
      break;
    }

    case CMD.SET_NUMERIC: {
      // Generic numeric write: arg0=field offset, arg1=value bits (low word),
      // arg2=high word (f64 only). Width + validation come from the field def.
      const fieldOffset = u32[(slotOffset + 4) >> 2];
      const lo = u32[(slotOffset + 8) >> 2];
      const hi = u32[(slotOffset + 12) >> 2];
      setNumericField(fieldOffset, lo, hi);
      break;
    }

    case CMD.RESET: {
      undoRecordReset();
      resetFixedFields();
      recalculatePermissions();
      undoCommit();
      break;
    }

    case CMD.SLAB_REALLOC_WRITE: {
      const fieldOffset = u32[(slotOffset + 4) >> 2];
      const byteLen = u32[(slotOffset + 8) >> 2];
      if (byteLen > CMD_FIRST_PAYLOAD) {
        fail(ERR.BAD_ARG, byteLen);
        break;
      }
      undoRecordSlabPre(fieldOffset);
      if (!slabWrite(fieldOffset, slotOffset + 16, byteLen)) {
        // The failed write may have mutated state (slabWrite frees the old
        // block before allocating, leaving the field cleared). Record the
        // actual post-state so a merged record's redo cannot replay a stale
        // pre-failure POST.
        undoRecordSlabPost(fieldOffset);
        undoCommit();
        break;
      }
      logChange(fieldOffset);
      undoRecordSlabPost(fieldOffset);
      undoCommit();
      break;
    }

    case CMD.SLAB_MULTI_WRITE: {
      const fieldOffset = u32[(slotOffset + 4) >> 2];
      const totalBytes = u32[(slotOffset + 8) >> 2];
      const slotCount = u32[(slotOffset + 12) >> 2];
      // The batch physically occupies slotCount slots regardless of success,
      // so EVERY failure path here must consume them (return slotCount, not
      // break): falling through with `break` advances CMD_TAIL by 1 and the
      // leftover CONTINUATION slots would be re-dispatched as bogus commands.
      if (!validBatch(totalBytes, slotCount, tail, head)) return slotCount;

      undoRecordSlabPre(fieldOffset);
      if (!writeAssembled(fieldOffset, slotOffset, tail, slotCount, totalBytes)) {
        undoCommit();
        return slotCount;
      }
      logChange(fieldOffset);
      undoRecordSlabPost(fieldOffset);
      undoCommit();
      return slotCount; // consumes its own continuation slots
    }

    case CMD.CONTINUATION:
      // Reached only if a batch was mis-framed (the dispatcher above normally
      // consumes these). Never expected, never silent.
      fail(ERR.BAD_OPCODE, CMD.CONTINUATION);
      break;

    case CMD.LIST_PUSH:
      listCommand(u32[(slotOffset + 4) >> 2], "push", u32[(slotOffset + 8) >> 2]);
      break;

    case CMD.LIST_POP:
      listCommand(u32[(slotOffset + 4) >> 2], "pop", 0);
      break;

    case CMD.LIST_SET_AT:
      listCommand(
        u32[(slotOffset + 4) >> 2],
        "setAt",
        u32[(slotOffset + 8) >> 2],
        u32[(slotOffset + 12) >> 2],
      );
      break;

    case CMD.LIST_CLEAR:
      listCommand(u32[(slotOffset + 4) >> 2], "clear", 0);
      break;

    case CMD.DEFINE_FIELD: {
      const typeCode = u32[(slotOffset + 4) >> 2];
      const size = u32[(slotOffset + 8) >> 2];
      const nameHash = u32[(slotOffset + 12) >> 2];
      const nameHash2 = u32[(slotOffset + 16) >> 2];
      const nameLen = u32[(slotOffset + 20) >> 2];
      dynDefineField(nameHash, nameHash2, typeCode, size, nameLen);
      logChange(HDR.DYN_COUNT);
      undoCommit();
      break;
    }

    case CMD.SET_DYNAMIC: {
      const nameHash = u32[(slotOffset + 4) >> 2];
      const value = u32[(slotOffset + 8) >> 2];
      const entry = dynFindEntry(nameHash);
      if (!entry) {
        fail(ERR.DYN_NOT_FOUND, nameHash);
        break;
      }
      const dynType = dynTypeOf(entry.packed);
      if (
        dynType !== DYN_TYPE.U32 &&
        dynType !== DYN_TYPE.F32 &&
        dynType !== DYN_TYPE.I32 &&
        dynType !== DYN_TYPE.BOOL
      ) {
        fail(ERR.FIELD_TYPE_MISMATCH, nameHash);
        break;
      }
      // 4-byte numerics share the U32 slot: f32/i32 travel bit-cast, bool is
      // normalized to 0/1. The value word is written verbatim.
      u32[entry.offset >> 2] = dynType === DYN_TYPE.BOOL ? (value ? 1 : 0) : value;
      logChange(entry.offset);
      undoCommit();
      break;
    }

    case CMD.SET_DYNAMIC_F64: {
      const nameHash = u32[(slotOffset + 4) >> 2];
      const lo = u32[(slotOffset + 8) >> 2];
      const hi = u32[(slotOffset + 12) >> 2];
      const entry = dynFindEntry(nameHash);
      if (!entry) {
        fail(ERR.DYN_NOT_FOUND, nameHash);
        break;
      }
      if (dynTypeOf(entry.packed) !== DYN_TYPE.F64) {
        fail(ERR.FIELD_TYPE_MISMATCH, nameHash);
        break;
      }
      u32[entry.offset >> 2] = lo;
      u32[(entry.offset + 4) >> 2] = hi;
      logChange(entry.offset);
      undoCommit();
      break;
    }

    case CMD.SET_DYNAMIC_STR: {
      const nameHash = u32[(slotOffset + 4) >> 2];
      const byteLen = u32[(slotOffset + 8) >> 2];
      const entry = dynFindEntry(nameHash);
      if (!entry) {
        fail(ERR.DYN_NOT_FOUND, nameHash);
        break;
      }
      if (dynTypeOf(entry.packed) !== DYN_TYPE.STR) {
        fail(ERR.FIELD_TYPE_MISMATCH, nameHash);
        break;
      }
      const size = dynSizeOf(entry.packed);
      if (byteLen > size) {
        fail(ERR.BAD_ARG, byteLen);
        break;
      }
      u8.fill(0, entry.offset, entry.offset + size);
      for (let i = 0; i < byteLen; i++) u8[entry.offset + i] = u8[slotOffset + 16 + i];
      logChange(entry.offset);
      undoCommit();
      break;
    }

    case CMD.SET_DYNAMIC_SLAB: {
      const nameHash = u32[(slotOffset + 4) >> 2];
      const totalBytes = u32[(slotOffset + 8) >> 2];
      const slotCount = u32[(slotOffset + 12) >> 2];
      const entry = dynFindEntry(nameHash);
      // Same rule as SLAB_MULTI_WRITE: the batch occupies slotCount slots
      // whether or not the write succeeds, so failures consume them all.
      if (!entry) {
        fail(ERR.DYN_NOT_FOUND, nameHash);
        return slotCount;
      }
      if (dynTypeOf(entry.packed) !== DYN_TYPE.SLAB) {
        fail(ERR.FIELD_TYPE_MISMATCH, nameHash);
        return slotCount;
      }
      if (!validBatch(totalBytes, slotCount, tail, head)) return slotCount;
      if (!writeAssembled(entry.offset, slotOffset, tail, slotCount, totalBytes)) {
        undoCommit();
        return slotCount;
      }
      logChange(entry.offset);
      undoCommit();
      return slotCount;
    }

    case CMD.CHECKPOINT_BEGIN: {
      if (checkpointing) {
        fail(ERR.BAD_ARG, 0); // nested checkpoints are not supported
        break;
      }
      if (!undoRecordCheckpoint()) break;
      checkpointing = true;
      break;
    }

    case CMD.CHECKPOINT_END: {
      if (!checkpointing) {
        fail(ERR.BAD_ARG, 0); // no open checkpoint
        break;
      }
      checkpointing = false;
      undoRecordCheckpointPost();
      undoCommit();
      break;
    }

    case CMD.UNDO:
      undoApply();
      break;

    case CMD.REDO:
      redoApply();
      break;

    default:
      fail(ERR.BAD_OPCODE, currentOpcode);
      break;
  }

  return 1;
}

/**
 * Single entry point for all four list commands: run the mutation, publish the
 * change. Each mutation records its own undo entry at the right moment.
 * @param {number} fieldOffset
 * @param {"push" | "pop" | "setAt" | "clear"} op
 * @param {number} a
 * @param {number} [b]
 */
function listCommand(fieldOffset, op, a, b) {
  const def = fieldDefForOffset(fieldOffset);
  if (!def || def.type !== "list") {
    fail(ERR.FIELD_TYPE_MISMATCH, fieldOffset);
    return;
  }

  switch (op) {
    case "push":
      listPush(fieldOffset, a, def);
      break;
    case "pop":
      listPop(fieldOffset);
      break;
    case "setAt":
      listSetAt(fieldOffset, a, /** @type {number} */ (b) >>> 0, def);
      break;
    case "clear":
      listClear(fieldOffset, def);
      break;
  }
  logChange(fieldOffset);
  undoCommit();
}

// ============================================================================
// DERIVED STATE
// ============================================================================

function recalculatePermissions() {
  const age = u32[FIELDS.user_age.offset >> 2];
  const nameOffset = FIELDS.user_name.offset;

  let hasName = false;
  for (let i = 0; i < FIELDS.user_name.size; i++) {
    if (u8[nameOffset + i] !== 0) {
      hasName = true;
      break;
    }
  }

  let mask = 0;
  if (age >= 18) mask |= PERM.ADULT;
  if (hasName) mask |= PERM.NAMED;
  if (age >= 65) mask |= PERM.ELDER;

  const permOffset = FIELDS.permissions.offset;
  if (u32[permOffset >> 2] !== mask) {
    u32[permOffset >> 2] = mask;
    logChange(permOffset);
  }
}

/** Variable-length fixed fields (slab + list), in declaration order. */
const VAR_FIELDS = Object.keys(FIELDS).filter(
  (n) => FIELDS[n].type === "slab" || FIELDS[n].type === "list",
);

/**
 * Fixed numeric fields carried in the RESET/CHECKPOINT scalar section, in
 * layout order (balance, delta, active, price lo/hi, last_seen lo/hi).
 * @type {import("./schema.js").FieldDef[]}
 */
const RESET_NUMERIC_FIELDS = [
  FIELDS.balance,
  FIELDS.delta,
  FIELDS.active,
  FIELDS.price,
  FIELDS.last_seen,
];

/** Zero the fixed schema fields and release their slab/list blocks. */
function resetFixedFields() {
  u32[FIELDS.user_id.offset >> 2] = 0;
  u8.fill(0, FIELDS.user_name.offset, FIELDS.user_name.offset + FIELDS.user_name.size);
  u32[FIELDS.user_age.offset >> 2] = 0;
  u32[FIELDS.counter.offset >> 2] = 0;
  u32[FIELDS.balance.offset >> 2] = 0;
  u32[FIELDS.delta.offset >> 2] = 0;
  u32[FIELDS.active.offset >> 2] = 0;
  u32[FIELDS.price.offset >> 2] = 0;
  u32[(FIELDS.price.offset + 4) >> 2] = 0;
  u32[FIELDS.last_seen.offset >> 2] = 0;
  u32[(FIELDS.last_seen.offset + 4) >> 2] = 0;

  logChange(FIELDS.user_id.offset);
  logChange(FIELDS.user_name.offset);
  logChange(FIELDS.user_age.offset);
  logChange(FIELDS.counter.offset);
  logChange(FIELDS.balance.offset);
  logChange(FIELDS.delta.offset);
  logChange(FIELDS.active.offset);
  logChange(FIELDS.price.offset);
  logChange(FIELDS.last_seen.offset);

  for (const name of VAR_FIELDS) {
    const f = FIELDS[name];
    const off = u32[f.offset >> 2];
    // Free by the stored requested length so alloc and free agree on the class.
    if (off !== 0) {
      regionFree(SLAB, off, requestedLenOf(f));
    }
    u32[f.offset >> 2] = 0;
    u32[(f.offset + 4) >> 2] = 0;
    if (f.type === "list") u32[(f.offset + 8) >> 2] = 0;
    logChange(f.offset);
  }
}

/**
 * The byte length originally requested when the field's block was allocated.
 * slab: the stored payload length. list: capacity * elementSize.
 * @param {import("./schema.js").FieldDef} f
 */
function requestedLenOf(f) {
  if (f.type === "list") return u32[(f.offset + 8) >> 2] * (f.elementSize || 4);
  return u32[(f.offset + 4) >> 2];
}

// ============================================================================
// CHANGE LOG WRITER
// ============================================================================

/** Bounded spin so a wedged UI thread cannot hang the kernel forever. */
const LOG_SPIN_LIMIT = 1e5; // ~1ms fallback for environments without performance.now()

/** @param {number} offset - mutated byte offset to publish */
function logChange(offset) {
  const logHeadIdx = HDR.LOG_HEAD >> 2;
  const logTailIdx = HDR.LOG_TAIL >> 2;
  const head = i32[logHeadIdx];

  // Bounded wait: a full LOG ring means the UI thread is not draining (tight
  // sync send loops starve the pump). Spinning here burns CPU on the worker
  // and can stall the whole kernel for the spin's duration - fail fast
  // instead so the store surfaces LOG_OVERFLOW and the send loop's yield
  // points let the pump catch up. (~200us budget; 5e7 iterations measured
  // ~400ms of burned CPU per stall.)
  const hasPerf = typeof performance !== "undefined" && typeof performance.now === "function";
  const spinDeadline = hasPerf ? performance.now() + 200 : 0;
  let spins = 0;
  while (head - Atomics.load(i32, logTailIdx) >= LOG_RING_LEN) {
    spins++;
    const expired = hasPerf
      ? (spins & 255) === 0 && performance.now() >= spinDeadline
      : spins > LOG_SPIN_LIMIT;
    if (expired) {
      fail(ERR.LOG_OVERFLOW, offset); // log overflow: UI not draining
      return;
    }
  }

  u32[logSlotOffset(head) >> 2] = offset;
  Atomics.store(i32, logHeadIdx, head + 1);
}

// ============================================================================
// REGION ALLOCATOR (slab heap + spill arena)
// ============================================================================

/**
 * Intrusive free-list allocator with power-of-two size classes. The free-list
 * "next" pointer lives in the first word of a free block.
 * @param {Region} r
 */
function regionInit(r) {
  u32[r.header >> 2] = r.start;
  for (let c = 0; c < SLAB_NUM_CLASSES; c++) {
    u32[(r.header + 4 + c * 4) >> 2] = 0;
  }
}

/**
 * @param {Region} r
 * @param {number} length - requested bytes
 * @returns {number} absolute byte offset, or 0 on failure
 */
function regionAlloc(r, length) {
  // Zero-length allocations are refused: slabBlockSize(0) would hand out a
  // 16-byte block that regionFree (which no-ops on length 0) could never
  // reclaim - a permanent arena leak. Every caller guards length > 0 already;
  // this makes the invariant hold inside the allocator too.
  if (length <= 0) return 0;
  const blockSize = slabBlockSize(length);
  if (blockSize === 0) return 0;

  const idx = classIndex(blockSize);
  const freeListAddr = r.header + 4 + idx * 4;
  const freeHead = u32[freeListAddr >> 2];
  if (freeHead !== 0) {
    u32[freeListAddr >> 2] = u32[freeHead >> 2];
    return freeHead;
  }

  const bumpPtr = u32[r.header >> 2];
  if (bumpPtr + blockSize > r.end) return 0;
  u32[r.header >> 2] = bumpPtr + blockSize;
  return bumpPtr;
}

/**
 * Free a block. `length` MUST be the length originally requested at allocation
 * time — passing the used length instead lands the block on a smaller class and
 * leaks the remainder permanently.
 * @param {Region} r
 * @param {number} offset
 * @param {number} length
 */
function regionFree(r, offset, length) {
  if (offset === 0 || length === 0) return;
  const blockSize = slabBlockSize(length);
  if (blockSize === 0) {
    fail(ERR.BAD_ARG, length);
    return;
  }
  const freeListAddr = r.header + 4 + classIndex(blockSize) * 4;
  const prevHead = u32[freeListAddr >> 2];
  u32[offset >> 2] = prevHead;
  u32[freeListAddr >> 2] = offset;
}

/** Size classes are ascending powers of two, so the index is log2(size) - 4. */
const CLASS_INDEX = new Map(
  S.SLAB_SIZE_CLASSES.map((/** @type {number} */ size, /** @type {number} */ i) => [size, i]),
);

/** @param {number} blockSize - a value from SLAB_SIZE_CLASSES */
function classIndex(blockSize) {
  return /** @type {number} */ (CLASS_INDEX.get(blockSize));
}

// ============================================================================
// SLAB FIELD WRITES
// ============================================================================

/**
 * Write a payload into a slab-pointer field ([u32 slabOffset, u32 byteLength]).
 * Frees the old block, allocates a new one, copies, publishes the pointer.
 * @param {number} fieldOffset
 * @param {number} srcOffset - absolute source offset, or -1 when payloadLen is 0
 * @param {number} payloadLen
 * @returns {boolean} false when allocation failed (field left cleared)
 */
function slabWrite(fieldOffset, srcOffset, payloadLen) {
  const oldOffset = u32[fieldOffset >> 2];
  const oldLength = u32[(fieldOffset + 4) >> 2];
  if (oldOffset !== 0) regionFree(SLAB, oldOffset, oldLength);
  u32[fieldOffset >> 2] = 0;
  u32[(fieldOffset + 4) >> 2] = 0;

  if (payloadLen === 0) return true;

  const newOffset = regionAlloc(SLAB, payloadLen);
  if (newOffset === 0) {
    fail(ERR.SLAB_OOM, payloadLen);
    return false;
  }
  for (let i = 0; i < payloadLen; i++) u8[newOffset + i] = u8[srcOffset + i];
  u32[fieldOffset >> 2] = newOffset;
  u32[(fieldOffset + 4) >> 2] = payloadLen;
  return true;
}

/**
 * Rebuild a field's block from a copy at `srcOffset` and repoint the field.
 * @param {number} fieldOffset
 * @param {number} srcOffset
 * @param {number} srcLen
 * @returns {boolean} false on allocation failure
 */
function slabRestore(fieldOffset, srcOffset, srcLen) {
  const cur = u32[fieldOffset >> 2];
  if (cur !== 0) regionFree(SLAB, cur, u32[(fieldOffset + 4) >> 2]);
  u32[fieldOffset >> 2] = 0;
  u32[(fieldOffset + 4) >> 2] = 0;

  if (srcLen === 0) return true;
  const off = regionAlloc(SLAB, srcLen);
  if (off === 0) {
    fail(ERR.SLAB_OOM, srcLen);
    return false;
  }
  for (let i = 0; i < srcLen; i++) u8[off + i] = u8[srcOffset + i];
  u32[fieldOffset >> 2] = off;
  u32[(fieldOffset + 4) >> 2] = srcLen;
  return true;
}

/**
 * Validate a multi-slot batch's self-description before reading it. The client
 * publishes header + continuations as one atomic batch, so `head` bounds them.
 * @param {number} totalBytes
 * @param {number} slotCount
 * @param {number} tail
 * @param {number} head
 */
function validBatch(totalBytes, slotCount, tail, head) {
  const expect =
    totalBytes <= CMD_FIRST_PAYLOAD
      ? 1
      : 1 + Math.ceil((totalBytes - CMD_FIRST_PAYLOAD) / CMD_CONT_PAYLOAD);
  if (expect !== slotCount || tail + slotCount > head) {
    fail(ERR.BAD_ARG, slotCount);
    return false;
  }
  return true;
}

/**
 * Assemble a multi-slot payload into a slab-pointer field.
 * @param {number} fieldOffset
 * @param {number} slotOffset
 * @param {number} tail
 * @param {number} slotCount
 * @param {number} totalBytes
 * @returns {boolean} false on allocation failure
 */
function writeAssembled(fieldOffset, slotOffset, tail, slotCount, totalBytes) {
  const oldOffset = u32[fieldOffset >> 2];
  const oldLength = u32[(fieldOffset + 4) >> 2];
  if (oldOffset !== 0) regionFree(SLAB, oldOffset, oldLength);
  u32[fieldOffset >> 2] = 0;
  u32[(fieldOffset + 4) >> 2] = 0;

  if (totalBytes === 0) return true;

  const newOffset = regionAlloc(SLAB, totalBytes);
  if (newOffset === 0) {
    fail(ERR.SLAB_OOM, totalBytes);
    return false;
  }

  let written = 0;
  const firstLen = Math.min(totalBytes, CMD_FIRST_PAYLOAD);
  for (let i = 0; i < firstLen; i++) u8[newOffset + i] = u8[slotOffset + 16 + i];
  written += firstLen;

  for (let s = 1; s < slotCount && written < totalBytes; s++) {
    const contSlot = cmdSlotOffset(tail + s);
    const chunkLen = Math.min(CMD_CONT_PAYLOAD, totalBytes - written);
    for (let i = 0; i < chunkLen; i++) u8[newOffset + written + i] = u8[contSlot + 4 + i];
    written += chunkLen;
  }

  u32[fieldOffset >> 2] = newOffset;
  u32[(fieldOffset + 4) >> 2] = totalBytes;
  return true;
}

// ============================================================================
// DYNAMIC FIELD REGISTRY
// ============================================================================

function dynInit() {
  Atomics.store(i32, HDR.DYN_BUMP >> 2, S.DYN_DATA_OFFSET);
  Atomics.store(i32, HDR.DYN_COUNT >> 2, 0);
  setDynStatus(ERR.NONE);
}

/**
 * @param {number} nameHash
 * @returns {{ offset: number, packed: number } | null}
 */
function dynFindEntry(nameHash) {
  const count = i32[HDR.DYN_COUNT >> 2];
  for (let n = 0; n < count; n++) {
    const entryOff = S.DYN_REGISTRY_OFFSET + n * S.DYN_ENTRY_SIZE;
    if (u32[entryOff >> 2] === nameHash) {
      return {
        offset: u32[(entryOff + 8) >> 2],
        packed: u32[(entryOff + 4) >> 2],
      };
    }
  }
  return null;
}

/**
 * Define a dynamic field. Entry layout: [nameHash, packed(type,size), offset, nameHash2].
 * Identity is the (nameHash, nameHash2) pair: both equal = same name, primary
 * equal but secondary differs = a real FNV-1a collision, which is refused.
 * @param {number} nameHash
 * @param {number} nameHash2
 * @param {number} typeCode
 * @param {number} size
 * @param {number} nameLen
 */
function dynDefineField(nameHash, nameHash2, typeCode, size, nameLen) {
  setDynStatus(ERR.NONE);

  let bad = 0;
  if (nameLen === 0 || nameLen > DYN_MAX_NAME_BYTES) bad = ERR.NAME_TOO_LONG;
  else if (typeCode > DYN_TYPE.BOOL) bad = ERR.BAD_ARG;
  else if (size <= 0 || size > S.DYN_DATA_SIZE) bad = ERR.DEFINE_BAD_SIZE;
  if (bad !== 0) {
    fail(bad, nameLen);
    setDynStatus(bad);
    return;
  }

  // Numerics are fixed-width; only str/slab take the caller's size. f64 gets
  // an 8-aligned data offset so a Float64Array view over DYN_DATA is legal.
  let width = size;
  if (typeCode === DYN_TYPE.F64) width = 8;
  else if (
    typeCode === DYN_TYPE.U32 ||
    typeCode === DYN_TYPE.F32 ||
    typeCode === DYN_TYPE.I32 ||
    typeCode === DYN_TYPE.BOOL
  ) {
    width = 4;
  }

  const count = i32[HDR.DYN_COUNT >> 2];

  for (let n = 0; n < count; n++) {
    const entryOff = S.DYN_REGISTRY_OFFSET + n * S.DYN_ENTRY_SIZE;
    if (u32[entryOff >> 2] !== nameHash) continue;
    const status = u32[(entryOff + 12) >> 2] === nameHash2 ? ERR.DEFINE_EXISTS : ERR.DEFINE_NAME_COLLISION;
    fail(status, nameHash);
    setDynStatus(status);
    return;
  }

  if (count >= S.DYN_MAX_FIELDS) {
    fail(ERR.DEFINE_REGISTRY_FULL, S.DYN_MAX_FIELDS);
    setDynStatus(ERR.DEFINE_REGISTRY_FULL);
    return;
  }

  const bumpRaw = i32[HDR.DYN_BUMP >> 2];
  const bump = width === 8 ? (bumpRaw + 7) & ~7 : bumpRaw;
  if (bump + width > S.DYN_DATA_OFFSET + S.DYN_DATA_SIZE) {
    fail(ERR.DEFINE_OOM, width);
    setDynStatus(ERR.DEFINE_OOM);
    return;
  }

  const dataOffset = bump;
  Atomics.store(i32, HDR.DYN_BUMP >> 2, bump + width);
  u8.fill(0, dataOffset, dataOffset + width);

  const entryOff = S.DYN_REGISTRY_OFFSET + count * S.DYN_ENTRY_SIZE;
  u32[entryOff >> 2] = nameHash;
  u32[(entryOff + 4) >> 2] = dynPackTypeSize(typeCode, typeCode === DYN_TYPE.STR || typeCode === DYN_TYPE.SLAB ? size : width);
  u32[(entryOff + 8) >> 2] = dataOffset;
  u32[(entryOff + 12) >> 2] = nameHash2;
  // DYN_COUNT advances last: a UI reader never observes a half-written entry.
  Atomics.store(i32, HDR.DYN_COUNT >> 2, count + 1);
}

// ============================================================================
// LIST OPERATIONS
// ============================================================================

/**
 * List field layout: [u32 slabOffset, u32 count, u32 capacity].
 * Elements are u32 values in slab memory. Block sizing is always
 * `capacity * elementSize` — never `count * ...`.
 */

/** @type {Map<number, import("./schema.js").FieldDef>} */
const DEF_BY_OFFSET = new Map(
  Object.values(FIELDS).map((/** @type {import("./schema.js").FieldDef} */ f) => [f.offset, f]),
);

/** Fixed-width numeric field kinds that SET_NUMERIC can write (4 or 8 bytes). */
const NUMERIC_TYPES = new Set(["u32", "i32", "f32", "f64", "bool"]);

/**
 * @param {number} fieldOffset
 * @param {number} lo - low 32 bits (or the whole 4-byte value, bit-cast)
 * @param {number} hi - high 32 bits (f64 only)
 */
function setNumericField(fieldOffset, lo, hi) {
  const def = fieldDefForOffset(fieldOffset);
  if (!def || !NUMERIC_TYPES.has(def.type)) {
    fail(ERR.FIELD_TYPE_MISMATCH, fieldOffset);
    return;
  }
  if (def.size === 8) {
    undoRecordBytes(fieldOffset, 8);
    u32[fieldOffset >> 2] = lo >>> 0;
    u32[(fieldOffset + 4) >> 2] = hi >>> 0;
    logChange(fieldOffset);
    undoRecordPostBytes(fieldOffset, 8);
  } else {
    undoRecordU32(fieldOffset);
    u32[fieldOffset >> 2] = lo >>> 0;
    logChange(fieldOffset);
    undoRecordPostU32(fieldOffset);
  }
  undoCommit();
}

/** @param {number} fieldOffset */
function fieldDefForOffset(fieldOffset) {
  return DEF_BY_OFFSET.get(fieldOffset) || null;
}

/**
 * @param {number} fieldOffset
 * @param {number} value
 * @param {import("./schema.js").FieldDef} def
 */
function listPush(fieldOffset, value, def) {
  const elemSize = def.elementSize || 4;
  const maxLen = def.maxLen || 256;

  const slabOff = u32[fieldOffset >> 2];
  const count = u32[(fieldOffset + 4) >> 2];
  const capacity = u32[(fieldOffset + 8) >> 2];

  if (count >= maxLen) {
    fail(ERR.LIST_MAX_LEN, maxLen);
    return;
  }

  if (slabOff !== 0 && count < capacity) {
    // In place — the only allocation-free list mutation.
    if (undoReserve(fieldOffset)) {
      u32[(pendingSlot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.LIST;
      u32[(pendingSlot + UNDO_REC.KIND) >> 2] = UNDO_LIST.PUSH;
      u32[(pendingSlot + UNDO_REC.AUX0) >> 2] = count;
      u32[(pendingSlot + UNDO_REC.AUX4) >> 2] = value;
      undoAdvance();
    }
    u32[(slabOff + count * elemSize) >> 2] = value;
    u32[(fieldOffset + 4) >> 2] = count + 1;
    return;
  }

  // Grow: double capacity (min 8), copy existing, append, swap the pointer.
  const newCap = Math.min(Math.max(capacity * 2, 8), maxLen);
  const newOff = regionAlloc(SLAB, newCap * elemSize);
  if (newOff === 0) {
    fail(ERR.SLAB_OOM, newCap * elemSize);
    return;
  }

  const preLen = count * elemSize;
  let spillOff = 0;
  // Only copy the pre-state when a record will actually reference it; with undo
  // disabled (or suppressed during redo replay) an unconditional alloc would
  // leak an unreferenced spill block on every growth.
  if (preLen > 0 && undoIsEnabled()) {
    spillOff = regionAlloc(SPILL, preLen);
    if (spillOff === 0) {
      // Without the copy, undo of this growth could not rebuild the old list.
      fail(ERR.SPILL_OOM, preLen);
      regionFree(SLAB, newOff, newCap * elemSize);
      return;
    }
    for (let i = 0; i < preLen; i++) u8[spillOff + i] = u8[slabOff + i];
  }

  // Copy the existing elements into the fresh block before appending. Without
  // this the grown list reads back zeroed below the high-water mark.
  for (let i = 0; i < preLen; i++) u8[newOff + i] = u8[slabOff + i];
  u32[(newOff + count * elemSize) >> 2] = value;

  if (undoReserve(fieldOffset)) {
    u32[(pendingSlot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.LIST;
    u32[(pendingSlot + UNDO_REC.KIND) >> 2] = UNDO_LIST.PUSH_GROW;
    u32[(pendingSlot + UNDO_REC.PRE_OFF) >> 2] = spillOff;
    u32[(pendingSlot + UNDO_REC.PRE_LEN) >> 2] = preLen;
    u32[(pendingSlot + UNDO_REC.AUX0) >> 2] = count;
    u32[(pendingSlot + UNDO_REC.AUX1) >> 2] = capacity;
    u32[(pendingSlot + UNDO_REC.AUX4) >> 2] = value;
    undoAdvance();
  }

  // The old block is freed now, not at eviction: the record holds its own copy.
  if (slabOff !== 0) regionFree(SLAB, slabOff, capacity * elemSize);

  u32[fieldOffset >> 2] = newOff;
  u32[(fieldOffset + 4) >> 2] = count + 1;
  u32[(fieldOffset + 8) >> 2] = newCap;
}

/** @param {number} fieldOffset */
function listPop(fieldOffset) {
  const count = u32[(fieldOffset + 4) >> 2];
  if (count === 0) return;

  if (undoReserve(fieldOffset)) {
    u32[(pendingSlot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.LIST;
    u32[(pendingSlot + UNDO_REC.KIND) >> 2] = UNDO_LIST.POP;
    u32[(pendingSlot + UNDO_REC.AUX0) >> 2] = count;
    undoAdvance();
  }
  u32[(fieldOffset + 4) >> 2] = count - 1;
}

/**
 * @param {number} fieldOffset
 * @param {number} index
 * @param {number} value
 * @param {import("./schema.js").FieldDef} def
 */
function listSetAt(fieldOffset, index, value, def) {
  const count = u32[(fieldOffset + 4) >> 2];
  if (index >= count) {
    fail(ERR.LIST_INDEX_RANGE, index);
    return;
  }
  const wordAddr = (u32[fieldOffset >> 2] + index * (def.elementSize || 4)) >> 2;
  const oldValue = u32[wordAddr];

  if (undoReserve(fieldOffset)) {
    u32[(pendingSlot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.LIST;
    u32[(pendingSlot + UNDO_REC.KIND) >> 2] = UNDO_LIST.SET_AT;
    u32[(pendingSlot + UNDO_REC.AUX0) >> 2] = count;
    u32[(pendingSlot + UNDO_REC.AUX2) >> 2] = index;
    u32[(pendingSlot + UNDO_REC.AUX3) >> 2] = oldValue;
    u32[(pendingSlot + UNDO_REC.AUX4) >> 2] = value;
    undoAdvance();
  }
  u32[wordAddr] = value;
}

/**
 * @param {number} fieldOffset
 * @param {import("./schema.js").FieldDef} def
 */
function listClear(fieldOffset, def) {
  const slabOff = u32[fieldOffset >> 2];
  if (slabOff === 0) return;

  const count = u32[(fieldOffset + 4) >> 2];
  const capacity = u32[(fieldOffset + 8) >> 2];
  const elemSize = def.elementSize || 4;

  const preLen = count * elemSize;
  let spillOff = 0;
  // Gate on undo being enabled: an unconditional spill copy would leak an
  // unreferenced block whenever undoReserve() refuses the record.
  if (preLen > 0 && undoIsEnabled()) {
    spillOff = regionAlloc(SPILL, preLen);
    if (spillOff === 0) {
      fail(ERR.SPILL_OOM, preLen);
      return; // refuse to clear what we could not make undoable
    }
    for (let i = 0; i < preLen; i++) u8[spillOff + i] = u8[slabOff + i];
  }

  if (undoReserve(fieldOffset)) {
    u32[(pendingSlot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.LIST;
    u32[(pendingSlot + UNDO_REC.KIND) >> 2] = UNDO_LIST.CLEAR;
    u32[(pendingSlot + UNDO_REC.PRE_OFF) >> 2] = spillOff;
    u32[(pendingSlot + UNDO_REC.PRE_LEN) >> 2] = preLen;
    u32[(pendingSlot + UNDO_REC.AUX0) >> 2] = count;
    u32[(pendingSlot + UNDO_REC.AUX1) >> 2] = capacity;
    undoAdvance();
  }

  regionFree(SLAB, slabOff, capacity * elemSize);
  u32[fieldOffset >> 2] = 0;
  u32[(fieldOffset + 4) >> 2] = 0;
  u32[(fieldOffset + 8) >> 2] = 0;
}

/**
 * Rebuild a list field's block from a copy, replacing whatever it points at.
 * @param {number} fieldOffset
 * @param {number} capacity
 * @param {number} srcOffset
 * @param {number} srcLen
 * @param {import("./schema.js").FieldDef} def
 * @returns {boolean} false on allocation failure
 */
function listRestore(fieldOffset, capacity, srcOffset, srcLen, def) {
  const elemSize = def.elementSize || 4;
  const cur = u32[fieldOffset >> 2];
  if (cur !== 0) regionFree(SLAB, cur, u32[(fieldOffset + 8) >> 2] * elemSize);
  u32[fieldOffset >> 2] = 0;
  u32[(fieldOffset + 4) >> 2] = 0;
  u32[(fieldOffset + 8) >> 2] = 0;

  if (capacity === 0 || srcLen === 0) return true;

  const off = regionAlloc(SLAB, capacity * elemSize);
  if (off === 0) {
    fail(ERR.SLAB_OOM, capacity * elemSize);
    return false;
  }
  for (let i = 0; i < srcLen; i++) u8[off + i] = u8[srcOffset + i];
  u32[fieldOffset >> 2] = off;
  u32[(fieldOffset + 4) >> 2] = srcLen / elemSize;
  u32[(fieldOffset + 8) >> 2] = capacity;
  return true;
}

// ============================================================================
// UNDO / REDO LOG
// ============================================================================

/**
 * History is a window [UNDO_FLOOR, UNDO_HEAD) with UNDO_CURSOR inside it.
 * Pushing past UNDO_MAX_DEPTH evicts the OLDEST records and shifts the window
 * down with a single allocation-free `copyWithin`.
 *
 * Coalescing merges consecutive writes to the same field+opcode, keeping the
 * first pre-state and the last post-state. That is only sound for idempotent
 * assignments, so stateful ops (RESET, LIST_PUSH/POP/CLEAR) never
 * coalesce — merging those would lose intermediate values. INCREMENT_COUNTER
 * does coalesce: its group round-trips as one pre-to-post step.
 */

/**
 * Coalescing replaces the open record's POST-state with the new one while keeping
 * its PRE-state, which is only sound for commands that actually record a
 * post-state. Commands that carry no post-state — LIST_* and RESET — would keep
 * a stale post and replay wrongly, so they never merge. LIST_SET_AT is excluded
 * for a second reason: coalescing keys on field+opcode, not index, so two writes
 * to different elements would merge into one.
 *
 * Merging same-field/same-opcode writes is a deliberate user opt-in
 * (coalesceUndo: true) for typing bursts: the group round-trips as one step
 * (first pre → last post) and cannot be stepped back one write at a time.
 *
 * @type {Set<number>}
 */
const COALESCIBLE = new Set([
  CMD.SET_USER_NAME,
  CMD.SET_USER_AGE,
  CMD.INCREMENT_COUNTER,
  CMD.SLAB_REALLOC_WRITE,
  CMD.SLAB_MULTI_WRITE,
]);

let undoBuilding = false;
/** @type {number} byte offset of the record being written, or -1 */
let pendingSlot = -1;
/**
 * @type {number} byte offset of THIS command's record, for post-state capture.
 * Survives undoAdvance() (post-state is written after the mutation lands) and
 * is cleared by undoCommit(). -1 when the command records nothing.
 */
let postSlot = -1;
/**
 * True while the current command's write was MERGED into an existing record.
 * A merge must preserve the first command's pre-state and refresh only the
 * post-state; overwriting pre with the current value (which equals the previous
 * post) is what made coalescing lose history.
 */
let undoMerged = false;
/** Set while redoApply replays an op, so replay records no history. */
let undoSuppressed = false;

function undoIsEnabled() {
  return !undoSuppressed && !checkpointing && i32[HDR.UNDO_ENABLED >> 2] === 1;
}

/** True while a CHECKPOINT_BEGIN..CHECKPOINT_END group is open. */
let checkpointing = false;
/** Slot of the open checkpoint's record, for the END command's post-state. */
let checkpointSlot = -1;

/**
 * Reserve the record slot for a mutation of `fieldOffset`.
 * Returns true when `pendingSlot` is live; the caller fills TYPE/payload then
 * calls undoAdvance(). A coalesced merge returns true WITHOUT advancing, so the
 * cursor stays put and the pre-state from the first write is preserved.
 * @param {number} fieldOffset
 */
function undoReserve(fieldOffset) {
  pendingSlot = -1;
  postSlot = -1;
  if (!undoIsEnabled()) return false;

  const cursor = i32[HDR.UNDO_CURSOR >> 2];
  const floor = i32[HDR.UNDO_FLOOR >> 2];

  // Recording new history invalidates the redo branch: those slots are about to
  // be overwritten, so release what they own before they become unreachable.
  const head = i32[HDR.UNDO_HEAD >> 2];
  if (cursor < head) {
    for (let idx = cursor; idx < head; idx++) releaseRecordSlot(undoSlotOffset(idx));
    Atomics.store(i32, HDR.UNDO_HEAD >> 2, cursor);
  }

  if (
    COALESCIBLE.has(currentOpcode) &&
    i32[HDR.UNDO_COALESCE >> 2] === 1 &&
    cursor > floor &&
    cursor === i32[HDR.UNDO_HEAD >> 2]
  ) {
    const prev = undoSlotOffset(cursor - 1);
    if (
      u32[(prev + UNDO_REC.FIELD) >> 2] === fieldOffset &&
      u32[(prev + UNDO_REC.OPCODE) >> 2] === currentOpcode
    ) {
      pendingSlot = prev;
      undoMerged = true;
      return true; // merged into the existing record
    }
  }
  undoMerged = false;

  if (cursor - floor >= UNDO_MAX_DEPTH) shiftOutFloor();

  const slot = undoSlotOffset(i32[HDR.UNDO_CURSOR >> 2]);
  // Defined words are zeroed. Reserved tail bytes may hold stale data, but no
  // reader of the defined area can observe it because the cursor advances after.
  u8.fill(0, slot, slot + UNDO_REC_HEADER_BYTES);
  u32[(slot + UNDO_REC.OPCODE) >> 2] = currentOpcode;
  u32[(slot + UNDO_REC.FIELD) >> 2] = fieldOffset;
  pendingSlot = slot;
  undoBuilding = true;
  return true;
}

/** Publish the reserved record (advance cursor + head by one). */
function undoAdvance() {
  // A coalesced merge never advanced, so undoBuilding is false here — but the
  // merged record is still the one this command's post-state belongs to.
  postSlot = pendingSlot;
  if (!undoBuilding) return;
  undoBuilding = false;
  const cursor = i32[HDR.UNDO_CURSOR >> 2];
  Atomics.store(i32, HDR.UNDO_CURSOR >> 2, cursor + 1);
  Atomics.store(i32, HDR.UNDO_HEAD >> 2, cursor + 1);
  pendingSlot = -1;
}

/**
 * Close a command's undo work. Called at the end of every mutating command —
 * including the ones that recorded nothing — so the per-command state never
 * leaks into the next command.
 *
 * A command that recorded anything already dropped the redo branch in
 * undoReserve (the only place a slot is overwritten), so this is normally a
 * no-op beyond clearing the module-local state.
 */
function undoCommit() {
  pendingSlot = -1;
  postSlot = -1;
  undoBuilding = false;
}

// ---- record builders -----------------------------------------------------

/** @param {number} fieldOffset */
function undoRecordU32(fieldOffset) {
  if (!undoReserve(fieldOffset)) return;
  u32[(pendingSlot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.U32;
  u32[(pendingSlot + UNDO_REC.PRE_LEN) >> 2] = 4;
  if (!undoMerged) u32[(pendingSlot + UNDO_REC.AUX0) >> 2] = u32[fieldOffset >> 2];
  undoAdvance();
}

/** @param {number} fieldOffset */
function undoRecordPostU32(fieldOffset) {
  if (postSlot < 0) return;
  u32[(postSlot + UNDO_REC.POST_LEN) >> 2] = 4;
  u32[(postSlot + UNDO_REC.AUX1) >> 2] = u32[fieldOffset >> 2];
}

/**
 * @param {number} fieldOffset
 * @param {number} length
 */
function undoRecordBytes(fieldOffset, length) {
  if (!undoReserve(fieldOffset)) return;
  // A merge keeps the first command's copy; allocating a second one would
  // record "after the previous write" as the pre-state and lose the original.
  if (undoMerged) {
    undoAdvance();
    return;
  }
  const spillOff = regionAlloc(SPILL, length);
  if (spillOff === 0) {
    // No room: record nothing rather than a lossy record.
    fail(ERR.SPILL_OOM, length);
    pendingSlot = -1;
    undoBuilding = false;
    return;
  }
  for (let i = 0; i < length; i++) u8[spillOff + i] = u8[fieldOffset + i];
  u32[(pendingSlot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.BYTES;
  u32[(pendingSlot + UNDO_REC.PRE_OFF) >> 2] = spillOff;
  u32[(pendingSlot + UNDO_REC.PRE_LEN) >> 2] = length;
  undoAdvance();
}

/**
 * @param {number} fieldOffset
 * @param {number} length
 */
function undoRecordPostBytes(fieldOffset, length) {
  if (postSlot < 0) return;
  // A merge overwrites the previous POST block; without freeing it the old
  // block stays orphaned until the record itself is released.
  const oldPostOff = u32[(postSlot + UNDO_REC.POST_OFF) >> 2];
  if (oldPostOff !== 0) {
    regionFree(SPILL, oldPostOff, u32[(postSlot + UNDO_REC.POST_LEN) >> 2]);
  }
  const spillOff = regionAlloc(SPILL, length);
  if (spillOff === 0) {
    fail(ERR.SPILL_OOM, length);
    // The old post is already freed: record no post rather than pointing at a
    // released block (replay of a stale post would restore a wrong value).
    u32[(postSlot + UNDO_REC.POST_OFF) >> 2] = 0;
    u32[(postSlot + UNDO_REC.POST_LEN) >> 2] = 0;
    return;
  }
  for (let i = 0; i < length; i++) u8[spillOff + i] = u8[fieldOffset + i];
  u32[(postSlot + UNDO_REC.POST_OFF) >> 2] = spillOff;
  u32[(postSlot + UNDO_REC.POST_LEN) >> 2] = length;
}

/** @param {number} fieldOffset */
function undoRecordSlabPre(fieldOffset) {
  if (!undoReserve(fieldOffset)) return;
  u32[(pendingSlot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.SLAB;
  if (undoMerged) {
    undoAdvance();
    return;
  }

  const oldOffset = u32[fieldOffset >> 2];
  const oldLength = u32[(fieldOffset + 4) >> 2];
  u32[(pendingSlot + UNDO_REC.AUX0) >> 2] = oldOffset;
  u32[(pendingSlot + UNDO_REC.AUX1) >> 2] = oldLength;

  if (oldOffset !== 0 && oldLength !== 0) {
    const spillOff = regionAlloc(SPILL, oldLength);
    if (spillOff === 0) {
      // Contents unrecoverable: undo can still restore "empty", so the field
      // never ends up in an inconsistent state — but the value is not restored.
      fail(ERR.SPILL_OOM, oldLength);
    } else {
      for (let i = 0; i < oldLength; i++) u8[spillOff + i] = u8[oldOffset + i];
      u32[(pendingSlot + UNDO_REC.PRE_OFF) >> 2] = spillOff;
      u32[(pendingSlot + UNDO_REC.PRE_LEN) >> 2] = oldLength;
    }
  }
  undoAdvance();
}

/** @param {number} fieldOffset */
function undoRecordSlabPost(fieldOffset) {
  if (postSlot < 0) return;
  const newOffset = u32[fieldOffset >> 2];
  const newLength = u32[(fieldOffset + 4) >> 2];

  // Same merge-overwrite rule as undoRecordPostBytes: release the previous
  // POST block before replacing it. This MUST also happen when the new state
  // is empty - otherwise a merged record keeps a stale POST and redo would
  // replay the previous write instead of the clear.
  const oldPostOff = u32[(postSlot + UNDO_REC.POST_OFF) >> 2];
  if (oldPostOff !== 0) {
    regionFree(SPILL, oldPostOff, u32[(postSlot + UNDO_REC.POST_LEN) >> 2]);
  }
  if (newOffset === 0 || newLength === 0) {
    u32[(postSlot + UNDO_REC.POST_OFF) >> 2] = 0;
    u32[(postSlot + UNDO_REC.POST_LEN) >> 2] = 0;
    return;
  }
  const spillOff = regionAlloc(SPILL, newLength);
  if (spillOff === 0) {
    fail(ERR.SPILL_OOM, newLength);
    u32[(postSlot + UNDO_REC.POST_OFF) >> 2] = 0;
    u32[(postSlot + UNDO_REC.POST_LEN) >> 2] = 0;
    return;
  }
  for (let i = 0; i < newLength; i++) u8[spillOff + i] = u8[newOffset + i];
  u32[(postSlot + UNDO_REC.POST_OFF) >> 2] = spillOff;
  u32[(postSlot + UNDO_REC.POST_LEN) >> 2] = newLength;
}

/**
 * Capture the primary fields plus every variable field's contents in one spill
 * block. Payload format (all u32-aligned, parsed by restoreReset):
 *   [0] u32 user_id · [4] u32 user_age · [8] u32 counter
 *   [12 .. 12+nameSize) user_name bytes
 *   [n] u32 varCount, then varCount × { u32 fieldOffset, u32 byteLen }
 *   then the concatenated payload bytes for each entry.
 *
 * Used by RESET (pre-state) and CHECKPOINT (pre- and post-state).
 * @returns {{ spillOff: number, payloadLen: number }} spillOff 0 on OOM
 */
function captureStateSpill() {
  const nameSize = FIELDS.user_name.size;

  // Pass 1: measure.
  let payloadLen =
    12 + nameSize + RESET_NUMERIC_FIELDS.reduce((sum, f) => sum + f.size, 0) + 4;
  /** @type {{ name: string, off: number, len: number }[]} */
  const captured = [];
  for (const name of VAR_FIELDS) {
    const f = FIELDS[name];
    const off = u32[f.offset >> 2];
    if (off === 0) continue;
    // Slab stores its byte length; lists store a capacity, so element count
    // must become a byte length here.
    const len =
      f.type === "list"
        ? u32[(f.offset + 4) >> 2] * (f.elementSize || 4)
        : u32[(f.offset + 4) >> 2];
    if (len === 0) continue;
    captured.push({ name, off, len });
    payloadLen += 8 + len;
  }

  const spillOff = regionAlloc(SPILL, payloadLen);
  if (spillOff === 0) {
    fail(ERR.SPILL_OOM, payloadLen);
    return { spillOff: 0, payloadLen: 0 };
  }

  u32[spillOff >> 2] = u32[FIELDS.user_id.offset >> 2];
  u32[(spillOff + 4) >> 2] = u32[FIELDS.user_age.offset >> 2];
  u32[(spillOff + 8) >> 2] = u32[FIELDS.counter.offset >> 2];
  for (let i = 0; i < nameSize; i++) u8[spillOff + 12 + i] = u8[FIELDS.user_name.offset + i];
  let numCursor = 12 + nameSize;
  for (const f of RESET_NUMERIC_FIELDS) {
    for (let w = 0; w < f.size / 4; w++) {
      u32[(spillOff + numCursor) >> 2] = u32[(f.offset + w * 4) >> 2];
      numCursor += 4;
    }
  }

  let cursor = 12 + nameSize + RESET_NUMERIC_FIELDS.reduce((sum, f) => sum + f.size, 0);
  u32[(spillOff + cursor) >> 2] = captured.length;
  cursor += 4;
  const tableSize = captured.length * 8;
  let dataAt = spillOff + cursor + tableSize;
  for (const c of captured) {
    u32[(spillOff + cursor) >> 2] = FIELDS[c.name].offset;
    u32[(spillOff + cursor + 4) >> 2] = c.len;
    cursor += 8;
    for (let i = 0; i < c.len; i++) u8[dataAt + i] = u8[c.off + i];
    dataAt += c.len;
  }

  return { spillOff, payloadLen };
}

/** Record the pre-state of a RESET. */
function undoRecordReset() {
  if (!undoIsEnabled()) return;

  if (!undoReserve(0)) {
    // undoReserve(0) can't coalesce (RESET isn't in COALESCIBLE), so FIELD=0 is
    // just a marker; the record's own payload identifies what it restored.
    return;
  }
  const slot = pendingSlot;
  u32[(slot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.RESET;

  const cap = captureStateSpill();
  if (cap.spillOff === 0) {
    pendingSlot = -1;
    undoBuilding = false;
    return;
  }

  u32[(slot + UNDO_REC.PRE_OFF) >> 2] = cap.spillOff;
  u32[(slot + UNDO_REC.PRE_LEN) >> 2] = cap.payloadLen;
  undoAdvance();
}

/**
 * Record the pre-state of a CHECKPOINT group. One undo() step later unwinds
 * every mutation made until CHECKPOINT_END, because none of them record.
 * @returns {boolean} false when no record was written (undo disabled or OOM)
 */
function undoRecordCheckpoint() {
  if (!undoIsEnabled()) return false;
  if (!undoReserve(0)) return false;
  const slot = pendingSlot;
  u32[(slot + UNDO_REC.TYPE) >> 2] = UNDO_TYPE.CHECKPOINT;

  const cap = captureStateSpill();
  if (cap.spillOff === 0) {
    pendingSlot = -1;
    undoBuilding = false;
    return false;
  }

  u32[(slot + UNDO_REC.PRE_OFF) >> 2] = cap.spillOff;
  u32[(slot + UNDO_REC.PRE_LEN) >> 2] = cap.payloadLen;
  undoAdvance();
  checkpointSlot = slot;
  return true;
}

/**
 * Capture the group's post-state into the open checkpoint record so redo() can
 * replay it. Called by CHECKPOINT_END.
 */
function undoRecordCheckpointPost() {
  if (checkpointSlot < 0) return;
  const cap = captureStateSpill();
  if (cap.spillOff === 0) {
    // Post lost to OOM: undo still works, redo of the group will not replay.
    checkpointSlot = -1;
    return;
  }
  u32[(checkpointSlot + UNDO_REC.POST_OFF) >> 2] = cap.spillOff;
  u32[(checkpointSlot + UNDO_REC.POST_LEN) >> 2] = cap.payloadLen;
  checkpointSlot = -1;
}

// ---- apply ---------------------------------------------------------------

function undoApply() {
  const cursor = i32[HDR.UNDO_CURSOR >> 2];
  if (cursor <= i32[HDR.UNDO_FLOOR >> 2]) {
    fail(ERR.UNDO_UNDERRUN, 0);
    return;
  }

  const newCursor = cursor - 1;
  const slot = undoSlotOffset(newCursor);
  const type = u32[(slot + UNDO_REC.TYPE) >> 2];
  const fieldOffset = u32[(slot + UNDO_REC.FIELD) >> 2];
  const preOff = u32[(slot + UNDO_REC.PRE_OFF) >> 2];
  const preLen = u32[(slot + UNDO_REC.PRE_LEN) >> 2];

  switch (type) {
    case UNDO_TYPE.U32: {
      u32[fieldOffset >> 2] = u32[(slot + UNDO_REC.AUX0) >> 2];
      logChange(fieldOffset);
      recalculatePermissions();
      break;
    }
    case UNDO_TYPE.BYTES: {
      if (preOff !== 0) {
        for (let i = 0; i < preLen; i++) u8[fieldOffset + i] = u8[preOff + i];
      }
      logChange(fieldOffset);
      recalculatePermissions();
      break;
    }
    case UNDO_TYPE.SLAB: {
      if (preOff !== 0) slabRestore(fieldOffset, preOff, preLen);
      else slabWrite(fieldOffset, -1, 0);
      logChange(fieldOffset);
      break;
    }
    case UNDO_TYPE.LIST: {
      undoListApply(slot, fieldOffset);
      logChange(fieldOffset);
      break;
    }
    case UNDO_TYPE.RESET: {
      if (preOff !== 0) restoreReset(preOff, preLen);
      recalculatePermissions();
      break;
    }
    case UNDO_TYPE.CHECKPOINT: {
      // Same payload format as RESET: restoreReset unwinds the whole group.
      if (preOff !== 0) restoreReset(preOff, preLen);
      recalculatePermissions();
      break;
    }
    default:
      fail(ERR.BAD_OPCODE, type);
      break;
  }

  Atomics.store(i32, HDR.UNDO_CURSOR >> 2, newCursor);
}

function redoApply() {
  const cursor = i32[HDR.UNDO_CURSOR >> 2];
  const head = i32[HDR.UNDO_HEAD >> 2];
  if (cursor >= head) {
    fail(ERR.UNDO_UNDERRUN, 0);
    return;
  }

  const slot = undoSlotOffset(cursor);
  const type = u32[(slot + UNDO_REC.TYPE) >> 2];
  const fieldOffset = u32[(slot + UNDO_REC.FIELD) >> 2];
  const postOff = u32[(slot + UNDO_REC.POST_OFF) >> 2];
  const postLen = u32[(slot + UNDO_REC.POST_LEN) >> 2];

  undoSuppressed = true;
  try {
    switch (type) {
      case UNDO_TYPE.U32: {
        u32[fieldOffset >> 2] = u32[(slot + UNDO_REC.AUX1) >> 2];
        logChange(fieldOffset);
        recalculatePermissions();
        break;
      }
      case UNDO_TYPE.BYTES: {
        if (postOff !== 0) {
          for (let i = 0; i < postLen; i++) u8[fieldOffset + i] = u8[postOff + i];
        }
        logChange(fieldOffset);
        recalculatePermissions();
        break;
      }
      case UNDO_TYPE.SLAB: {
        if (postOff !== 0) slabRestore(fieldOffset, postOff, postLen);
        else slabWrite(fieldOffset, -1, 0);
        logChange(fieldOffset);
        break;
      }
      case UNDO_TYPE.LIST: {
        redoListApply(slot, fieldOffset);
        logChange(fieldOffset);
        break;
      }
      case UNDO_TYPE.RESET: {
        resetFixedFields();
        recalculatePermissions();
        break;
      }
      case UNDO_TYPE.CHECKPOINT: {
        // Replay the group's post-state captured at CHECKPOINT_END. Without a
        // post payload (spill OOM at END) the group cannot be replayed; the
        // cursor still advances so history stays consistent.
        if (postOff !== 0) restoreReset(postOff, postLen);
        recalculatePermissions();
        break;
      }
      default:
        fail(ERR.BAD_OPCODE, type);
        break;
    }
  } finally {
    undoSuppressed = false;
  }

  Atomics.store(i32, HDR.UNDO_CURSOR >> 2, cursor + 1);
}

/**
 * @param {number} slot
 * @param {number} fieldOffset
 */
function undoListApply(slot, fieldOffset) {
  const kind = u32[(slot + UNDO_REC.KIND) >> 2];
  const def = fieldDefForOffset(fieldOffset);
  if (!def) {
    fail(ERR.FIELD_TYPE_MISMATCH, fieldOffset);
    return;
  }
  const elemSize = def.elementSize || 4;

  switch (kind) {
    case UNDO_LIST.PUSH:
    case UNDO_LIST.POP:
      // push undo: drop the appended element. pop undo: restore the count.
      u32[(fieldOffset + 4) >> 2] = u32[(slot + UNDO_REC.AUX0) >> 2];
      break;
    case UNDO_LIST.SET_AT: {
      const index = u32[(slot + UNDO_REC.AUX2) >> 2];
      const slabOff = u32[fieldOffset >> 2];
      if (slabOff !== 0 && index < u32[(fieldOffset + 8) >> 2]) {
        u32[(slabOff + index * elemSize) >> 2] = u32[(slot + UNDO_REC.AUX3) >> 2];
      }
      u32[(fieldOffset + 4) >> 2] = u32[(slot + UNDO_REC.AUX0) >> 2];
      break;
    }
    case UNDO_LIST.PUSH_GROW:
    case UNDO_LIST.CLEAR: {
      const count = u32[(slot + UNDO_REC.AUX0) >> 2];
      const capacity = u32[(slot + UNDO_REC.AUX1) >> 2];
      const preOff = u32[(slot + UNDO_REC.PRE_OFF) >> 2];
      const preLen = u32[(slot + UNDO_REC.PRE_LEN) >> 2];
      if (listRestore(fieldOffset, capacity, preOff, preLen, def)) {
        u32[(fieldOffset + 4) >> 2] = count;
      }
      break;
    }
    default:
      fail(ERR.BAD_OPCODE, kind);
      break;
  }
}

/**
 * Re-runs the forward mutation from the record's AUX words.
 * @param {number} slot
 * @param {number} fieldOffset
 */
function redoListApply(slot, fieldOffset) {
  const kind = u32[(slot + UNDO_REC.KIND) >> 2];
  const def = fieldDefForOffset(fieldOffset);
  if (!def) {
    fail(ERR.FIELD_TYPE_MISMATCH, fieldOffset);
    return;
  }

  switch (kind) {
    case UNDO_LIST.PUSH:
    case UNDO_LIST.PUSH_GROW: {
      const want = u32[(slot + UNDO_REC.AUX0) >> 2] + 1;
      const value = u32[(slot + UNDO_REC.AUX4) >> 2];
      for (let i = u32[(fieldOffset + 4) >> 2]; i < want; i++) listPush(fieldOffset, value, def);
      break;
    }
    case UNDO_LIST.POP:
      listPop(fieldOffset);
      break;
    case UNDO_LIST.SET_AT: {
      const index = u32[(slot + UNDO_REC.AUX2) >> 2];
      const slabOff = u32[fieldOffset >> 2];
      const elemSize = def.elementSize || 4;
      if (slabOff !== 0 && index < u32[(fieldOffset + 8) >> 2]) {
        u32[(slabOff + index * elemSize) >> 2] = u32[(slot + UNDO_REC.AUX4) >> 2];
      }
      break;
    }
    case UNDO_LIST.CLEAR:
      listClear(fieldOffset, def);
      break;
    default:
      fail(ERR.BAD_OPCODE, kind);
      break;
  }
}

/**
 * Undo a RESET from its spill payload: restore the scalars, the name, and every
 * captured variable block by rebuilding it from the copy.
 * @param {number} off
 * @param {number} len
 */
/**
 * @param {number} off
 * @param {number} len
 */
function restoreReset(off, len) {
  const nameSize = FIELDS.user_name.size;
  u32[FIELDS.user_id.offset >> 2] = u32[off >> 2];
  u32[FIELDS.user_age.offset >> 2] = u32[(off + 4) >> 2];
  u32[FIELDS.counter.offset >> 2] = u32[(off + 8) >> 2];
  for (let i = 0; i < nameSize; i++) u8[FIELDS.user_name.offset + i] = u8[off + 12 + i];
  let numCursor = 12 + nameSize;
  for (const f of RESET_NUMERIC_FIELDS) {
    for (let w = 0; w < f.size / 4; w++) {
      u32[(f.offset + w * 4) >> 2] = u32[(off + numCursor) >> 2];
      numCursor += 4;
    }
  }

  logChange(FIELDS.user_id.offset);
  logChange(FIELDS.user_name.offset);
  logChange(FIELDS.user_age.offset);
  logChange(FIELDS.counter.offset);
  for (const f of RESET_NUMERIC_FIELDS) logChange(f.offset);

  let cursor = 12 + nameSize + RESET_NUMERIC_FIELDS.reduce((sum, f) => sum + f.size, 0);
  const n = u32[(off + cursor) >> 2];
  cursor += 4;
  let dataAt = off + cursor + n * 8;
  /** @type {Set<number>} */
  const restored = new Set();
  for (let k = 0; k < n; k++) {
    const fieldOffset = u32[(off + cursor) >> 2];
    const byteLen = u32[(off + cursor + 4) >> 2];
    cursor += 8;
    const def = fieldDefForOffset(fieldOffset);
    if (def && def.type === "list") {
      const need = byteLen / (def.elementSize || 4);
      const capacity = capacityForCount(need, def);
      listRestore(fieldOffset, capacity, dataAt, byteLen, def);
    } else {
      slabRestore(fieldOffset, dataAt, byteLen);
    }
    restored.add(fieldOffset);
    logChange(fieldOffset);
    dataAt += byteLen;
  }

  // Fields absent from the payload were empty at capture time: free whatever
  // they point at now, or a checkpoint group that wrote them would keep the
  // write after undo.
  for (const name of VAR_FIELDS) {
    const f = FIELDS[name];
    if (restored.has(f.offset)) continue;
    const cur = u32[f.offset >> 2];
    if (cur === 0) continue;
    regionFree(SLAB, cur, requestedLenOf(f));
    u32[f.offset >> 2] = 0;
    u32[(f.offset + 4) >> 2] = 0;
    if (f.type === "list") u32[(f.offset + 8) >> 2] = 0;
    logChange(f.offset);
  }
  void len;
}

/**
 * Smallest list capacity that holds `count` elements, respecting maxLen.
 * @param {number} count
 * @param {import("./schema.js").FieldDef} def
 */
function capacityForCount(count, def) {
  const maxLen = def.maxLen || 256;
  let cap = 8;
  while (cap < count && cap < maxLen) cap *= 2;
  return Math.min(cap, maxLen);
}

// ---- history window maintenance -----------------------------------------

/**
 * Release the spill blocks a record references.
 * @param {number} slot
 */
function releaseRecordSlot(slot) {
  const preOff = u32[(slot + UNDO_REC.PRE_OFF) >> 2];
  if (preOff !== 0) regionFree(SPILL, preOff, u32[(slot + UNDO_REC.PRE_LEN) >> 2]);
  const postOff = u32[(slot + UNDO_REC.POST_OFF) >> 2];
  if (postOff !== 0) regionFree(SPILL, postOff, u32[(slot + UNDO_REC.POST_LEN) >> 2]);
}

/**
 * Evict the oldest record and shift the whole ring down by one slot.
 *
 * Shifting every physical slot (not just the live window) is deliberate: the
 * window can straddle the ring's wrap point, and a uniform shift is a relabeling
 * that is correct regardless — physical slot i takes the contents of i+1, which
 * is exactly "every logical index decreases by one". FLOOR therefore stays put
 * while CURSOR and HEAD step down by one.
 *
 * `copyWithin` on the SAB-backed u8 view is allocation-free; it costs one 16 KiB
 * memmove per eviction, only once UNDO_MAX_DEPTH is reached.
 */
function shiftOutFloor() {
  const floor = i32[HDR.UNDO_FLOOR >> 2];
  releaseRecordSlot(undoSlotOffset(floor));

  u8.copyWithin(
    UNDO_LOG_OFFSET,
    UNDO_LOG_OFFSET + UNDO_RECORD_SIZE,
    UNDO_LOG_OFFSET + S.UNDO_LOG_SIZE,
  );

  Atomics.store(i32, HDR.UNDO_HEAD >> 2, i32[HDR.UNDO_HEAD >> 2] - 1);
  Atomics.store(i32, HDR.UNDO_CURSOR >> 2, i32[HDR.UNDO_CURSOR >> 2] - 1);
}
