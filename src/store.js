/**
 * StateKernel Client SDK
 * Provides the StateKernel class and createReactiveState proxy.
 *
 * @see src/schema.js for the memory layout this class reads and writes.
 */

/**
 * Deprecated alias kept for early adopters; prefer `StateKernel`.
 * @deprecated Use {@link StateKernel}.
 * @typedef {StateKernel} StateKernelLegacy
 */
export { StateKernel as WasmStore };

import {
  SAB_SIZE,
  SNAPSHOT_MAGIC,
  SNAPSHOT_HEADER_SIZE,
  SNAPSHOT_HEADER_WORDS,
  SCHEMA_VERSION,
  HDR,
  CMD,
  ERR,
  ERR_NAME,
  FIELDS,
  DYN_TYPE,
  CMD_RING_LEN,
  LOG_RING_LEN,
  CMD_BATCH_MAX_SLOTS,
  UNDO_MAX_DEPTH,
  CMD_FIRST_PAYLOAD,
  CMD_CONT_PAYLOAD,
  CMD_SLOT,
  batchSlotsFor,
  STATE_OFFSET,
  SLAB_HEAP_END,
  SPILL_OFFSET,
  SPILL_HEAP_OFFSET,
  SLAB_HDR_BUMP,
  SLAB_NUM_CLASSES,
  DYN_REGISTRY_OFFSET,
  DYN_ENTRY_SIZE,
  DYN_MAX_NAME_BYTES,
  dynTypeOf,
  dynSizeOf,
  fnv1a,
  fnv1aReversed,
  cmdSlotOffset,
  logSlotOffset,
} from "./schema.js";

/** Backpressure error when the command ring is full. */
export class StateKernelBackpressure extends Error {
  constructor(message = "Command ring full - backpressure") {
    super(message);
    this.name = "StateKernelBackpressure";
  }
}

/** A failure reported by the kernel via HDR.ERROR_CODE / HDR.DYN_STATUS. */
export class WasmKernelError extends Error {
  /**
   * @param {number} code - an ERR value
   * @param {number} detail - kernel-supplied context (offset/size/index)
   */
  constructor(code, detail = 0) {
    super(`${ERR_NAME[code] ?? "UNKNOWN"} (${code})${detail ? ` detail=${detail}` : ""}`);
    this.name = "WasmKernelError";
    this.code = code;
    this.detail = detail;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * @typedef {Object} WorkerLike
 * @property {(data: any) => void} postMessage
 * @property {() => void} terminate
 * @property {((e: any) => void) | null} [onerror]
 */

/**
 * @typedef {Object} DynFieldInfo
 * @property {string} name
 * @property {'u32' | 'str' | 'slab'} type
 * @property {number} size
 * @property {number} offset
 */

export class StateKernel {
  /** @type {SharedArrayBuffer} */
  #sab;

  /** @type {Int32Array} */
  #i32;

  /** @type {Uint32Array} */
  #u32;

  /** @type {Uint8Array} */
  #u8;

  /** @type {Float32Array} */
  #f32;

  /** @type {Float64Array} */
  #f64;

  /** @type {WorkerLike} */
  #worker;

  /** @type {Map<number, Set<() => void>>} offset -> callbacks */
  #subscribers = new Map();

  /** Depth of active batch() calls; >0 means emits defer their CMD_HEAD publish. @type {number} */
  #batchDepth = 0;

  /** Single-slot commands written but not yet published by #flushBatch. @type {number} */
  #batchPending = 0;

  /** @type {Set<(err: Error) => void>} */
  #errorListeners = new Set();

  /** @type {number} */
  #lastVersion = 0;

  /** @type {number} last ERROR_CODE delivered to listeners */
  #lastErrorCode = 0;
  #lastErrorDetail = 0;

  /** @type {boolean} */
  #disposed = false;

  /** @type {boolean} */
  #hasWaitAsync;

  /** @type {number} */
  #commandsSent = 0;

  /** @type {number} */
  #eventsDelivered = 0;

  /**
   * Memoized `read()` results for allocation-backed types (list), keyed by
   * field offset. useSyncExternalStore requires getSnapshot() to be referentially
   * stable while nothing changed; a fresh array per call breaks that contract.
   * @type {Map<number, readonly any[]>}
   */
  #readCache = new Map();

  /** @type {string[]} */
  #dynNames = [];

  /**
   * @param {{
   *   workerFactory?: () => WorkerLike,
   *   undo?: boolean,
   *   coalesceUndo?: boolean,
   * }} [options]
   */
  constructor(options = {}) {
    this.#sab = new SharedArrayBuffer(SAB_SIZE);
  this.#i32 = new Int32Array(this.#sab);
  this.#u32 = new Uint32Array(this.#sab);
  this.#u8 = new Uint8Array(this.#sab);
  this.#f32 = new Float32Array(this.#sab);
  this.#f64 = new Float64Array(this.#sab);

    // Runtime flags are written BEFORE the worker spawns, and never again: the
    // kernel reads them per-command but only this thread ever writes them.
    this.#i32[HDR.UNDO_ENABLED >> 2] = options.undo !== false ? 1 : 0;
    this.#i32[HDR.UNDO_COALESCE >> 2] = options.coalesceUndo === true ? 1 : 0;

    this.#hasWaitAsync = typeof Atomics.waitAsync === "function";

    if (options.workerFactory) {
      this.#worker = options.workerFactory();
    } else {
      this.#worker = new Worker(new URL("./kernel.worker.js", import.meta.url), {
        type: "module",
      });
    }

    if (this.#worker.onerror !== undefined) {
      this.#worker.onerror = (e) => {
        this.#notifyError(new Error(`Kernel error: ${e && e.message}`));
      };
    }

    this.#worker.postMessage({ type: "init", sab: this.#sab });
    this.#pumpLoop();
  }

  /**
   * Wait for the kernel to be ready.
   * @returns {Promise<void>}
   */
  async ready() {
    if (this.#disposed) throw new Error("Store disposed");

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (Atomics.load(this.#i32, HDR.READY >> 2) === 1) return;
      await this.#waitForVersion(this.#lastVersion, 50);
    }
    throw new Error("Kernel failed to become ready");
  }

  /**
   * Block until VERSION differs from `prev`, or `timeoutMs` elapses.
   * Uses Atomics.waitAsync where available; falls back to polling.
   * @param {number} prev
   * @param {number} timeoutMs
   * @returns {Promise<void>}
   */
  async #waitForVersion(prev, timeoutMs) {
    if (this.#hasWaitAsync) {
      const async = Atomics.waitAsync(this.#i32, HDR.VERSION >> 2, prev);
      if (async.async) {
        // The timeout handle must be cleared when the wake wins the race:
        // an uncleared timer keeps its closure alive in the browser's timer
        // queue for the full timeout window on EVERY pump iteration, which
        // is both a heap cost (B3) and a timer-queue cost during bursts.
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        const timeout = new Promise(
          (/** @type {(v: unknown) => void} */ r) => {
            timer = setTimeout(r, timeoutMs);
          },
        );
        try {
          await Promise.race([async.value, timeout]);
        } finally {
          clearTimeout(timer);
        }
        return;
      }
      return;
    }
    await new Promise((/** @type {(v: unknown) => void} */ r) => setTimeout(r, 10));
  }

  // ==========================================================================
  // READS
  // ==========================================================================

  /**
   * Read a field value from state.
   *
   * Allocation-backed types (list) return a memoized frozen array: the same
   * reference is returned until a change-log drain invalidates that offset.
   * @param {string} field - field name
   * @returns {number | string | boolean | readonly number[]}
   */
  read(field) {
    if (this.#disposed) throw new Error("Store disposed");

    const f = FIELDS[field];
    if (!f) throw new TypeError(`Unknown field: ${field}`);

    if (f.type === "str") {
      let end = f.offset;
      while (end < f.offset + f.size && this.#u8[end] !== 0) end++;
      // slice() yields a plain (non-shared) ArrayBuffer, which browser
      // TextDecoder requires.
      return decoder.decode(this.#u8.slice(f.offset, end));
    }

    if (f.type === "slab") {
      const off = this.#u32[f.offset >> 2];
      const len = this.#u32[(f.offset + 4) >> 2];
      if (off === 0 || len === 0) return "";
      return decoder.decode(this.#u8.slice(off, off + len));
    }

    if (f.type === "list") {
      const cached = this.#readCache.get(f.offset);
      const off = this.#u32[f.offset >> 2];
      const count = this.#u32[(f.offset + 4) >> 2];
      if (off === 0 || count === 0) return EMPTY_LIST;
      if (cached && cached.length === count && listMatches(cached, this.#u32, off, count)) {
        return cached;
      }
      const elemSize = f.elementSize || 4;
      const arr = new Array(count);
      for (let i = 0; i < count; i++) arr[i] = this.#u32[(off + i * elemSize) >> 2];
      const frozen = Object.freeze(arr);
      this.#readCache.set(f.offset, frozen);
      return frozen;
    }

    if (f.type === "f32") return this.#f32[f.offset >> 2];
    if (f.type === "f64") return this.#f64[f.offset >> 3];
    if (f.type === "i32") return this.#i32[f.offset >> 2];
    if (f.type === "bool") return this.#u32[f.offset >> 2] !== 0;

    return this.#u32[f.offset >> 2];
  }

  /**
   * Subscribe to changes on a field.
   * @param {string} field
   * @param {() => void} cb
   * @returns {() => void} unsubscribe
   */
  subscribe(field, cb) {
    if (this.#disposed) throw new Error("Store disposed");
    const f = FIELDS[field];
    if (!f) throw new TypeError(`Unknown field: ${field}`);
    return this.#addSubscriber(f.offset, cb);
  }

  /**
   * @param {number} offset
   * @param {() => void} cb
   * @returns {() => void}
   */
  #addSubscriber(offset, cb) {
    let set = this.#subscribers.get(offset);
    if (!set) {
      set = new Set();
      this.#subscribers.set(offset, set);
    }
    set.add(cb);

    return () => {
      const s = this.#subscribers.get(offset);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) this.#subscribers.delete(offset);
    };
  }

  // ==========================================================================
  // WRITES
  // ==========================================================================

  /**
   * @param {string} name
   */
  setUserName(name) {
    const bytes = encoder.encode(name);
    if (bytes.length > FIELDS.user_name.size) {
      throw new RangeError(`user_name exceeds ${FIELDS.user_name.size} bytes`);
    }
    this._emit(CMD.SET_USER_NAME, (slotOffset) => {
      this.#u32[(slotOffset + 4) >> 2] = bytes.length;
      this.#u8.set(bytes, slotOffset + CMD_SLOT.PAYLOAD);
    });
  }

  /**
   * @param {number} age
   */
  setUserAge(age) {
    this._emit(CMD.SET_USER_AGE, (slotOffset) => {
      this.#u32[(slotOffset + 4) >> 2] = age >>> 0;
    });
  }

  incrementCounter() {
    this._emit(CMD.INCREMENT_COUNTER);
  }

  reset() {
    this._emit(CMD.RESET);
  }

  /**
   * Generic numeric field write (f32 / f64 / i32 / bool fixed fields).
   * f64 travels as two 32-bit words; everything else bit-casts into one word.
   * @param {string} fieldName
   * @param {number | boolean} value
   */
  #setNumeric(fieldName, value) {
    const f = FIELDS[fieldName];
    if (!f) throw new TypeError(`Unknown field: ${fieldName}`);
    const dv = new DataView(new ArrayBuffer(8));
    let lo;
    let hi = 0;
    if (f.type === "f64") {
      dv.setFloat64(0, /** @type {number} */ (value), true);
      lo = dv.getUint32(0, true);
      hi = dv.getUint32(4, true);
    } else if (f.type === "f32") {
      dv.setFloat32(0, /** @type {number} */ (value), true);
      lo = dv.getUint32(0, true);
    } else if (f.type === "i32") {
      const n = /** @type {number} */ (value);
      if (!Number.isInteger(n)) throw new TypeError(`${fieldName} expects an integer`);
      lo = n | 0;
    } else if (f.type === "bool") {
      lo = value ? 1 : 0;
    } else {
      lo = /** @type {number} */ (value) >>> 0;
    }
    this._emit(CMD.SET_NUMERIC, (slotOffset) => {
      this.#u32[(slotOffset + 4) >> 2] = f.offset;
      this.#u32[(slotOffset + 8) >> 2] = lo >>> 0;
      this.#u32[(slotOffset + 12) >> 2] = hi >>> 0;
    });
  }

  /** 64-bit float (prices, coordinates, percentages at full precision).
   * @param {number} value
   */
  setPrice(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError("setPrice expects a finite number");
    }
    this.#setNumeric("price", value);
  }

  /** 32-bit float (compact floats; ~7 significant digits).
   * @param {number} value
   */
  setBalance(value) {
    if (typeof value !== "number") throw new TypeError("setBalance expects a number");
    this.#setNumeric("balance", value);
  }

  /** Signed 32-bit integer (negative values allowed).
   * @param {number} value
   */
  setDelta(value) {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new TypeError("setDelta expects an integer");
    }
    if (value < -2147483648 || value > 2147483647) {
      throw new RangeError("setDelta out of i32 range");
    }
    this.#setNumeric("delta", value);
  }

  /** Boolean flag stored as u32 0/1.
   * @param {boolean} value
   */
  setActive(value) {
    if (typeof value !== "boolean") throw new TypeError("setActive expects a boolean");
    this.#setNumeric("active", value);
  }

  /**
   * Date stored as f64 epoch milliseconds; 0 means "unset".
   * @param {Date | number} value - Date object, epoch ms number, or 0 to clear
   */
  setDate(value) {
    const ms = value instanceof Date ? value.getTime() : value;
    if (typeof ms !== "number" || !Number.isFinite(ms)) {
      throw new TypeError("setDate expects a Date or an epoch-ms number");
    }
    this.#setNumeric("last_seen", ms);
  }

  /** @returns {Date | null} the stored date, or null when unset (0). */
  getDate() {
    const ms = /** @type {number} */ (this.read("last_seen"));
    return ms === 0 ? null : new Date(ms);
  }

  /**
   * Encode a string array into the `tags` slab field:
   * u32 count + [u32 byteLen + UTF-8 bytes]*.
   * @param {string[]} values
   */
  setTags(values) {
    if (!Array.isArray(values)) throw new TypeError("setTags expects an array of strings");
    const parts = [new Uint8Array(4)];
    new DataView(parts[0].buffer).setUint32(0, values.length, true);
    let total = 4;
    for (const v of values) {
      if (typeof v !== "string") throw new TypeError("setTags expects an array of strings");
      const bytes = encoder.encode(v);
      const lenWord = new Uint8Array(4);
      new DataView(lenWord.buffer).setUint32(0, bytes.length, true);
      parts.push(lenWord, bytes);
      total += 4 + bytes.length;
    }
    const payload = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      payload.set(p, at);
      at += p.length;
    }
    this.#emitSlabBatch(CMD.SLAB_MULTI_WRITE, FIELDS.tags.offset, payload);
  }

  /** @returns {string[]} the decoded `tags` string list. */
  getTags() {
    const f = FIELDS.tags;
    const off = this.#u32[f.offset >> 2];
    const len = this.#u32[(f.offset + 4) >> 2];
    if (off === 0 || len < 4) return [];
    const view = new DataView(
      this.#u8.buffer,
      this.#u8.byteOffset + off,
      Math.min(len, this.#u8.byteLength - off),
    );
    const count = view.getUint32(0, true);
    const out = [];
    let at = 4;
    for (let i = 0; i < count && at + 4 <= len; i++) {
      const byteLen = view.getUint32(at, true);
      at += 4;
      if (at + byteLen > len) break;
      out.push(decoder.decode(new Uint8Array(this.#u8.buffer, this.#u8.byteOffset + off + at, byteLen)));
      at += byteLen;
    }
    return out;
  }

  /**
   * Store ANY JSON-serializable value (null, undefined, dates, nested objects,
   * arrays of strings, ...) in a slab field as UTF-8 JSON text.
   * @param {string} fieldName - a slab-typed field, e.g. "user_bio"
   * @param {unknown} value
   */
  setJson(fieldName, value) {
    if (value === undefined) {
      this.setSlabField(fieldName, "");
      return;
    }
    this.setSlabField(fieldName, JSON.stringify(value));
  }

  /**
   * Read back a value stored with setJson. Returns undefined for empty slabs.
   * @template {any} T
   * @param {string} fieldName
   * @returns {T | undefined}
   */
  getJson(fieldName) {
    const text = /** @type {string} */ (this.read(fieldName));
    if (text === "") return undefined;
    return /** @type {T} */ (JSON.parse(text));
  }

  /**
   * Open an undo checkpoint (F3). Mutations until endCheckpoint() record no
   * undo entries; the first undo() afterwards unwinds the whole group as one
   * step. Nesting is rejected by the kernel (ERR.BAD_ARG).
   */
  beginCheckpoint() {
    this._emit(CMD.CHECKPOINT_BEGIN);
  }

  /** Close the open checkpoint, capturing the group's post-state for redo. */
  endCheckpoint() {
    this._emit(CMD.CHECKPOINT_END);
  }

  /**
   * Set a slab-typed (variable-length string) field, picking the single-slot or
   * multi-slot path by payload size.
   * @param {string} fieldName
   * @param {string} value
   */
  setSlabField(fieldName, value) {
    const f = FIELDS[fieldName];
    if (!f) throw new TypeError(`Unknown field: ${fieldName}`);
    if (f.type !== "slab") throw new TypeError(`Field ${fieldName} is not a slab type`);

    const bytes = encoder.encode(value);
    if (bytes.length === 0) {
      // Explicitly frees the block; byteLen 0 is the "clear" signal.
      this._emit(CMD.SLAB_REALLOC_WRITE, (slotOffset) => {
        this.#u32[(slotOffset + 4) >> 2] = f.offset;
        this.#u32[(slotOffset + 8) >> 2] = 0;
      });
      return;
    }

    if (bytes.length <= CMD_FIRST_PAYLOAD) {
      this._emit(CMD.SLAB_REALLOC_WRITE, (slotOffset) => {
        this.#u32[(slotOffset + 4) >> 2] = f.offset;
        this.#u32[(slotOffset + 8) >> 2] = bytes.length;
        this.#u8.set(bytes, slotOffset + CMD_SLOT.PAYLOAD);
      });
      return;
    }

    this.#emitSlabBatch(CMD.SLAB_MULTI_WRITE, f.offset, bytes);
  }

  /**
   * @param {string} bio
   */
  setUserBio(bio) {
    this.setSlabField("user_bio", bio);
  }

  /**
   * Emit a slab write whose payload exceeds one command slot, as ONE atomic
   * batch (see #emitBatch).
   * @param {number} opcode
   * @param {number} arg0 - field offset
   * @param {Uint8Array} bytes
   */
  #emitSlabBatch(opcode, arg0, bytes) {
    const slotCount = batchSlotsFor(bytes.length);
    if (slotCount > CMD_BATCH_MAX_SLOTS) {
      throw new RangeError(
        `Payload of ${bytes.length} bytes needs ${slotCount} slots; the maximum batch is ` +
          `${CMD_BATCH_MAX_SLOTS} slots (${CMD_FIRST_PAYLOAD + (CMD_BATCH_MAX_SLOTS - 1) * CMD_CONT_PAYLOAD} bytes).`,
      );
    }

    this.#emitBatch(slotCount, (baseIndex) => {
      // Header slot.
      const head = cmdSlotOffset(baseIndex);
      this.#u32[head >> 2] = opcode;
      this.#u32[(head + 4) >> 2] = arg0;
      this.#u32[(head + 8) >> 2] = bytes.length;
      this.#u32[(head + 12) >> 2] = slotCount;
      const firstLen = Math.min(bytes.length, CMD_FIRST_PAYLOAD);
      this.#u8.set(bytes.subarray(0, firstLen), head + CMD_SLOT.PAYLOAD);

      // Continuation slots: opcode word, then payload.
      let at = firstLen;
      for (let s = 1; s < slotCount; s++) {
        const slot = cmdSlotOffset(baseIndex + s);
        this.#u32[slot >> 2] = CMD.CONTINUATION;
        const chunkLen = Math.min(CMD_CONT_PAYLOAD, bytes.length - at);
        this.#u8.set(bytes.subarray(at, at + chunkLen), slot + 4);
        at += chunkLen;
      }
    });
  }

  // ---- lists --------------------------------------------------------------

  /**
   * @param {string} fieldName
   * @param {number} value
   */
  listPush(fieldName, value) {
    const f = this.#listField(fieldName);
    this.#emitListValue(CMD.LIST_PUSH, f.offset, value);
  }

  /**
   * @param {number} opcode
   * @param {number} fieldOffset
   * @param {number} value
   */
  #emitListValue(opcode, fieldOffset, value) {
    requireFiniteNumber(value, "list value");
    this._emit(opcode, (s) => {
      this.#u32[(s + 4) >> 2] = fieldOffset;
      this.#u32[(s + 8) >> 2] = toUint32(value);
    });
  }

  /**
   * @param {string} fieldName
   */
  listPop(fieldName) {
    const f = this.#listField(fieldName);
    this._emit(CMD.LIST_POP, (s) => {
      this.#u32[(s + 4) >> 2] = f.offset;
    });
  }

  /**
   * @param {string} fieldName
   * @param {number} index
   * @param {number} value
   */
  listSetAt(fieldName, index, value) {
    const f = this.#listField(fieldName);
    if (!Number.isInteger(index) || index < 0) {
      throw new RangeError("list index must be a non-negative integer");
    }
    requireFiniteNumber(value, "list value");
    this._emit(CMD.LIST_SET_AT, (s) => {
      this.#u32[(s + 4) >> 2] = f.offset;
      this.#u32[(s + 8) >> 2] = index >>> 0;
      this.#u32[(s + 12) >> 2] = toUint32(value);
    });
  }

  /**
   * @param {string} fieldName
   */
  listClear(fieldName) {
    const f = this.#listField(fieldName);
    this._emit(CMD.LIST_CLEAR, (s) => {
      this.#u32[(s + 4) >> 2] = f.offset;
    });
  }

  /**
   * @param {string} fieldName
   * @returns {import("./schema.js").FieldDef}
   */
  #listField(fieldName) {
    const f = FIELDS[fieldName];
    if (!f || f.type !== "list") throw new TypeError(`${fieldName} is not a list field`);
    return f;
  }

  // ---- dynamic fields -----------------------------------------------------

  /**
   * Define a field at runtime.
   * @param {string} name
   * @param {'u32' | 'str' | 'slab' | 'f32' | 'f64' | 'i32' | 'bool'} type
   * @param {number} [size] - defaults to 4 (u32) / 64 (str) / 8 (slab);
   *   ignored for the fixed-width numeric types
   * @returns {Promise<string>} resolves with the field name once the kernel has
   *   registered it. Rejects on registry-full, dyn-data OOM, or a name collision.
   */
  async defineField(name, type, size) {
    if (this.#disposed) throw new Error("Store disposed");
    if (typeof name !== "string" || name.length === 0) {
      throw new TypeError("defineField requires a non-empty name");
    }

    const typeCode =
      type === "str"
        ? DYN_TYPE.STR
        : type === "slab"
          ? DYN_TYPE.SLAB
          : type === "f32"
            ? DYN_TYPE.F32
            : type === "f64"
              ? DYN_TYPE.F64
              : type === "i32"
                ? DYN_TYPE.I32
                : type === "bool"
                  ? DYN_TYPE.BOOL
                  : DYN_TYPE.U32;
    const byteSize =
      size ||
      (type === "str" ? 64 : type === "slab" ? 8 : type === "f64" ? 8 : 4);

    const nameBytes = encoder.encode(name);
    if (nameBytes.length > DYN_MAX_NAME_BYTES) {
      throw new RangeError(
        `Dynamic field name is ${nameBytes.length} bytes; the limit is ${DYN_MAX_NAME_BYTES}.`,
      );
    }

    const prevVersion = Atomics.load(this.#i32, HDR.VERSION >> 2);

    this._emit(CMD.DEFINE_FIELD, (s) => {
      this.#u32[(s + 4) >> 2] = typeCode;
      this.#u32[(s + 8) >> 2] = byteSize;
      this.#u32[(s + 12) >> 2] = fnv1a(name);
      this.#u32[(s + 16) >> 2] = fnv1aReversed(name);
      this.#u32[(s + 20) >> 2] = nameBytes.length;
      this.#u8.set(nameBytes, s + 24);
    });

    await this.#waitUntil(
      () => Atomics.load(this.#i32, HDR.VERSION >> 2) > prevVersion,
      2000,
      "defineField timed out waiting for the kernel",
    );

    // An existing field with this exact name is idempotent, not an error.
    const status = Atomics.load(this.#i32, HDR.DYN_STATUS >> 2);
    if (status !== 0 && status !== ERR.DEFINE_EXISTS) {
      throw new WasmKernelError(status, Atomics.load(this.#i32, HDR.ERROR_DETAIL >> 2));
    }
    if (!this.#dynNames.includes(name)) this.#dynNames.push(name);
    return name;
  }

  /**
   * @param {() => boolean} predicate
   * @param {number} timeoutMs
   * @param {string} message
   * @returns {Promise<void>}
   */
  async #waitUntil(predicate, timeoutMs, message) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((/** @type {(v: unknown) => void} */ r) => setTimeout(r, 5));
    }
    throw new Error(message);
  }

  /**
   * Read a dynamic field by name.
   * @param {string} name
   * @returns {number | string | boolean}
   */
  readDynamic(name) {
    const entry = this.#requireDynEntry(name);
    const type = dynTypeOf(entry.packed);
    const size = dynSizeOf(entry.packed);

    if (type === DYN_TYPE.U32) return this.#u32[entry.offset >> 2];
    if (type === DYN_TYPE.F32) return this.#f32[entry.offset >> 2];
    if (type === DYN_TYPE.F64) return this.#f64[entry.offset >> 3];
    if (type === DYN_TYPE.I32) return this.#i32[entry.offset >> 2];
    if (type === DYN_TYPE.BOOL) return this.#u32[entry.offset >> 2] !== 0;

    if (type === DYN_TYPE.STR) {
      let end = entry.offset;
      while (end < entry.offset + size && this.#u8[end] !== 0) end++;
      return decoder.decode(this.#u8.slice(entry.offset, end));
    }

    const off = this.#u32[entry.offset >> 2];
    const len = this.#u32[(entry.offset + 4) >> 2];
    if (off === 0 || len === 0) return "";
    return decoder.decode(this.#u8.slice(off, off + len));
  }

  /**
   * Set a dynamic field, dispatching on its declared type.
   * @param {string} name
   * @param {number | string | boolean} value
   */
  setDynamic(name, value) {
    const entry = this.#requireDynEntry(name);
    const type = dynTypeOf(entry.packed);

    if (type === DYN_TYPE.U32) {
      if (typeof value !== "number") throw new TypeError(`${name} expects a number`);
      this.#setDynU32(name, entry, value);
      return;
    }
    if (type === DYN_TYPE.F32) {
      if (typeof value !== "number") throw new TypeError(`${name} expects a number`);
      this.#setDynNumeric(name, entry, value, DYN_TYPE.F32);
      return;
    }
    if (type === DYN_TYPE.F64) {
      if (typeof value !== "number") throw new TypeError(`${name} expects a number`);
      this.#setDynNumeric(name, entry, value, DYN_TYPE.F64);
      return;
    }
    if (type === DYN_TYPE.I32) {
      if (typeof value !== "number") throw new TypeError(`${name} expects a number`);
      this.#setDynNumeric(name, entry, value, DYN_TYPE.I32);
      return;
    }
    if (type === DYN_TYPE.BOOL) {
      if (typeof value !== "boolean") throw new TypeError(`${name} expects a boolean`);
      this.#setDynNumeric(name, entry, value ? 1 : 0, DYN_TYPE.U32);
      return;
    }
    if (type === DYN_TYPE.STR) {
      if (typeof value !== "string") throw new TypeError(`${name} expects a string`);
      this.#setDynStr(name, entry, value);
      return;
    }
    if (typeof value !== "string") throw new TypeError(`${name} expects a string`);
    this.#setDynSlab(name, entry, value);
  }

  /**
   * Numeric dynamic write: 4-byte types bit-cast into one word via SET_DYNAMIC;
   * f64 sends low/high words via SET_DYNAMIC_F64.
   * @param {string} name
   * @param {{ packed: number, offset: number }} entry
   * @param {number} value
   * @param {number} dynType
   */
  #setDynNumeric(name, entry, value, dynType) {
    void entry;
    requireFiniteNumber(value, `dynamic field ${name}`);
    if (dynType === DYN_TYPE.F64) {
      const dv = new DataView(new ArrayBuffer(8));
      dv.setFloat64(0, value, true);
      const lo = dv.getUint32(0, true);
      const hi = dv.getUint32(4, true);
      this._emit(CMD.SET_DYNAMIC_F64, (s) => {
        this.#u32[(s + 4) >> 2] = fnv1a(name);
        this.#u32[(s + 8) >> 2] = lo;
        this.#u32[(s + 12) >> 2] = hi;
      });
      return;
    }
    let word;
    if (dynType === DYN_TYPE.F32) {
      const dv = new DataView(new ArrayBuffer(4));
      dv.setFloat32(0, value, true);
      word = dv.getUint32(0, true);
    } else if (dynType === DYN_TYPE.I32) {
      word = value | 0;
    } else {
      word = value >>> 0;
    }
    this._emit(CMD.SET_DYNAMIC, (s) => {
      this.#u32[(s + 4) >> 2] = fnv1a(name);
      this.#u32[(s + 8) >> 2] = word >>> 0;
    });
  }

  /**
   * @param {string} name
   * @param {number} value
   */
  setDynamicU32(name, value) {
    const entry = this.#requireDynEntry(name);
    if (dynTypeOf(entry.packed) !== DYN_TYPE.U32) {
      throw new TypeError(`${name} is not a u32 dynamic field`);
    }
    this.#setDynU32(name, entry, value);
  }

  /**
   * @param {string} name
   * @param {{ packed: number, offset: number }} entry
   * @param {number} value
   */
  #setDynU32(name, entry, value) {
    void entry;
    requireFiniteNumber(value, `dynamic field ${name}`);
    this._emit(CMD.SET_DYNAMIC, (s) => {
      this.#u32[(s + 4) >> 2] = fnv1a(name);
      this.#u32[(s + 8) >> 2] = toUint32(value);
    });
  }

  /**
   * @param {string} name
   * @param {string} value
   */
  setDynamicStr(name, value) {
    const entry = this.#requireDynEntry(name);
    if (dynTypeOf(entry.packed) !== DYN_TYPE.STR) {
      throw new TypeError(`${name} is not a str dynamic field`);
    }
    this.#setDynStr(name, entry, value);
  }

  /**
   * @param {string} name
   * @param {{ packed: number, offset: number }} entry
   * @param {string} value
   */
  #setDynStr(name, entry, value) {
    const bytes = encoder.encode(value);
    const size = dynSizeOf(entry.packed);
    if (bytes.length > size) {
      throw new RangeError(`Value of ${bytes.length} bytes exceeds ${name} (${size} bytes)`);
    }
    this._emit(CMD.SET_DYNAMIC_STR, (s) => {
      this.#u32[(s + 4) >> 2] = fnv1a(name);
      this.#u32[(s + 8) >> 2] = bytes.length;
      this.#u8.set(bytes, s + CMD_SLOT.PAYLOAD);
    });
  }

  /**
   * @param {string} name
   * @param {string} value
   */
  setDynamicSlab(name, value) {
    const entry = this.#requireDynEntry(name);
    if (dynTypeOf(entry.packed) !== DYN_TYPE.SLAB) {
      throw new TypeError(`${name} is not a slab dynamic field`);
    }
    this.#setDynSlab(name, entry, value);
  }

  /**
   * @param {string} name
   * @param {{ packed: number, offset: number }} entry
   * @param {string} value
   */
  #setDynSlab(name, entry, value) {
    void entry;
    const bytes = encoder.encode(value);
    if (bytes.length === 0) {
      this._emit(CMD.SET_DYNAMIC_SLAB, (s) => {
        this.#u32[(s + 4) >> 2] = fnv1a(name);
        this.#u32[(s + 8) >> 2] = 0;
        this.#u32[(s + 12) >> 2] = 1;
      });
      return;
    }
    if (bytes.length <= CMD_FIRST_PAYLOAD) {
      this._emit(CMD.SET_DYNAMIC_SLAB, (s) => {
        this.#u32[(s + 4) >> 2] = fnv1a(name);
        this.#u32[(s + 8) >> 2] = bytes.length;
        this.#u32[(s + 12) >> 2] = 1;
        this.#u8.set(bytes, s + CMD_SLOT.PAYLOAD);
      });
      return;
    }
    this.#emitSlabBatch(CMD.SET_DYNAMIC_SLAB, fnv1a(name), bytes);
  }

  /**
   * List the dynamic fields defined so far.
   * @returns {DynFieldInfo[]}
   */
  listDynamicFields() {
    const out = /** @type {DynFieldInfo[]} */ ([]);
    const count = Atomics.load(this.#i32, HDR.DYN_COUNT >> 2);
    for (let i = 0; i < count; i++) {
      const entryOff = DYN_REGISTRY_OFFSET + i * DYN_ENTRY_SIZE;
      const packed = this.#u32[(entryOff + 4) >> 2];
      const type = /** @type {DynFieldInfo["type"]} */ (
        dynTypeOf(packed) === DYN_TYPE.STR ? "str" : dynTypeOf(packed) === DYN_TYPE.SLAB ? "slab" : "u32"
      );
      out.push({
        name: this.#dynNameAt(i, this.#u32[entryOff >> 2]),
        type,
        size: dynSizeOf(packed),
        offset: this.#u32[(entryOff + 8) >> 2],
      });
    }
    return out;
  }

  /**
   * Recover a dynamic field's name. The registry stores two hashes and, to keep
   * DYN_ENTRY_SIZE at 16 bytes (every downstream region offset is a multiple of
   * it), not the bytes — so names come from the client-side list when available
   * and fall back to a hash label.
   * @param {number} index
   * @param {number} hash
   */
  #dynNameAt(index, hash) {
    const known = this.#dynNames.find((n) => fnv1a(n) === hash);
    return known !== undefined ? known : `dyn#${index.toString(16)}(0x${hash.toString(16)})`;
  }

  /**
   * Subscribe to a dynamic field.
   * @param {string} name
   * @param {() => void} cb
   * @returns {() => void} unsubscribe
   */
  subscribeDynamic(name, cb) {
    return this.#addSubscriber(this.#requireDynEntry(name).offset, cb);
  }

  /**
   * @param {string} name
   * @returns {{ packed: number, offset: number }}
   */
  #requireDynEntry(name) {
    const hash = fnv1a(name);
    const count = Atomics.load(this.#i32, HDR.DYN_COUNT >> 2);
    for (let i = 0; i < count; i++) {
      const entryOff = DYN_REGISTRY_OFFSET + i * DYN_ENTRY_SIZE;
      if (
        this.#u32[entryOff >> 2] === hash &&
        this.#u32[(entryOff + 12) >> 2] === fnv1aReversed(name)
      ) {
        return {
          packed: this.#u32[(entryOff + 4) >> 2],
          offset: this.#u32[(entryOff + 8) >> 2],
        };
      }
    }
    throw new TypeError(`Dynamic field not found: ${name}`);
  }

  // ==========================================================================
  // UNDO / REDO
  // ==========================================================================

  undo() {
    this._emit(CMD.UNDO);
  }

  redo() {
    this._emit(CMD.REDO);
  }

  canUndo() {
    if (this.#disposed) return false;
    return (
      Atomics.load(this.#i32, HDR.UNDO_CURSOR >> 2) >
      Atomics.load(this.#i32, HDR.UNDO_FLOOR >> 2)
    );
  }

  canRedo() {
    if (this.#disposed) return false;
    return (
      Atomics.load(this.#i32, HDR.UNDO_CURSOR >> 2) <
      Atomics.load(this.#i32, HDR.UNDO_HEAD >> 2)
    );
  }

  /** @returns {{ retained: number, max: number }} */
  getUndoDepth() {
    return {
      retained:
        Atomics.load(this.#i32, HDR.UNDO_HEAD >> 2) -
        Atomics.load(this.#i32, HDR.UNDO_FLOOR >> 2),
      max: UNDO_MAX_DEPTH,
    };
  }

  // ==========================================================================
  // COMMAND EMITTER
  // ==========================================================================

  /**
   * Emit a single-slot command. Hot path.
   * @param {number} opcode
   * @param {((slotOffset: number) => void)} [writer]
   */
  _emit(opcode, writer) {
    // Single-slot commands go through #emitBatch: it already has the
    // log-drain check, ring check, publish, and notify in one place. An
    // inlined duplicate of the happy path here showed no reliable win
    // (Windows scheduling noise exceeded any code-level difference), so
    // one code path wins on simplicity.
    this.#emitBatch(1, (baseIndex) => {
      const slotOffset = cmdSlotOffset(baseIndex);
      const word = slotOffset >> 2;
      this.#u32[word] = opcode;
      this.#u32[word + 1] = 0;
      this.#u32[word + 2] = 0;
      this.#u32[word + 3] = 0;
      if (writer) writer(slotOffset);
    });
  }

  /**
   * Sampled LOG-ring fullness check: the log ring is 1024 slots and each
   * mutation logs exactly one entry, so checking every 64th command catches
   * near-full with 16 slots of slack — while cutting 2 Atomics.load calls per
   * mutation to 2 per 64. Returns true when the caller should drain.
   * @param {Int32Array} i32
   */
  /**
   * LOG-ring near-full check + inline drain. The log ring is 1024 slots; a
   * tight synchronous send loop never reaches the pump's await points, so
   * without this the kernel stalls in logChange(). #drainLog is synchronous
   * and idempotent.
   * @param {Int32Array} i32
   * @returns {boolean} true when a drain ran
   */
  #logNearFull(i32) {
    const logHead = Atomics.load(i32, HDR.LOG_HEAD >> 2);
    const logTail = Atomics.load(i32, HDR.LOG_TAIL >> 2);
    if (logHead - logTail > LOG_RING_LEN - 64) {
      this.#drainLog();
      this.#reportKernelErrors();
      return true;
    }
    return false;
  }

  /**
   * Publish `slotCount` contiguous slots as ONE batch.
   *
   * Every slot is filled BEFORE CMD_HEAD advances, so the kernel can never
   * observe a multi-slot header without its continuations — that ordering is the
   * whole reason batches exist. One store and at most one notify also cost less
   * than N of each.
   *
   * `_emit` is synchronous and the UI thread is single-threaded, so no other
   * emit can interleave and slot contiguity is guaranteed. The race this closes
   * is strictly UI-thread vs kernel-thread on publish ordering.
   *
   * @param {number} slotCount
   * @param {(baseIndex: number) => void} fill - writes the slots, given the
   *   logical index of the batch's first slot
   */
  #emitBatch(slotCount, fill) {
    if (this.#disposed) throw new Error("Store disposed");

    const i32 = this.#i32;

    // If the LOG ring is filling faster than the pump loop drains it (tight
    // synchronous send loops never reach the pump's await points), drain it
    // inline: #drainLog is synchronous and idempotent, and this is what keeps
    // the kernel from stalling in logChange() during sustained mutation
    // bursts. Measured impact: a 100k-op burst went from ~1 log-stall per
    // 1024 sends (each a ~400ms kernel spin) to zero stalls.
    this.#logNearFull(i32);
    const cmdHeadIdx = HDR.CMD_HEAD >> 2;
    const cmdTailIdx = HDR.CMD_TAIL >> 2;
    const wakerIdx = HDR.CMD_WAKER >> 2;

    const head = Atomics.load(i32, cmdHeadIdx);
    let tail = Atomics.load(i32, cmdTailIdx);

    // A batch must never fill the ring: the kernel needs to keep draining.
    const limit = CMD_RING_LEN - slotCount;
    // Time-bounded spin, not a fixed iteration count: a short burst of busy
    // kernel work (e.g. a 15 KB batch copy) must not surface as backpressure,
    // while a genuinely wedged kernel still fails loudly after 1s.
    const deadline = performance.now() + 1000;
    let spins = 0;
    while (head - tail >= limit) {
      if (++spins > 64 && performance.now() > deadline) {
        throw new StateKernelBackpressure(
          `Command ring has ${CMD_RING_LEN - (head - tail)} free slots; a batch needs ${slotCount}.`,
        );
      }
      tail = Atomics.load(i32, cmdTailIdx);
    }

    fill(head + (this.#batchDepth > 0 && slotCount === 1 ? this.#batchPending : 0));

    // Inside batch(): a single-slot command is written but its publish is
    // deferred to #flushBatch — one kernel wake per batch() instead of one
    // per command. Multi-slot commands publish normally (their continuations
    // must become visible atomically; deferring those would let a later
    // single-slot command overwrite the unpublished tail).
    if (this.#batchDepth > 0 && slotCount === 1) {
      this.#batchPending++;
      this.#commandsSent++;
      // Early flush when the deferred tail would overflow the ring.
      if (head + this.#batchPending - tail >= CMD_RING_LEN) {
        this.#flushBatch(i32, cmdHeadIdx);
      }
      return;
    }

    // Single release-store publishes the whole batch.
    Atomics.store(i32, cmdHeadIdx, head + slotCount);

    // Notify only if WAKER was 0, i.e. the kernel is parked. exchange returns
    // the previous value.
    if (Atomics.exchange(i32, wakerIdx, 1) === 0) {
      Atomics.notify(i32, wakerIdx, 1);
    }

    this.#commandsSent++;
  }

  /**
   * Group mutations into one kernel wake. While `fn` runs, commands are
   * written into the ring but CMD_HEAD is only advanced (and the kernel
   * notified) once at the end — amortizing the wake round-trip across the
   * whole batch. Early-flushes when the ring runs low, so backpressure
   * semantics are unchanged. Nested calls join the outer batch.
   *
   * Commands already written when `fn` throws are still flushed (they are
   * committed ring writes), then the error propagates.
   *
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  batch(fn) {
    if (this.#batchDepth > 0) return fn(); // nested: already deferred
    this.#batchDepth = 1;
    try {
      return fn();
    } finally {
      this.#batchDepth = 0;
      if (this.#batchPending > 0) {
        this.#flushBatch(this.#i32, HDR.CMD_HEAD >> 2);
      }
    }
  }

  /**
   * Publish pending batched commands: one CMD_HEAD store + one notify for
   * the whole batch.
   * @param {Int32Array} i32
   * @param {number} cmdHeadIdx
   */
  #flushBatch(i32, cmdHeadIdx) {
    const pending = this.#batchPending;
    this.#batchPending = 0;
    Atomics.store(i32, cmdHeadIdx, Atomics.load(i32, cmdHeadIdx) + pending);
    if (Atomics.exchange(i32, HDR.CMD_WAKER >> 2, 1) === 0) {
      Atomics.notify(i32, HDR.CMD_WAKER >> 2, 1);
    }
  }

  // ==========================================================================
  // PUMP LOOP + NOTIFICATION
  // ==========================================================================

  async #pumpLoop() {
    let stallCount = 0;
    let hotIterations = 0;

    while (!this.#disposed) {
      const currentVersion = Atomics.load(this.#i32, HDR.VERSION >> 2);

      if (currentVersion === this.#lastVersion) {
        await this.#waitForVersion(currentVersion, 100);

        // Crash detection: commands pending but VERSION is not moving.
        const head = Atomics.load(this.#i32, HDR.CMD_HEAD >> 2);
        const tail = Atomics.load(this.#i32, HDR.CMD_TAIL >> 2);
        if (head > tail && Atomics.load(this.#i32, HDR.VERSION >> 2) === currentVersion) {
          if (++stallCount > 50) {
            this.#notifyError(
              new Error("Kernel stall detected: commands pending but no VERSION bump"),
            );
            stallCount = 0;
          }
        } else {
          stallCount = 0;
        }
        continue;
      }

      stallCount = 0;
      this.#drainLog();
      this.#reportKernelErrors();

      // Hot-loop guard: while the version keeps changing (sustained send
      // bursts), the changed-path below would otherwise loop without ever
      // awaiting, monopolizing the main thread's macrotasks and starving
      // timers (bench B2's waitForDrain polls) for the burst's duration.
      // Stamp with the version we *observed before* draining, never a fresh load.
      // Re-reading here loses entries: if the kernel finishes its next batch
      // between #drainLog()'s LOG_HEAD load and this store, the fresh load picks
      // up the bumped version while the log entries that came with it stay
      // undrained — and the loop then treats that version as already handled, so
      // those subscribers never fire. Stamping the stale value re-enters the
      // loop instead, and #drainLog() is idempotent because it is driven by
      // LOG_HEAD/LOG_TAIL rather than by VERSION.
      this.#lastVersion = currentVersion;

      // Hot-loop guard: while the version keeps changing (sustained send
      // bursts), the changed-path above would otherwise loop without ever
      // awaiting, monopolizing the main thread's macrotasks and starving
      // timers (bench B2's waitForDrain polls) for the burst's duration.
      // Yield to a macrotask every 64 drains; subscribers were already
      // notified synchronously in #drainLog for everything drained so far,
      // and the stamp above is already recorded, so this is loss-free.
      if (++hotIterations >= 64) {
        hotIterations = 0;
        await new Promise((/** @type {(v: undefined) => void} */ r) => setTimeout(r, 0));
      }
    }
  }

  /**
   * Drain the change log and notify subscribers whose byte offset was touched.
   *
   * Dedupe uses a reusable scratch buffer with linear scan rather than a fresh
   * Set per batch — the touched set is small (a handful of fields per command),
   * and this runs on the hot path where ARCHITECTURE.md promises no allocation.
   * The buffer is LOG_RING_LEN entries, so a burst that touches more than 1024
   * distinct offsets in one version window is still fully drained: a smaller
   * buffer would permanently drop the tail (their subscribers never fire and
   * their memoized reads go stale).
   */
  #drainLog() {
    const head = Atomics.load(this.#i32, HDR.LOG_HEAD >> 2);
    const tail = Atomics.load(this.#i32, HDR.LOG_TAIL >> 2);
    if (head === tail) return;

    const scratch = this.#scratch;
    let n = 0;

    for (let i = tail; i < head; i++) {
      const offset = this.#u32[logSlotOffset(i) >> 2];
      let seen = false;
      for (let j = 0; j < n; j++) {
        if (scratch[j] === offset) {
          seen = true;
          break;
        }
      }
      if (seen) continue;
      // Unreachable: a LOG window holds at most LOG_RING_LEN entries. Kept as a
      // fail-closed bound so the hot path can never grow the buffer.
      if (n === scratch.length) break;
      scratch[n++] = offset;
    }

    Atomics.store(this.#i32, HDR.LOG_TAIL >> 2, head);

    for (let j = 0; j < n; j++) {
      const offset = scratch[j];
      // Anything that changed is no longer a valid memoized read.
      this.#readCache.delete(offset);
      const cbs = this.#subscribers.get(offset);
      if (!cbs) continue;
      // Set -> array snapshot: iterating a plain array is measurably faster
      // than iterating a Set in Chromium's optimizing tiers, and a snapshot
      // is safe against subscribers that subscribe/unsubscribe mid-dispatch.
      // NOTE: deliberately Set for-of iteration (allocation-free). An array
      // snapshot iterates marginally faster but allocates per drain, which
      // would show up directly in the B3 heap numbers — the wrong trade.
      for (const cb of cbs) {
        try {
          cb();
          this.#eventsDelivered++;
        } catch (e) {
          console.error("Subscriber error:", e);
        }
      }
    }
  }

  /** Reusable dedupe buffer for #drainLog (worst case: every LOG entry distinct). */
  #scratch = new Int32Array(LOG_RING_LEN);

  /** Surface any ERROR_CODE the kernel wrote since the last check. */
  #reportKernelErrors() {
    const code = Atomics.load(this.#i32, HDR.ERROR_CODE >> 2);
    if (code === 0) return;
    const detail = Atomics.load(this.#i32, HDR.ERROR_DETAIL >> 2);
    // Dedupe on (code, detail), not code alone: two SLAB_OOMs for two different
    // payloads share a code but are distinct kernel events.
    if (code === this.#lastErrorCode && detail === this.#lastErrorDetail) return;
    this.#lastErrorCode = code;
    this.#lastErrorDetail = detail;
    this.#notifyError(new WasmKernelError(code, detail));
  }

  /**
   * Synchronously inspect the kernel's last error code.
   * @returns {{ code: number, name: string, detail: number }}
   */
  getErrorCode() {
    const code = Atomics.load(this.#i32, HDR.ERROR_CODE >> 2);
    return {
      code,
      name: ERR_NAME[code] ?? "NONE",
      detail: Atomics.load(this.#i32, HDR.ERROR_DETAIL >> 2),
    };
  }

  /**
   * @param {'error'} event
   * @param {(err: Error) => void} cb
   */
  on(event, cb) {
    if (event === "error") this.#errorListeners.add(cb);
  }

  /**
   * @param {'error'} event
   * @param {(err: Error) => void} cb
   */
  off(event, cb) {
    if (event === "error") this.#errorListeners.delete(cb);
  }

  /** @param {Error} err */
  #notifyError(err) {
    for (const cb of this.#errorListeners) {
      try {
        cb(err);
      } catch (e) {
        console.error("Error listener threw:", e);
      }
    }
  }

  /** @returns {{ commandsSent: number, eventsDelivered: number, lastVersion: number }} */
  getStats() {
    return {
      commandsSent: this.#commandsSent,
      eventsDelivered: this.#eventsDelivered,
      lastVersion: this.#lastVersion,
    };
  }

  /** @returns {Record<string, number>} subscriber count per field name */
  getSubscriberCounts() {
    const result = /** @type {Record<string, number>} */ ({});
    for (const [name, def] of Object.entries(FIELDS)) {
      const set = this.#subscribers.get(def.offset);
      result[name] = set ? set.size : 0;
    }
    return result;
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    // R2: give a kernel parked in Atomics.wait a clean exit before terminate
    // (the Rust run_loop returns instead of leaking a parked thread).
    Atomics.store(this.#i32, HDR.SHUTDOWN >> 2, 1);
    Atomics.notify(this.#i32, HDR.CMD_WAKER >> 2);
    this.#worker.terminate();
    this.#subscribers.clear();
    this.#errorListeners.clear();
    this.#readCache.clear();
  }

  /** Exposed for tests and devtools. */
  get _sab() {
    return this.#sab;
  }

  // ==========================================================================
  // PERSISTENCE
  // ==========================================================================

  /**
   * Snapshot the state + dynamic + undo-adjacent regions, wrapped in a header
   * that lets restore() reject a foreign or stale buffer.
   * @returns {Uint8Array}
   */
  snapshot() {
    if (this.#disposed) throw new Error("Store disposed");

    // Same precondition as restore(): a snapshot taken while a batch is in
    // flight could capture torn state (the kernel writes slab/spill bytes
    // non-atomically with respect to this copy). Enforced, not advisory.
    const head = Atomics.load(this.#i32, HDR.CMD_HEAD >> 2);
    const tail = Atomics.load(this.#i32, HDR.CMD_TAIL >> 2);
    if (head !== tail) {
      throw new Error(
        `snapshot() requires an idle command ring, but ${head - tail} command(s) are in flight. ` +
          "Await the pending mutations first.",
      );
    }

    const payloadLen = SLAB_HEAP_END - STATE_OFFSET;
    const out = new Uint8Array(SNAPSHOT_HEADER_SIZE + payloadLen);
    const words = new Uint32Array(out.buffer, out.byteOffset, SNAPSHOT_HEADER_WORDS);

    words[0] = SNAPSHOT_MAGIC;
    words[1] = SCHEMA_VERSION;
    words[2] = SAB_SIZE;
    words[3] = payloadLen;
    words[4] = Atomics.load(this.#i32, HDR.DYN_COUNT >> 2);
    words[5] = Atomics.load(this.#i32, HDR.DYN_BUMP >> 2);
    words[6] = 0;
    words[7] = 0;

    out.set(this.#u8.subarray(STATE_OFFSET, SLAB_HEAP_END), SNAPSHOT_HEADER_SIZE);
    return out;
  }

  /**
   * Replace state from a snapshot.
   *
   * The kernel is the sole writer of state bytes in STEADY STATE; restore() is a
   * controlled bulk exception, permitted only while the command ring is idle.
   * That precondition is enforced, not merely documented — a restore racing
   * in-flight commands would have the kernel overwrite the restored bytes.
   *
   * Notification is routed locally rather than through the change log: the log is
   * the kernel→UI channel, and a UI-initiated bulk write has no reason to make a
   * round trip through it. Undo is reset to empty, because snapshot() excludes
   * header words and a cursor pointing into restored bytes would replay garbage.
   *
   * @param {Uint8Array} data - from snapshot()
   * @throws if the snapshot is foreign, truncated, or commands are in flight
   */
  restore(data) {
    if (this.#disposed) throw new Error("Store disposed");
    if (!(data instanceof Uint8Array)) throw new TypeError("restore expects a Uint8Array");

    if (data.length < SNAPSHOT_HEADER_SIZE) {
      throw new RangeError(
        `Snapshot is ${data.length} bytes; the minimum is ${SNAPSHOT_HEADER_SIZE} (header only).`,
      );
    }

    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const magic = view.getUint32(0, true);
    if (magic !== SNAPSHOT_MAGIC) {
      throw new RangeError(`Not a StateKernel snapshot (magic 0x${magic.toString(16)}).`);
    }
    const version = view.getUint32(4, true);
    if (version !== SCHEMA_VERSION) {
      throw new RangeError(
        `Snapshot schema version ${version} does not match this build (${SCHEMA_VERSION}).`,
      );
    }
    const sabSize = view.getUint32(8, true);
    if (sabSize !== SAB_SIZE) {
      throw new RangeError(`Snapshot was taken from a ${sabSize}-byte SAB; this is ${SAB_SIZE}.`);
    }
    const payloadLen = view.getUint32(12, true);
    const expected = SLAB_HEAP_END - STATE_OFFSET;
    if (payloadLen !== expected) {
      throw new RangeError(
        `Snapshot payload is ${payloadLen} bytes; this layout expects ${expected}.`,
      );
    }
    if (data.length < SNAPSHOT_HEADER_SIZE + payloadLen) {
      throw new RangeError("Snapshot is truncated.");
    }

    // Precondition: the command ring must be idle.
    const head = Atomics.load(this.#i32, HDR.CMD_HEAD >> 2);
    const tail = Atomics.load(this.#i32, HDR.CMD_TAIL >> 2);
    if (head !== tail) {
      throw new Error(
        `restore() requires an idle command ring, but ${head - tail} command(s) are in flight. ` +
          "Await the pending mutations first.",
      );
    }

    this.#u8.set(data.subarray(SNAPSHOT_HEADER_SIZE, SNAPSHOT_HEADER_SIZE + payloadLen), STATE_OFFSET);

    // Dynamic registry control words live in the header, which is not captured;
    // restore them from the envelope so the registry matches the data.
    Atomics.store(this.#i32, HDR.DYN_COUNT >> 2, view.getUint32(16, true));
    Atomics.store(this.#i32, HDR.DYN_BUMP >> 2, view.getUint32(20, true));

    this.#resetUndoState();
    this.#readCache.clear();

    // Notify every registered offset synchronously.
    this.#notifyAll();
  }

  /**
   * Empty the undo/redo history. Kernel-owned words, safe because the ring is
   * idle.
   *
   * The spill arena is NOT part of the snapshot payload, and every block the
   * old undo log referenced is unreachable once the log is reset — so reset the
   * allocator header (bump pointer + free lists) to reclaim the whole arena.
   * Safe under the same idle-ring precondition: the kernel reads the header
   * from memory on every alloc/free and no record references it anymore.
   * Skipping this leaked spill blocks on every restore, eventually exhausting
   * the arena with SPILL_OOM after repeated persist/hydrate cycles.
   */
  #resetUndoState() {
    for (const word of [HDR.UNDO_HEAD, HDR.UNDO_CURSOR, HDR.UNDO_FLOOR]) {
      Atomics.store(this.#i32, word >> 2, 0);
    }
    // Mirror the kernel's regionInit(SPILL): bump pointer back to the heap
    // start, every free-list head empty. Zeroing alone would leave the bump at
    // 0 and the next alloc would hand out an offset inside the arena header.
    this.#u32[(SPILL_OFFSET + SLAB_HDR_BUMP) >> 2] = SPILL_HEAP_OFFSET;
    for (let c = 0; c < SLAB_NUM_CLASSES; c++) {
      this.#u32[(SPILL_OFFSET + SLAB_HDR_BUMP + 4 + c * 4) >> 2] = 0;
    }
  }

  /** Fire every registered subscriber once, after clearing its memoized read. */
  #notifyAll() {
    for (const [offset, cbs] of [...this.#subscribers]) {
      this.#readCache.delete(offset);
      for (const cb of [...cbs]) {
        try {
          cb();
          this.#eventsDelivered++;
        } catch (e) {
          console.error("Subscriber error:", e);
        }
      }
    }
  }

  /**
   * @param {string} [dbName]
   * @param {string} [storeName]
   * @param {string} [key]
   */
  async persist(dbName = "statekernel", storeName = "snapshots", key = "default") {
    const data = this.snapshot();
    const db = await openIDB(dbName, storeName);
    try {
      await idbPut(db, storeName, key, data);
    } finally {
      db.close();
    }
  }

  /**
   * @param {string} [dbName]
   * @param {string} [storeName]
   * @param {string} [key]
   * @returns {Promise<boolean>} true if a snapshot was found and applied
   */
  async hydrate(dbName = "statekernel", storeName = "snapshots", key = "default") {
    const db = await openIDB(dbName, storeName);
    /** @type {Uint8Array | null} */
    let data = null;
    try {
      data = await idbGet(db, storeName, key);
    } finally {
      db.close();
    }
    if (!data) return false;
    this.restore(data);
    return true;
  }
}

// ============================================================================
// VALUE HELPERS
// ============================================================================

/** Frozen empty list, returned for a list field with no elements. */
const EMPTY_LIST = Object.freeze(/** @type {number[]} */ ([]));

/**
 * @param {readonly number[]} cached
 * @param {Uint32Array} u32
 * @param {number} off
 * @param {number} count
 */
function listMatches(cached, u32, off, count) {
  for (let i = 0; i < count; i++) {
    if (cached[i] !== u32[(off + i * 4) >> 2]) return false;
  }
  return true;
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function requireFiniteNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number, got ${String(value)}`);
  }
}

/**
 * Coerce to a u32 the way the kernel stores it: truncate toward zero, then mask.
 * @param {number} value
 */
function toUint32(value) {
  return Math.trunc(value) >>> 0;
}

// ============================================================================
// REACTIVE PROXY
// ============================================================================

/**
 * @typedef {Object} ReactiveUser
 * @property {number} id
 * @property {string} name
 * @property {number} age
 */

/**
 * @typedef {Object} ReactiveState
 * @property {ReactiveUser} user
 * @property {number} counter
 * @property {number} permissions
 */

/**
 * Ergonomic nested access over the flat field schema:
 *   state.user.name = "Ada"; state.counter;
 *
 * Reading an unknown property throws rather than returning undefined, so a typo
 * is visible instead of silently falsy.
 * @param {StateKernel} store
 * @returns {ReactiveState}
 */
export function createReactiveState(store) {
  const userProxy = new Proxy(
    /** @type {ReactiveUser} */ (/** @type {unknown} */ ({})),
    {
      get(target, prop) {
        if (prop === "id") return store.read("user_id");
        if (prop === "name") return store.read("user_name");
        if (prop === "age") return store.read("user_age");
        if (typeof prop === "symbol") return Reflect.get(target, prop);
        throw new TypeError(`Unknown field: user.${String(prop)}`);
      },
      set(_target, prop, value) {
        if (prop === "name") {
          store.setUserName(/** @type {string} */ (value));
          return true;
        }
        if (prop === "age") {
          store.setUserAge(/** @type {number} */ (value));
          return true;
        }
        throw new TypeError(`Cannot set user.${String(prop)}`);
      },
    },
  );

  return new Proxy(
    /** @type {ReactiveState} */ (/** @type {unknown} */ ({})),
    {
      get(target, prop) {
        if (prop === "user") return userProxy;
        if (prop === "counter") return store.read("counter");
        if (prop === "permissions") return store.read("permissions");
        if (typeof prop === "symbol") return Reflect.get(target, prop);
        throw new TypeError(`Unknown field: ${String(prop)}`);
      },
      set(_target, prop) {
        throw new TypeError(`Cannot set ${String(prop)} directly`);
      },
    },
  );
}

// ============================================================================
// INDEXEDDB HELPERS (browser-only; reject cleanly under Node)
// ============================================================================

/**
 * @param {string} dbName
 * @param {string} storeName
 * @returns {Promise<IDBDatabase>}
 */
function openIDB(dbName, storeName) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB not available"));
      return;
    }
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * @param {IDBDatabase} db
 * @param {string} storeName
 * @param {string} key
 * @param {Uint8Array} value
 * @returns {Promise<void>}
 */
function idbPut(db, storeName, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * @param {IDBDatabase} db
 * @param {string} storeName
 * @param {string} key
 * @returns {Promise<Uint8Array | null>}
 */
function idbGet(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(/** @type {Uint8Array | null} */ (req.result) || null);
    req.onerror = () => reject(req.error);
  });
}
