/**
 * Public type surface for the StateKernel client SDK (src/store.js).
 *
 * src/store.js is plain JSDoc-typed JavaScript; this declaration mirrors its
 * public API. If you add a public method to the class, add it here too.
 */

export class StateKernelBackpressure extends Error {
  constructor(message?: string);
}

export interface StateKernelOptions {
  /** Undo/redo history (default: true). */
  undo?: boolean;
  /** Merge consecutive same-field writes into one undo record (default: false). */
  coalesceUndo?: boolean;
  /** IndexedDB database for persist()/hydrate() (default: "statekernel"). */
  dbName?: string;
  /** IndexedDB object store (default: "snapshots"). */
  storeName?: string;
  /** Optional worker factory (tests inject the Rust kernel here). */
  workerFactory?: () => KernelWorkerLike;
}

/** Minimal worker surface the SDK needs (browser Worker or a Node adapter). */
export interface KernelWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): unknown;
}

export type KernelFieldValue = number | string | boolean | readonly number[];

export interface KernelErrorCode {
  /** Numeric code (0 = none); see src/schema.js ERR. */
  code: number;
  /** Stable name, e.g. "SLAB_OOM", or "NONE". */
  name: string;
  /** Opcode-specific detail value. */
  detail: number;
}

export interface UndoDepth {
  /** Records alive between FLOOR and HEAD (undo branch + redo branch). */
  retained: number;
  /** Hard window size (UNDO_MAX_DEPTH). */
  max: number;
}

export interface KernelStats {
  commandsSent: number;
  eventsDelivered: number;
  lastVersion: number;
}

export interface DynamicFieldInfo {
  name: string;
  /** DYN_TYPE: 0 = u32, 1 = str, 2 = slab, 3 = f32, 4 = f64, 5 = i32, 6 = bool. */
  type: number;
  size: number;
  /** Byte offset of the field's data region. */
  offset: number;
}

/** Dynamic field type names accepted by defineField(). */
export type DynFieldType = "u32" | "str" | "slab" | "f32" | "f64" | "i32" | "bool";

export class StateKernel {
  constructor(options?: StateKernelOptions);

  /** Resolves once the kernel worker has published READY. */
  ready(): Promise<void>;

  // ---- reads ---------------------------------------------------------------

  /** Typed read of a schema field; memoized until the kernel touches it. */
  read(field: string): KernelFieldValue;
  /** Typed read of a runtime-defined dynamic field. */
  readDynamic(name: string): KernelFieldValue;

  // ---- writes ---------------------------------------------------------------

  setUserName(name: string): void;
  setUserAge(age: number): void;
  setUserBio(bio: string): void;
  incrementCounter(): void;
  reset(): void;
  setSlabField(fieldName: string, value: string): void;

  /** f64 fixed field (full double precision). */
  setPrice(value: number): void;
  /** f32 fixed field. */
  setBalance(value: number): void;
  /** Signed 32-bit integer fixed field. */
  setDelta(value: number): void;
  /** Boolean fixed field, stored as u32 0/1. */
  setActive(value: boolean): void;
  /** Date fixed field (f64 epoch ms); accepts Date or epoch-ms number, 0 clears. */
  setDate(value: Date | number): void;
  /** The stored date, or null when unset (0). */
  getDate(): Date | null;
  /** String array stored in the `tags` slab (u32 count + [len + UTF-8]*). */
  setTags(values: string[]): void;
  /** The decoded `tags` string list. */
  getTags(): string[];
  /** Any JSON-serializable value stored as UTF-8 text in a slab field. */
  setJson(fieldName: string, value: unknown): void;
  /** Value stored with setJson(); undefined for empty slabs. */
  getJson<T = unknown>(fieldName: string): T | undefined;

  listPush(fieldName: string, value: number): void;
  listPop(fieldName: string): void;
  listSetAt(fieldName: string, index: number, value: number): void;
  listClear(fieldName: string): void;

  /** Define a dynamic field at runtime; numeric types are fixed-width. */
  defineField(name: string, type: DynFieldType, size?: number): Promise<void>;
  /** Routes to the right dynamic write opcode by the field's declared type. */
  setDynamic(name: string, value: number | string | boolean): void;
  setDynamicStr(name: string, value: string): void;
  setDynamicSlab(name: string, value: string): void;
  listDynamicFields(): DynamicFieldInfo[];

  /**
   * Group mutations into one kernel wake: commands written during `fn` are
   * published (CMD_HEAD advance + notify) once at the end instead of once
   * per command. Early-flushes if the command ring runs low; nested calls
   * join the outer batch. Commands already written when `fn` throws are
   * still flushed, then the error propagates.
   */
  batch<T>(fn: () => T): T;

  // ---- undo / redo ------------------------------------------------------------

  undo(): void;
  redo(): void;
  canUndo(): boolean;
  canRedo(): boolean;
  getUndoDepth(): UndoDepth;
  /** Open a checkpoint group: mutations until endCheckpoint() record nothing. */
  beginCheckpoint(): void;
  /** Close the open checkpoint, capturing the group's post-state for redo. */
  endCheckpoint(): void;

  // ---- events / diagnostics -----------------------------------------------------

  subscribe(field: string, cb: () => void): () => void;
  subscribeDynamic(name: string, cb: () => void): () => void;
  on(event: "error", cb: (err: Error) => void): void;
  off(event: "error", cb: (err: Error) => void): void;

  getErrorCode(): KernelErrorCode;
  getStats(): KernelStats;
  getSubscriberCounts(): Record<string, number>;
  /** Raw SharedArrayBuffer (protocol-level tests; not part of the stable API). */
  get _sab(): SharedArrayBuffer;

  // ---- persistence -----------------------------------------------------------

  /** Serialized image of [STATE_OFFSET, SLAB_HEAP_END). Throws mid-batch. */
  snapshot(): Uint8Array;
  /** Restore a snapshot; requires an idle command ring. */
  restore(data: Uint8Array): void;
  /** persist() + hydrate() round-trip a snapshot through IndexedDB. */
  persist(dbName?: string, storeName?: string, key?: string): Promise<void>;
  hydrate(dbName?: string, storeName?: string, key?: string): Promise<void>;

  dispose(): void;
}

/**
 * Deprecated alias kept for early adopters; prefer `StateKernel`.
 * @deprecated
 */
export { StateKernel as WasmStore };

/** Reactive proxy over a store: set/get/deleteProperty route through the kernel. */
export function createReactiveState(store: StateKernel): Record<string | symbol, any>;
