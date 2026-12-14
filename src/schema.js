/**
 * StateKernel Memory Layout Schema — SINGLE SOURCE OF TRUTH
 *
 * Every offset, size, opcode and record-layout constant in the project derives
 * from this file. Never hardcode an offset anywhere else: import it.
 *
 * After editing this file run `pnpm gen:schema` to regenerate
 * rust-kernel/src/schema_generated.rs (CI enforces freshness via
 * `pnpm check:schema` / tests/schema-drift.test.js).
 *
 * @see docs/PROTOCOL.md for the prose description of this layout.
 */

// ============================================================================
// SCHEMA VERSION
// ============================================================================

/**
 * Bumped whenever the byte layout changes incompatibly.
 * `restore()` refuses a snapshot whose version differs from this one.
 *
 * 1 — prototype layout (64-byte header, no spill arena, inline-only undo)
 * 2 — 96-byte header, undo spill arena, packed dynamic registry entries,
 *     batched command publication.
 */
export const SCHEMA_VERSION = 3;

/** First 4 bytes of every snapshot, used to reject foreign buffers. */
export const SNAPSHOT_MAGIC = 0x574b524e; // 'W''K''R''N'

/**
 * Snapshot envelope (u32 words, little-endian):
 *   [0]  magic
 *   [4]  schemaVersion
 *   [8]  sabSize
 *   [12] payloadLen
 *   [16] dynCount
 *   [20] dynBump
 *   [24..32) reserved, zero
 * then `payloadLen` bytes of STATE..SLAB state.
 *
 * dynCount/dynBump travel in the envelope because the dynamic registry's data
 * lives inside the payload but its control words live in the header, which is
 * deliberately not captured. Without them a restored registry would be readable
 * only as far as the *current* store happens to have defined.
 */
export const SNAPSHOT_HEADER_WORDS = 8;
export const SNAPSHOT_HEADER_SIZE = SNAPSHOT_HEADER_WORDS * 4; // 32

// ============================================================================
// CONFIGURABLE PARAMETERS
// ============================================================================

/**
 * Total SharedArrayBuffer size in bytes.
 * Control regions (rings + state + dyn + undo) ≈ 100 KiB (1024-slot command
 * ring), then 256 KiB slab heap, then 128 KiB undo spill arena ≈ 484 KiB used.
 * 512 KiB was the old fit for a 256-slot ring; with the 1024-slot ring the
 * layout invariant needs 1 MiB, which keeps ~540 KiB of headroom and is still
 * a fixed, one-time allocation.
 */
export const SAB_SIZE = 1048576; // 1 MiB

/** Slab heap size (variable-length data) */
export const SLAB_SIZE = 262144; // 256 KiB

/** Undo log ring buffer size */
export const UNDO_LOG_SIZE = 16384; // 16 KiB

/**
 * Undo spill arena: variable-length pre/post payloads for undo records.
 * Undo records themselves are fixed-size (128 B) and cannot hold a KB-scale
 * payload, so payloads are copied here and referenced by offset+length.
 */
export const SPILL_SIZE = 131072; // 128 KiB

/**
 * Maximum number of undo records retained.
 * When a push would exceed it, the OLDEST records are evicted (their spill
 * blocks are released). Undo then stops at the floor rather than replaying
 * overwritten records.
 */
export const UNDO_MAX_DEPTH = 100;

// ============================================================================
// REGION OFFSETS & SIZES
// ============================================================================

/** Header region: atomic control words */
export const HEADER_OFFSET = 0;
export const HEADER_SIZE = 96;

/**
 * Ring buffer size exponents (power-of-2 sizing allows bitmask-based wraparound).
 * Change these to retune the memory layout — everything else derives.
 */
export const CMD_RING_LEN_LOG2 = 10; // 2^10 = 1024 slots (was 256; the larger ring amortizes kernel wakes further and keeps B2-style bursts off the backpressure path entirely; +32 KiB still fits the 512 KiB SAB)
export const LOG_RING_LEN_LOG2 = 10; // 2^10 = 1024 slots

/** Command ring: SPSC slots for incoming mutations */
export const CMD_RING_OFFSET = HEADER_OFFSET + HEADER_SIZE; // 96
export const CMD_SLOT_SIZE = 128;
export const CMD_RING_LEN = 1 << CMD_RING_LEN_LOG2; // 1024
export const CMD_RING_SIZE = CMD_SLOT_SIZE * CMD_RING_LEN; // 131072

/**
 * Maximum slots a single atomic batch may occupy.
 * A multi-slot command is published as ONE batch (all slots written, then one
 * CMD_HEAD store), so the kernel can never observe a header slot without its
 * continuations. Capping a batch at half the ring guarantees a batch can never
 * fill the ring and deadlock the producer.
 */
export const CMD_BATCH_MAX_SLOTS = Math.min(CMD_RING_LEN / 2, 128); // 128; capped so CMD_BATCH_MAX_PAYLOAD (15,860 B) still fits the largest slab size class

/** Change-log ring: SPSC slots for mutated byte offsets */
export const LOG_RING_OFFSET = CMD_RING_OFFSET + CMD_RING_SIZE; // 32864
export const LOG_SLOT_SIZE = 4; // u32 offset per slot
export const LOG_RING_LEN = 1 << LOG_RING_LEN_LOG2; // 1024
export const LOG_RING_SIZE = LOG_SLOT_SIZE * LOG_RING_LEN; // 4096

/** State region: aligned to the next 4 KiB page boundary after the rings */
const RINGS_END = LOG_RING_OFFSET + LOG_RING_SIZE; // 36960
export const STATE_OFFSET = Math.ceil(RINGS_END / 4096) * 4096; // 40960

/** Reserved padding region between rings and state */
export const RESERVED_OFFSET = RINGS_END;
export const RESERVED_SIZE = STATE_OFFSET - RINGS_END; // 4000

/** Reserve fixed space for the state region (room to grow) */
export const STATE_REGION_BYTES = 4096; // 4 KiB for fixed schema fields

/**
 * Dynamic field registry region.
 * Each entry (16 bytes):
 *   [0]  u32 nameHash   — FNV-1a(name), forward
 *   [4]  u32 packed     — type in bits 0..3, size in bits 4..31
 *   [8]  u32 offset     — byte offset of the field's data
 *   [12] u32 nameHash2  — FNV-1a(reversed name), collision discriminant
 * Max 256 dynamic fields.
 */
export const DYN_REGISTRY_OFFSET = STATE_OFFSET + STATE_REGION_BYTES; // 45056
export const DYN_ENTRY_SIZE = 16;
export const DYN_MAX_FIELDS = 256;
export const DYN_REGISTRY_SIZE = DYN_ENTRY_SIZE * DYN_MAX_FIELDS; // 4096

/** Dynamic field data region (bump-allocated from here) */
export const DYN_DATA_OFFSET = DYN_REGISTRY_OFFSET + DYN_REGISTRY_SIZE; // 49152
export const DYN_DATA_SIZE = 4096; // 4 KiB for dynamic field values

/** Undo log region: ring buffer of fixed-size reverse-op records */
export const UNDO_LOG_OFFSET = DYN_DATA_OFFSET + DYN_DATA_SIZE; // 53248
export const UNDO_RECORD_SIZE = 128; // bytes per record
export const UNDO_RING_LEN = Math.floor(UNDO_LOG_SIZE / UNDO_RECORD_SIZE); // 128

/** Slab heap region: variable-length allocations */
export const SLAB_OFFSET = UNDO_LOG_OFFSET + UNDO_LOG_SIZE; // 69632

/**
 * Slab size classes (power-of-2 bytes). Each class has its own free list.
 * The largest class must cover CMD_BATCH_MAX_PAYLOAD (see below).
 */
export const SLAB_SIZE_CLASSES = [
  16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384,
];
export const SLAB_NUM_CLASSES = SLAB_SIZE_CLASSES.length;

/**
 * Slab header layout (at SLAB_OFFSET):
 *   [0]       u32 BUMP_PTR      — next free byte (absolute byte offset into SAB)
 *   [4..]     u32[N] FREE_LISTS — one head pointer per size class
 */
export const SLAB_HDR_BUMP = 0;
export const SLAB_HDR_FREE_LISTS = 4;
export const SLAB_HEADER_SIZE = 4 + 4 * SLAB_NUM_CLASSES; // 48
export const SLAB_HEAP_OFFSET = SLAB_OFFSET + SLAB_HEADER_SIZE; // 69680
export const SLAB_HEAP_END = SLAB_OFFSET + SLAB_SIZE; // 331776

/**
 * Undo spill arena — same header shape as the slab, own bump + free lists.
 * Blocks are allocated/freed by the kernel only, and referenced exclusively
 * by undo records. Freed when a record is evicted or its redo branch dropped.
 */
export const SPILL_OFFSET = SLAB_HEAP_END; // 331776
export const SPILL_HEADER_SIZE = SLAB_HEADER_SIZE;
export const SPILL_HEAP_OFFSET = SPILL_OFFSET + SPILL_HEADER_SIZE;
export const SPILL_HEAP_END = SPILL_OFFSET + SPILL_SIZE; // 462848

// ============================================================================
// HEADER LAYOUT (byte offsets; all 4-byte aligned, accessed via Int32Array)
// ============================================================================

/**
 * Single-writer ownership. "atomic" = every write uses Atomics.store and every
 * cross-thread read uses Atomics.load. Unmarked writes are plain but only from
 * the stated writer (SPSC: exactly one writer per word, always).
 *
 *   word          writer (atomic)            readers
 *   CMD_HEAD      UI                         kernel
 *   CMD_TAIL      kernel                     UI
 *   CMD_WAKER     both (exchange/store)      kernel (wait), UI (notify decision)
 *   LOG_HEAD      kernel                     UI
 *   LOG_TAIL      UI                         kernel
 *   VERSION       kernel                     UI
 *   READY         kernel                     UI
 *   ERROR_CODE    kernel                     UI
 *   ERROR_DETAIL  kernel                     UI
 *   UNDO_*        kernel                     UI (Atomics.load only)
 *   UNDO_FLOOR    kernel                     UI
 *   DYN_*         kernel                     UI
 *   SHUTDOWN      UI                         kernel (set once before terminate)
 *
 * Exception: HDR.UNDO_ENABLED / HDR.UNDO_COALESCE are written once by the UI
 * in the constructor, before the worker is spawned, and read-only afterwards.
 */
export const HDR = {
  /** Monotonic write index into command ring (UI writes) */
  CMD_HEAD: 0,
  /** Read index into command ring (Kernel reads/writes) */
  CMD_TAIL: 4,
  /** Waker flag: UI sets 1 and notifies, Kernel waits on 0 */
  CMD_WAKER: 8,
  /** Monotonic write index into change log (Kernel writes) */
  LOG_HEAD: 12,
  /** Read index into change log (UI reads/writes) */
  LOG_TAIL: 16,
  /** Version counter: bumped after each batch (Kernel writes) */
  VERSION: 20,
  /** Ready flag: 0 until Kernel boots, then 1 */
  READY: 24,
  /** Last error code — see ERR (kernel writes, UI surfaces via on("error")) */
  ERROR_CODE: 28,
  /** Undo log head: monotonic write index */
  UNDO_HEAD: 32,
  /** Undo log cursor: position in history (== HEAD when nothing is undone) */
  UNDO_CURSOR: 36,
  /** Undo enable flag: 0 = skip recording (perf), 1 = record */
  UNDO_ENABLED: 40,
  /** Undo coalesce flag: 1 = skip new record when previous targeted same field */
  UNDO_COALESCE: 44,
  /** Dynamic field count (kernel-managed) */
  DYN_COUNT: 48,
  /** Dynamic data bump pointer (byte offset into SAB) */
  DYN_BUMP: 52,
  /**
   * Undo floor: monotonic index of the OLDEST retained record.
   * Records below FLOOR have been evicted and must never be replayed.
   */
  UNDO_FLOOR: 56,
  /** Context for ERROR_CODE: offending offset/size/index (kernel writes) */
  ERROR_DETAIL: 60,
  /** Result of the last DEFINE_FIELD / dyn write — see ERR (kernel writes) */
  DYN_STATUS: 64,
  /**
   * Shutdown flag: UI sets 1 before dispose(); both kernels return from their
   * run loop instead of parking in Atomics.wait forever (kernel reads only).
   */
  SHUTDOWN: 68,
};

// ============================================================================
// ERROR CODES (HDR.ERROR_CODE / HDR.DYN_STATUS)
// ============================================================================

/**
 * Every failure path in the kernel sets ERROR_CODE (and DYN_STATUS for dynamic
 * ops) plus ERROR_DETAIL. Nothing may fail silently.
 *
 * Codes 1 and 2 keep their historical meaning (bad opcode / slab OOM) so a
 * stale schema_generated.rs still reports the same values for them.
 */
export const ERR = {
  NONE: 0,
  /** Opcode not present in the ring at that slot / not implemented */
  BAD_OPCODE: 1,
  /** Slab allocator out of memory (detail = requested size) */
  SLAB_OOM: 2,
  /** undo()/redo() with nothing in that direction */
  UNDO_UNDERRUN: 3,
  /** Spill arena exhausted; op applied but NOT undoable (detail = bytes) */
  SPILL_OOM: 4,
  /** Undo record truncated: payload exceeded CMD_BATCH_MAX_PAYLOAD */
  PAYLOAD_TOO_LARGE: 5,
  /** listSetAt index >= count (detail = index) */
  LIST_INDEX_RANGE: 6,
  /** listPush at maxLen (detail = maxLen) */
  LIST_MAX_LEN: 7,
  /** LIST_* opcode sent to a non-list field (detail = field offset) */
  FIELD_TYPE_MISMATCH: 8,
  /** Dynamic data region exhausted (detail = requested size) */
  DEFINE_OOM: 9,
  /** Dynamic registry full at DYN_MAX_FIELDS (detail = DYN_MAX_FIELDS) */
  DEFINE_REGISTRY_FULL: 10,
  /** Same hash pair, different name (detail = nameHash) */
  DEFINE_NAME_COLLISION: 11,
  /** size <= 0 or larger than the dyn data region (detail = size) */
  DEFINE_BAD_SIZE: 12,
  /** Field already defined (detail = nameHash) */
  DEFINE_EXISTS: 13,
  /** Command payload exceeded its slot/argument budget (detail = bytes) */
  NAME_TOO_LONG: 14,
  /** Argument failed validation, e.g. non-finite value (detail = arg index) */
  BAD_ARG: 15,
  /** Dynamic field referenced by hash does not exist (detail = nameHash) */
  DYN_NOT_FOUND: 16,
  /** Change-log ring stayed full for LOG_SPIN_LIMIT spins (UI not draining) */
  LOG_OVERFLOW: 17,
};

/** Reverse map for diagnostics/devtools: code → name. */
export const ERR_NAME = Object.fromEntries(
  Object.entries(ERR).map(([k, v]) => [v, k]),
);

// ============================================================================
// TYPE HELPERS
// ============================================================================

/** Type codes for dynamic fields */
export const DYN_TYPE = {
  U32: 0,
  STR: 1,
  SLAB: 2,
  F32: 3,
  F64: 4,
  I32: 5,
  BOOL: 6,
};

/**
 * Byte width of each dynamic field type. str/slab entries store the caller
 * requested size; numerics are fixed-width.
 * @param {number} type - a DYN_TYPE value
 * @param {number} [requestedSize]
 */
export function dynTypeWidth(type, requestedSize = 0) {
  switch (type) {
    case 1: // STR: caller-provided max byte length
    case 2: // SLAB: caller-provided max byte length
      return requestedSize;
    case 4: // F64
      return 8;
    default:
      return 4;
  }
}

/**
 * Pack a dynamic registry entry's type+size word.
 * @param {number} type - a DYN_TYPE value
 * @param {number} size - byte size of the field
 */
export function dynPackTypeSize(type, size) {
  return ((type & 0xf) | ((size & 0x0fffffff) << 4)) >>> 0;
}
/**
 * Extract type from a packed type+size word.
 * @param {number} packed
 */
export function dynTypeOf(packed) {
  return packed & 0xf;
}
/**
 * Extract size from a packed type+size word.
 * @param {number} packed
 */
export function dynSizeOf(packed) {
  return (packed >>> 4) & 0x0fffffff;
}

/**
 * FNV-1a 32-bit hash. Primary key in the dynamic registry.
 * @param {string} str
 * @returns {number}
 */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * FNV-1a over the REVERSED string — second, differently-seeded hash stored in
 * each registry entry. Two independent hashes make a name collision detectable
 * without widening DYN_ENTRY_SIZE (which would shift every downstream region).
 * @param {string} str
 * @returns {number}
 */
export function fnv1aReversed(str) {
  let h = 0x811c9dc5;
  for (let i = str.length - 1; i >= 0; i--) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// ============================================================================
// COMMAND SLOT LAYOUT
// ============================================================================

/**
 * Command slot field offsets (relative to slot start)
 * PAYLOAD is 112 bytes in a header slot, 124 in a CONTINUATION slot (which
 * spends only its first word on the opcode).
 */
export const CMD_SLOT = {
  OPCODE: 0, // u32
  ARG0: 4, // u32
  ARG1: 8, // u32
  ARG2: 12, // u32
  PAYLOAD: 16, // bytes[112]
};

/** Payload bytes carried by the first slot of a batch. */
export const CMD_FIRST_PAYLOAD = CMD_SLOT_SIZE - CMD_SLOT.PAYLOAD; // 112
/** Payload bytes carried by each CONTINUATION slot. */
export const CMD_CONT_PAYLOAD = CMD_SLOT_SIZE - 4; // 124
/** Largest payload expressible in one atomic batch. */
export const CMD_BATCH_MAX_PAYLOAD =
  CMD_FIRST_PAYLOAD + (CMD_BATCH_MAX_SLOTS - 1) * CMD_CONT_PAYLOAD; // 15,860

/**
 * Number of command slots needed for a payload of `byteLen`.
 * @param {number} byteLen
 * @returns {number}
 */
export function batchSlotsFor(byteLen) {
  if (byteLen <= CMD_FIRST_PAYLOAD) return 1;
  return (
    1 + Math.ceil((byteLen - CMD_FIRST_PAYLOAD) / CMD_CONT_PAYLOAD)
  );
}

// ============================================================================
// STATE SCHEMA (MVP)
// ============================================================================

/**
 * @typedef {Object} FieldDef
 * @property {number} offset
 * @property {'u32' | 'str' | 'slab' | 'list' | 'f32' | 'f64' | 'i32' | 'bool'} type
 * @property {number} size
 * @property {'u32'} [elementType]
 * @property {number} [elementSize]
 * @property {number} [maxLen]
 */

/**
 * Field definitions with offset, type, and size.
 * Type 'slab' uses 8 bytes: u32 offset + u32 length (pointer into slab region)
 * Type 'list' uses 12 bytes: u32 slabOffset + u32 count + u32 capacity
 * @type {Record<string, FieldDef>}
 */
export const FIELDS = {
  user_id: { offset: STATE_OFFSET + 0, type: "u32", size: 4 },
  user_name: { offset: STATE_OFFSET + 4, type: "str", size: 64 },
  user_age: { offset: STATE_OFFSET + 68, type: "u32", size: 4 },
  counter: { offset: STATE_OFFSET + 72, type: "u32", size: 4 },
  permissions: { offset: STATE_OFFSET + 76, type: "u32", size: 4 },
  user_bio: { offset: STATE_OFFSET + 80, type: "slab", size: 8 }, // u32 offset + u32 length
  scores: {
    offset: STATE_OFFSET + 88,
    type: "list",
    size: 12,
    elementType: "u32",
    elementSize: 4,
    maxLen: 256,
  },
  /** 32-bit float: read via Float32Array view */
  balance: { offset: STATE_OFFSET + 100, type: "f32", size: 4 },
  /** Signed 32-bit integer: read via Int32Array view */
  delta: { offset: STATE_OFFSET + 104, type: "i32", size: 4 },
  /** Boolean: u32 slot, only 0 (false) or 1 (true) */
  active: { offset: STATE_OFFSET + 108, type: "bool", size: 4 },
  /** 64-bit float, 8-byte aligned: read via Float64Array view */
  price: { offset: STATE_OFFSET + 112, type: "f64", size: 8 },
  /** String list: slab holds u32 count + [u32 byteLen + UTF-8 bytes]* */
  tags: { offset: STATE_OFFSET + 120, type: "slab", size: 8 },
  /** Date (f64, ms since Unix epoch); 0 = unset */
  last_seen: { offset: STATE_OFFSET + 128, type: "f64", size: 8 },
};

/** Total state region size (sum of all field sizes) */
export const STATE_SIZE = 4 + 64 + 4 + 4 + 4 + 8 + 12 + 4 + 4 + 4 + 8 + 8 + 8; // 136 bytes

// ============================================================================
// OPCODE SPECIFICATION
// ============================================================================

/**
 * Command opcodes.
 *
 * ⚠️ Opcodes are part of the wire protocol: NEVER renumber or reuse a retired
 * value. A stale schema_generated.rs would then silently reinterpret one
 * opcode as the other. Retired slots stay as commented gaps.
 */
export const CMD = {
  NOOP: 0,
  SET_USER_NAME: 1,
  SET_USER_AGE: 2,
  INCREMENT_COUNTER: 3,
  RESET: 4,
  /** Allocate slab block (or reuse if a class fits), write payload, set field pointer */
  SLAB_REALLOC_WRITE: 5,
  /** Undo most recent mutation */
  UNDO: 6,
  /** Redo most recently undone mutation */
  REDO: 7,
  /** Multi-slot slab write: arg0=field, arg1=total bytes, arg2=slot count */
  SLAB_MULTI_WRITE: 8,
  /** Continuation slot (payload only, no header) */
  CONTINUATION: 9,
  /** Push element to list field: arg0=field offset, arg1=value */
  LIST_PUSH: 10,
  /** Pop last element from list field: arg0=field offset */
  LIST_POP: 11,
  /** Set element at index: arg0=field offset, arg1=index, arg2=value */
  LIST_SET_AT: 12,
  /** Clear all elements: arg0=field offset */
  LIST_CLEAR: 13,
  /** Define a runtime field: arg0=type, arg1=size, arg2=nameHash, arg3=nameHash2, payload=name */
  DEFINE_FIELD: 14,
  // 15 — RETIRED (was RESTORE). restore() is a client-side bulk operation by
  // design (docs/COMPLETION-PLAN.md §S2). Slot intentionally left unused.
  /** Set a dynamic u32 field: arg0=nameHash, arg1=value */
  SET_DYNAMIC: 16,
  /** Set a dynamic str field: arg0=nameHash, arg1=byte length, payload=bytes (≤112) */
  SET_DYNAMIC_STR: 17,
  /** Set a dynamic slab field: arg0=nameHash, arg1=total bytes, arg2=slot count */
  SET_DYNAMIC_SLAB: 18,
  /** Open an undo checkpoint: subsequent mutations record no undo entries */
  CHECKPOINT_BEGIN: 19,
  /** Close the open undo checkpoint (captures the group's post-state) */
  CHECKPOINT_END: 20,
  /**
   * Generic numeric field write: arg0=field byte offset, arg1=value bits
   * (little-endian low word), arg2=high word (f64 only). Width comes from the
   * field def (f32/i32/bool/u32 = 4, f64 = 8).
   */
  SET_NUMERIC: 21,
  /**
   * Dynamic f64 write: arg0=FNV-1a(name), arg1=low bits, arg2=high bits.
   * (Other numeric dynamic types reuse SET_DYNAMIC with a bit-cast word.)
   */
  SET_DYNAMIC_F64: 25,
};

/** Largest DEFINE_FIELD name payload that fits in one command slot. */
export const DYN_MAX_NAME_BYTES = CMD_SLOT_SIZE - CMD_SLOT.PAYLOAD - 16; // 96

// ============================================================================
// UNDO RECORD LAYOUT
// ============================================================================

/**
 * Undo record layout — 128 bytes, fixed. Words [0..64) have a defined role for
 * EVERY record type and are zero-filled on push; [64..128) is reserved.
 *
 *   [0]   u32 OPCODE    — originating command opcode
 *   [4]   u32 FIELD     — byte offset of the mutated field
 *   [8]   u32 TYPE      — UNDO_TYPE_*
 *   [12]  u32 KIND      — meaning depends on TYPE (UNDO_LIST_* for lists)
 *  [16]   u32 PRE_OFF   — spill offset of the pre-state payload (0 = none)
 *  [20]   u32 PRE_LEN   — byte length of the pre-state payload
 *  [24]   u32 POST_OFF  — spill offset of the post-state payload (0 = none)
 *  [28]   u32 POST_LEN  — byte length of the post-state payload
 *  [32..64) u32 AUX0..AUX7 — fixed-size scalars, meaning per TYPE/KIND
 *
 * Rule: fixed-size scalars live in AUX words; anything variable-length is
 * copied to the spill arena and referenced by PRE_OFF/PRE_LEN (or POST_*).
 * Nothing is ever truncated.
 */
export const UNDO_REC = {
  OPCODE: 0,
  FIELD: 4,
  TYPE: 8,
  KIND: 12,
  PRE_OFF: 16,
  PRE_LEN: 20,
  POST_OFF: 24,
  POST_LEN: 28,
  AUX0: 32,
  AUX1: 36,
  AUX2: 40,
  AUX3: 44,
  AUX4: 48,
  AUX5: 52,
  AUX6: 56,
  AUX7: 60,
};

/** Words [0..64) are the defined header of a record; zero-filled on push. */
export const UNDO_REC_HEADER_BYTES = 64;

export const UNDO_TYPE = {
  U32: 0,
  BYTES: 1,
  SLAB: 2,
  RESET: 3,
  LIST: 4,
  /** CHECKPOINT_BEGIN: PRE captures pre-state, POST the group's post-state */
  CHECKPOINT: 5,
};

/** UNDO_TYPE_LIST kinds */
export const UNDO_LIST = {
  /** push, no reallocation */
  PUSH: 0,
  /** push that grew capacity (pre payload = old contents) */
  PUSH_GROW: 1,
  /** setAt */
  SET_AT: 2,
  /** clear (pre payload = old contents) */
  CLEAR: 3,
  /** pop */
  POP: 4,
};

/**
 * Per-kind AUX usage for UNDO_TYPE_LIST (documented contract):
 *
 *   PUSH       aux0=oldCount                    aux4=value
 *   PUSH_GROW  aux0=oldCount aux1=oldCapacity   aux4=value aux5=newCapacity
 *              pre spill = oldCount*elemSize contents
 *   SET_AT     aux0=oldCount aux2=index         aux3=oldValue aux4=newValue
 *   CLEAR      aux0=oldCount aux1=oldCapacity
 *              pre spill = oldCount*elemSize contents
 *   POP        aux0=oldCount
 *
 * `elemSize` is derived from FIELDS via the record's FIELD word.
 */

// ============================================================================
// PERMISSION FLAGS
// ============================================================================

/** Derived permission bitmask values */
export const PERM = {
  ADULT: 1 << 0, // age >= 18
  NAMED: 1 << 1, // user_name has a non-zero byte
  ELDER: 1 << 2, // age >= 65
};

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Get command slot byte offset for a given logical index (bitmask wraparound).
 * @param {number} index - Logical slot index
 * @returns {number} Byte offset into SAB
 */
export function cmdSlotOffset(index) {
  return CMD_RING_OFFSET + (index & (CMD_RING_LEN - 1)) * CMD_SLOT_SIZE;
}

/**
 * Get change-log slot byte offset for a given logical index (bitmask wraparound).
 * @param {number} index - Logical slot index
 * @returns {number} Byte offset into SAB
 */
export function logSlotOffset(index) {
  return LOG_RING_OFFSET + (index & (LOG_RING_LEN - 1)) * LOG_SLOT_SIZE;
}

/**
 * Get undo record byte offset for a given logical index.
 * Power-of-two length → bitmask, matching the CMD and LOG rings.
 * @param {number} index - Monotonic record index
 * @returns {number} Byte offset into SAB
 */
export function undoSlotOffset(index) {
  return UNDO_LOG_OFFSET + (index & (UNDO_RING_LEN - 1)) * UNDO_RECORD_SIZE;
}

/**
 * Smallest slab/spill block size that holds `length` bytes, or 0 if too large.
 * Freeing MUST pass the original requested length through this same function
 * so alloc and free always agree on the size class.
 * @param {number} length
 * @returns {number} block size, or 0 when `length` exceeds the largest class
 */
export function slabBlockSize(length) {
  for (let c = 0; c < SLAB_NUM_CLASSES; c++) {
    if (SLAB_SIZE_CLASSES[c] >= length) return SLAB_SIZE_CLASSES[c];
  }
  return 0;
}

// ============================================================================
// LAYOUT INVARIANTS
// ============================================================================

// Checked at module load: a bad edit here must break loudly at import time,
// not silently corrupt memory at runtime.
function assertLayout() {
  const fail = (/** @type {string} */ msg) => {
    throw new Error(`schema.js layout invariant violated: ${msg}`);
  };

  if (HEADER_SIZE % 4 !== 0) fail("HEADER_SIZE must be 4-byte aligned");
  if (CMD_RING_OFFSET !== HEADER_OFFSET + HEADER_SIZE) fail("CMD ring must follow header");
  if ((CMD_RING_LEN & (CMD_RING_LEN - 1)) !== 0) fail("CMD_RING_LEN must be a power of two");
  if ((LOG_RING_LEN & (LOG_RING_LEN - 1)) !== 0) fail("LOG_RING_LEN must be a power of two");
  if ((UNDO_RING_LEN & (UNDO_RING_LEN - 1)) !== 0) fail("UNDO_RING_LEN must be a power of two");
  if (CMD_RING_OFFSET + CMD_RING_SIZE > LOG_RING_OFFSET) fail("CMD ring overlaps LOG ring");
  if (LOG_RING_OFFSET + LOG_RING_SIZE > STATE_OFFSET) fail("LOG ring overlaps STATE");
  if (STATE_OFFSET + STATE_REGION_BYTES > DYN_REGISTRY_OFFSET) fail("STATE overlaps DYN registry");
  if (DYN_REGISTRY_OFFSET + DYN_REGISTRY_SIZE > DYN_DATA_OFFSET) fail("DYN registry overlaps DYN data");
  if (DYN_DATA_OFFSET + DYN_DATA_SIZE > UNDO_LOG_OFFSET) fail("DYN data overlaps UNDO log");
  if (UNDO_LOG_OFFSET + UNDO_LOG_SIZE > SLAB_OFFSET) fail("UNDO log overlaps SLAB");
  if (SLAB_HEAP_END > SPILL_OFFSET) fail("SLAB heap overlaps SPILL arena");
  if (SPILL_HEAP_END > SAB_SIZE) fail("SPILL arena exceeds SAB_SIZE");
  if (UNDO_MAX_DEPTH > UNDO_RING_LEN) fail("UNDO_MAX_DEPTH must not exceed UNDO_RING_LEN");
  if (CMD_BATCH_MAX_SLOTS * 2 > CMD_RING_LEN) fail("a batch must never be able to fill the ring");
  if (CMD_BATCH_MAX_PAYLOAD > SLAB_SIZE_CLASSES[SLAB_NUM_CLASSES - 1]) {
    fail("CMD_BATCH_MAX_PAYLOAD exceeds the largest slab size class");
  }

  for (const [name, offset] of Object.entries(HDR)) {
    if (offset % 4 !== 0) fail(`${name} must be 4-byte aligned`);
    if (offset >= HEADER_SIZE) fail(`${name} is outside the header region`);
  }

  const seen = new Map();
  for (const [name, val] of Object.entries(CMD)) {
    if (seen.has(val)) {
      fail(`opcode ${val} is shared by ${seen.get(val)} and ${name}`);
    }
    seen.set(val, name);
  }
}
assertLayout();
