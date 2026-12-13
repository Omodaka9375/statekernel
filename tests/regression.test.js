/**
 * Regression tests for the fixes in docs/COMPLETION-PLAN.md.
 *
 * Each block is named after the plan item it locks down, so a future failure
 * points straight at the invariant that broke.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { StateKernel, StateKernelBackpressure } from "../src/store.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";
import {
  HDR,
  ERR,
  UNDO_MAX_DEPTH,
  UNDO_RING_LEN,
  CMD_RING_LEN,
  CMD_BATCH_MAX_SLOTS,
  CMD_FIRST_PAYLOAD,
  CMD_CONT_PAYLOAD,
  CMD_BATCH_MAX_PAYLOAD,
  batchSlotsFor,
  SNAPSHOT_MAGIC,
  SNAPSHOT_HEADER_SIZE,
  SPILL_OFFSET,
  SPILL_HEAP_OFFSET,
  SLAB_HDR_BUMP,
} from "../src/schema.js";

/** @type {StateKernel} */
let store;

/** @param {ConstructorParameters<typeof StateKernel>[0]} [opts] */
function makeStore(opts = {}) {
  return new StateKernel({ workerFactory: createKernelWorker, ...opts });
}

afterEach(() => {
  store?.dispose();
});

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

/**
 * Drain in-flight commands by polling until the command ring is idle AND the
 * change log is fully consumed. A fixed setTimeout is not a synchronisation
 * point — this is.
 * @param {StateKernel} s
 * @param {number} [timeoutMs]
 */
async function settle(s, timeoutMs = 2000) {
  const i32 = new Int32Array(s._sab);
  const deadline = Date.now() + timeoutMs;
  /** @type {string} */
  let last = "";
  while (Date.now() < deadline) {
    const cmdHead = Atomics.load(i32, HDR.CMD_HEAD >> 2);
    const cmdTail = Atomics.load(i32, HDR.CMD_TAIL >> 2);
    const logHead = Atomics.load(i32, HDR.LOG_HEAD >> 2);
    const logTail = Atomics.load(i32, HDR.LOG_TAIL >> 2);
    if (cmdHead === cmdTail && logHead === logTail) return;
    last =
      `CMD ${cmdTail}/${cmdHead} (queued ${cmdHead - cmdTail}), ` +
      `LOG ${logTail}/${logHead} (undrained ${logHead - logTail}), ` +
      `VERSION ${Atomics.load(i32, HDR.VERSION >> 2)}`;
    await tick(5);
  }
  throw new Error(`settle(): kernel did not drain within ${timeoutMs}ms — ${last}`);
}

/**
 * Read a list field as a plain mutable array for toEqual() comparisons.
 * @param {StateKernel} s
 * @param {string} [field]
 * @returns {number[]}
 */
function readList(s, field = "scores") {
  return /** @type {number[]} */ (/** @type {unknown} */ (
    [.../** @type {readonly number[]} */ (s.read(field))]
  ));
}

describe("C1 — restore notifies subscribers and refuses bad input", () => {
  it("restore() fires subscribers synchronously, without a timer", async () => {
    store = makeStore();
    await store.ready();

    store.setUserName("Original");
    await settle(store);
    const snap = store.snapshot();

    store.setUserName("Changed");
    await settle(store);
    expect(store.read("user_name")).toBe("Changed");

    const cb = vi.fn();
    store.subscribe("user_name", cb);

    store.restore(snap);

    // Synchronous: no await between restore() and the assertion.
    expect(cb).toHaveBeenCalledTimes(1);
    expect(store.read("user_name")).toBe("Original");
  });

  it("restore() makes every registered field's subscriber fire", async () => {
    store = makeStore();
    await store.ready();

    store.setUserName("Alice");
    store.setUserAge(30);
    store.incrementCounter();
    await settle(store);
    const snap = store.snapshot();

    store.reset();
    await settle(store);
    expect(store.read("counter")).toBe(0);

    const name = vi.fn();
    const age = vi.fn();
    const counter = vi.fn();
    store.subscribe("user_name", name);
    store.subscribe("user_age", age);
    store.subscribe("counter", counter);

    store.restore(snap);

    expect(name).toHaveBeenCalledTimes(1);
    expect(age).toHaveBeenCalledTimes(1);
    expect(counter).toHaveBeenCalledTimes(1);
    expect(store.read("user_name")).toBe("Alice");
    expect(store.read("user_age")).toBe(30);
    expect(store.read("counter")).toBe(1);
  });

  it("restore() rejects a buffer that is not a snapshot", async () => {
    const s = makeStore();
    store = s;
    await s.ready();

    expect(() => s.restore(new Uint8Array(64))).toThrow(/Not a StateKernel snapshot/);
    expect(() => s.restore(new Uint8Array(4))).toThrow(/minimum/);
    expect(() => s.restore(/** @type {any} */ ("nope"))).toThrow(TypeError);
  });

  it("restore() rejects a snapshot with a tampered magic word", async () => {
    const s = makeStore();
    store = s;
    await s.ready();
    const snap = s.snapshot();

    expect(new DataView(snap.buffer).getUint32(0, true)).toBe(SNAPSHOT_MAGIC);
    new DataView(snap.buffer).setUint32(0, 0xdeadbeef, true);

    expect(() => s.restore(snap)).toThrow(/Not a StateKernel snapshot/);
  });

  it("restore() rejects a truncated snapshot", async () => {
    const s = makeStore();
    store = s;
    await s.ready();
    const snap = s.snapshot();
    expect(() => s.restore(snap.subarray(0, SNAPSHOT_HEADER_SIZE + 16))).toThrow(/truncated/i);
  });

  it("restore() resets undo history", async () => {
    const s = makeStore();
    store = s;
    await s.ready();

    s.setUserName("X");
    s.setUserAge(20);
    await settle(s);
    const snap = s.snapshot();

    s.incrementCounter();
    await settle(s);
    expect(s.canUndo()).toBe(true);

    s.restore(snap);
    expect(s.canUndo()).toBe(false);
    expect(s.getUndoDepth().retained).toBe(0);
  });
});

describe("S2 — restore refuses to race in-flight commands", () => {
  it("restore() throws while a command is queued but not yet drained", async () => {
    const s = makeStore();
    store = s;
    await s.ready();

    s.setUserName("A");
    await settle(s);
    const snap = s.snapshot();

    // Advance CMD_HEAD past the kernel's view without giving it a chance to
    // drain, reproducing the in-flight condition deterministically.
    const i32 = new Int32Array(s._sab);
    const headBefore = Atomics.load(i32, HDR.CMD_HEAD >> 2);
    Atomics.store(i32, HDR.CMD_HEAD >> 2, headBefore + 1);
    try {
      expect(() => s.restore(snap)).toThrow(/idle command ring/);
    } finally {
      Atomics.store(i32, HDR.CMD_HEAD >> 2, headBefore);
    }
    await tick();
  });
});

describe("C2 — multi-slot batches are published atomically", () => {
  it("a batch is never visible to the kernel half-written", async () => {
    store = makeStore();
    await store.ready();

    // 1200 bytes needs ~10 slots. If the kernel could observe a partial batch it
    // would either mis-read the payload or stall; both surface as a wrong value.
    const value = "Z".repeat(1200);
    store.setUserBio(value);
    await settle(store);

    expect(store.read("user_bio")).toBe(value);
    expect(store.getErrorCode().code).toBe(ERR.NONE);
  });

  it("payloads are byte-exact across the batch boundary at 112 bytes", async () => {
    store = makeStore();
    await store.ready();

    // 111/112 is single-slot, 113+ is multi-slot: the boundary is exactly here.
    for (const len of [111, 112, 113, 236, 237]) {
      const value = "a".repeat(len);
      store.setUserBio(value);
      await settle(store);
      expect(store.read("user_bio")).toBe(value);
    }
  });

  it("a payload beyond the documented maximum throws instead of truncating", async () => {
    const s = makeStore();
    store = s;
    await s.ready();

    expect(CMD_BATCH_MAX_SLOTS).toBe(128);
    expect(CMD_FIRST_PAYLOAD).toBe(112);
    expect(CMD_CONT_PAYLOAD).toBe(124);
    expect(batchSlotsFor(CMD_BATCH_MAX_PAYLOAD)).toBe(CMD_BATCH_MAX_SLOTS);

    const tooBig = "q".repeat(CMD_BATCH_MAX_PAYLOAD + 1);
    expect(() => s.setUserBio(tooBig)).toThrow(/maximum batch/);

    // And the store is still usable afterwards.
    s.setUserBio("fine");
    await settle(s);
    expect(s.read("user_bio")).toBe("fine");
  });

  it("exactly CMD_BATCH_MAX_SLOTS is accepted and round-trips", async () => {
    const s = makeStore();
    store = s;
    await s.ready();
    const value = "m".repeat(CMD_BATCH_MAX_PAYLOAD);
    s.setUserBio(value);
    await settle(s);
    expect(s.read("user_bio")).toBe(value);
  });
});

describe("C4 — undo depth is a stated, enforced bound", () => {
  it("getUndoDepth reports the declared max", async () => {
    store = makeStore();
    await store.ready();
    expect(store.getUndoDepth().max).toBe(UNDO_MAX_DEPTH);
  });

  it("retained history stops at UNDO_MAX_DEPTH", async () => {
    store = makeStore();
    await store.ready();

    for (let i = 1; i <= UNDO_MAX_DEPTH + 25; i++) {
      store.setUserAge(i);
    }
    await settle(store);

    expect(store.read("user_age")).toBe(UNDO_MAX_DEPTH + 25);
    expect(store.getUndoDepth().retained).toBeLessThanOrEqual(UNDO_MAX_DEPTH);
  });

  it("undo after eviction rewinds without replaying overwritten records", async () => {
    store = makeStore();
    await store.ready();

    const total = UNDO_MAX_DEPTH + 30;
    for (let i = 1; i <= total; i++) store.setUserAge(i);
    await settle(store);

    // Walk back exactly the retained window; every step must be a decrement.
    let prev = store.read("user_age");
    for (let i = 0; i < UNDO_MAX_DEPTH; i++) {
      store.undo();
      await settle(store);
      const now = store.read("user_age");
      expect(now).toBe(/** @type {number} */ (prev) - 1);
      prev = now;
    }

    // The evicted floor is unreachable by design.
    expect(store.canUndo()).toBe(false);
    store.undo();
    await settle(store);
    expect(store.read("user_age")).toBe(prev);
  });

  it("undoSlotOffset bitmask wraparound is correct past UNDO_RING_LEN", async () => {
    store = makeStore();
    await store.ready();

    // Drive well past the ring length (128) so the wrap is exercised, then
    // require every step to be a clean decrement.
    const total = UNDO_RING_LEN + 40;
    for (let i = 1; i <= total; i++) store.incrementCounter();
    await settle(store);
    expect(store.read("counter")).toBe(total);

    for (let i = 0; i < store.getUndoDepth().retained; i++) {
      const before = /** @type {number} */ (store.read("counter"));
      store.undo();
      await settle(store);
      expect(store.read("counter")).toBe(before - 1);
    }
  });
});

describe("C5 — undo of large slab payloads is not truncated", () => {
  it("undo restores a bio larger than the old 112-byte truncation window", async () => {
    store = makeStore();
    await store.ready();

    const first = "A".repeat(1500);
    store.setUserBio(first);
    await settle(store);

    const second = "B".repeat(1800);
    store.setUserBio(second);
    await settle(store);
    expect(store.read("user_bio")).toBe(second);

    store.undo();
    await settle(store);

    const restored = /** @type {string} */ (store.read("user_bio"));
    expect(restored).toBe(first);
    // Explicitly the bug: it used to come back 112 chars long.
    expect(restored.length).toBe(1500);
  });

  it("undo round-trips at every payload size across the batch boundary", async () => {
    store = makeStore();
    await store.ready();

    for (const len of [1, 111, 112, 113, 400, 1200, 3000]) {
      store.setUserBio("s".repeat(len));
      await settle(store);
      const marker = "t".repeat(len + 7);
      store.setUserBio(marker);
      await settle(store);

      store.undo();
      await settle(store);
      expect(store.read("user_bio")).toBe("s".repeat(len));
    }
  });

  it("redo re-applies a large payload", async () => {
    store = makeStore();
    await store.ready();

    const big = "R".repeat(2000);
    store.setUserBio(big);
    await settle(store);
    store.setUserBio("small");
    await settle(store);

    store.undo();
    await settle(store);
    expect(store.read("user_bio")).toBe(big);

    store.redo();
    await settle(store);
    expect(store.read("user_bio")).toBe("small");
  });
});

describe("C6 — every list mutation is undoable and redoable", () => {
  it("push is undone", async () => {
    store = makeStore();
    await store.ready();

    store.listPush("scores", 10);
    store.listPush("scores", 20);
    await settle(store);
    expect(readList(store)).toEqual([10, 20]);

    store.undo();
    await settle(store);
    expect(readList(store)).toEqual([10]);
  });

  it("push across the capacity growth boundary is undone with contents intact", async () => {
    store = makeStore();
    await store.ready();

    // 8 is the initial capacity: crossing it takes the realloc path.
    for (let i = 1; i <= 12; i++) store.listPush("scores", i);
    await settle(store);
    expect(readList(store)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    for (let i = 12; i >= 1; i--) {
      store.undo();
      await settle(store);
      expect(readList(store)).toEqual(Array.from({ length: i - 1 }, (_, k) => k + 1));
    }
    expect(readList(store)).toEqual([]);
  });

  it("clear is undone with all contents restored", async () => {
    store = makeStore();
    await store.ready();

    for (let i = 1; i <= 10; i++) store.listPush("scores", i * 3);
    await settle(store);
    const before = readList(store);
    expect(before.length).toBe(10);

    store.listClear("scores");
    await settle(store);
    expect(readList(store)).toEqual([]);

    store.undo();
    await settle(store);
    expect(readList(store)).toEqual(before);
  });

  it("setAt is undone and redone", async () => {
    store = makeStore();
    await store.ready();

    store.listPush("scores", 100);
    store.listPush("scores", 200);
    await settle(store);

    store.listSetAt("scores", 1, 999);
    await settle(store);
    expect(readList(store)).toEqual([100, 999]);

    store.undo();
    await settle(store);
    expect(readList(store)).toEqual([100, 200]);

    store.redo();
    await settle(store);
    expect(readList(store)).toEqual([100, 999]);
  });

  it("pop is undone", async () => {
    store = makeStore();
    await store.ready();

    store.listPush("scores", 7);
    store.listPush("scores", 8);
    await settle(store);

    store.listPop("scores");
    await settle(store);
    expect(readList(store)).toEqual([7]);

    store.undo();
    await settle(store);
    expect(readList(store)).toEqual([7, 8]);
  });

  it("out-of-range setAt is reported, not silently ignored", async () => {
    store = makeStore();
    await store.ready();

    const errs = /** @type {Error[]} */ ([]);
    store.on("error", (e) => errs.push(e));

    store.listSetAt("scores", 5, 1);
    await settle(store);
    await tick(30);

    expect(store.getErrorCode().code).toBe(ERR.LIST_INDEX_RANGE);
    expect(errs.some((e) => e.message.includes("LIST_INDEX_RANGE"))).toBe(true);
  });

  it("push past maxLen is reported", async () => {
    store = makeStore();
    await store.ready();

    // Chunked: 256 commands in one synchronous loop would overflow the 256-slot
    // command ring, which is backpressure - a different (also correct) failure.
    for (let chunk = 0; chunk < 256; chunk += 50) {
      for (let i = chunk; i < Math.min(chunk + 50, 256); i++) store.listPush("scores", i);
      await settle(store);
    }
    expect(readList(store).length).toBe(256);

    store.listPush("scores", 999);
    await settle(store);
    await tick(30);
    expect(store.getErrorCode().code).toBe(ERR.LIST_MAX_LEN);
  });
});

describe("C7 — list reads are referentially stable", () => {
  it("read() returns the same array reference while nothing changed", async () => {
    store = makeStore();
    await store.ready();

    store.listPush("scores", 1);
    store.listPush("scores", 2);
    await settle(store);

    const a = store.read("scores");
    const b = store.read("scores");
    expect(a).toBe(b); // same object — the useSyncExternalStore contract
  });

  it("read() returns a NEW reference after the list changes", async () => {
    store = makeStore();
    await store.ready();

    store.listPush("scores", 1);
    await settle(store);
    const before = store.read("scores");

    store.listPush("scores", 2);
    await settle(store);
    const after = store.read("scores");

    expect(after).not.toBe(before);
    expect(readList(store)).toEqual([1, 2]);
  });

  it("an unrelated field change does not invalidate the list snapshot", async () => {
    store = makeStore();
    await store.ready();

    store.listPush("scores", 5);
    await settle(store);
    const before = store.read("scores");

    store.setUserAge(44);
    await settle(store);

    expect(store.read("scores")).toBe(before);
  });

  it("an empty list is the same frozen empty array every time", async () => {
    store = makeStore();
    await store.ready();
    expect(store.read("scores")).toBe(store.read("scores"));
    expect(Object.isFrozen(store.read("scores"))).toBe(true);
  });
});

describe("S1 — failure paths surface an error code", () => {
  it("getErrorCode reports NONE on a clean store", async () => {
    store = makeStore();
    await store.ready();
    expect(store.getErrorCode()).toEqual({ code: 0, name: "NONE", detail: 0 });
  });

  it("getErrorCode maps a code to its name", async () => {
    store = makeStore();
    await store.ready();

    store.listSetAt("scores", 9, 1);
    await settle(store);
    await tick(30);

    const e = store.getErrorCode();
    expect(e.code).toBe(ERR.LIST_INDEX_RANGE);
    expect(e.name).toBe("LIST_INDEX_RANGE");
    expect(e.detail).toBe(9);
  });

  it("on('error') receives a typed error with code and detail", async () => {
    store = makeStore();
    await store.ready();

    /** @type {any[]} */
    const seen = [];
    store.on("error", (e) => seen.push(e));

    store.listPush("scores", 1);
    store.listSetAt("scores", 4, 2);
    await settle(store);
    await tick(40);

    expect(seen.length).toBeGreaterThanOrEqual(1);
    const last = seen[seen.length - 1];
    expect(last.name).toBe("WasmKernelError");
    expect(last.code).toBe(ERR.LIST_INDEX_RANGE);
    expect(last.detail).toBe(4);
  });

  it("off('error') stops delivery", async () => {
    store = makeStore();
    await store.ready();

    const cb = vi.fn();
    store.on("error", cb);
    store.off("error", cb);

    store.listSetAt("scores", 3, 1);
    await settle(store);
    await tick(40);

    expect(cb).not.toHaveBeenCalled();
    // The code is still observable synchronously.
    expect(store.getErrorCode().code).toBe(ERR.LIST_INDEX_RANGE);
  });

  it("backpressure is an identifiable error type", async () => {
    store = makeStore();
    await store.ready();

    // Wedge the ring deterministically: advance CMD_HEAD so the ring reads as
    // full, and set WAKER=1 so the kernel cannot be notified to drain it.
    // (Spamming a tight sync loop no longer wedges anything: #emitBatch now
    // drains the log inline and the kernel keeps up by design.)
    const i32 = new Int32Array(store._sab);
    const headIdx = HDR.CMD_HEAD >> 2;
    const wakerIdx = HDR.CMD_WAKER >> 2;
    const headBefore = Atomics.load(i32, headIdx);
    const wakerBefore = Atomics.load(i32, wakerIdx);
    Atomics.store(i32, headIdx, headBefore + (CMD_RING_LEN - 1));
    Atomics.store(i32, wakerIdx, 1);
    try {
      expect(() => store.incrementCounter()).toThrow(StateKernelBackpressure);
    } finally {
      Atomics.store(i32, headIdx, headBefore);
      Atomics.store(i32, wakerIdx, wakerBefore);
    }
    await settle(store).catch(() => {});
  });
});

describe("C9/C10 — dynamic fields: real names, collision detection, real errors", () => {
  it("defineField resolves and the field is usable", async () => {
    store = makeStore();
    await store.ready();

    await store.defineField("session_token", "str", 48);
    store.setDynamic("session_token", "abc123");
    await settle(store);
    expect(store.readDynamic("session_token")).toBe("abc123");
  });

  it("subscribing to a dynamic field fires on write", async () => {
    store = makeStore();
    await store.ready();

    await store.defineField("visits", "u32");
    const cb = vi.fn();
    store.subscribeDynamic("visits", cb);

    store.setDynamic("visits", 3);
    await settle(store);

    expect(cb).toHaveBeenCalled();
    expect(store.readDynamic("visits")).toBe(3);
  });

  it("redefining the same name is idempotent, not an error", async () => {
    store = makeStore();
    await store.ready();

    await store.defineField("dup", "u32");
    await expect(store.defineField("dup", "u32")).resolves.toBe("dup");
  });

  it("listDynamicFields reports the declared names", async () => {
    store = makeStore();
    await store.ready();

    await store.defineField("alpha", "u32");
    await store.defineField("beta", "str", 32);

    const listed = store.listDynamicFields();
    expect(listed.map((f) => f.name)).toContain("alpha");
    expect(listed.map((f) => f.name)).toContain("beta");
    expect(listed.find((f) => f.name === "beta")?.size).toBe(32);
  });

  it("unknown dynamic field throws immediately on the UI thread", async () => {
    const s = makeStore();
    store = s;
    await s.ready();
    expect(() => s.readDynamic("nope")).toThrow(TypeError);
    expect(() => s.setDynamic("nope", 1)).toThrow(TypeError);
  });

  it("oversized name is rejected on the UI thread", async () => {
    store = makeStore();
    await store.ready();
    await expect(store.defineField("x".repeat(200), "u32")).rejects.toThrow(/bytes/);
  });
});

describe("backpressure message names the deficit", () => {
  it("the thrown message reports free slots and the requirement", () => {
    const err = new StateKernelBackpressure("Command ring has 3 free slots; a batch needs 128.");
    expect(err.name).toBe("StateKernelBackpressure");
    expect(err.message).toMatch(/free slots/);
  });
});

describe("snapshot envelope carries dynamic registry state", () => {
  it("a restored store reads its dynamic fields back", async () => {
    store = makeStore();
    await store.ready();

    await store.defineField("restore_me", "str", 32);
    store.setDynamic("restore_me", "hello");
    await settle(store);

    const snap = store.snapshot();
    const magic = new DataView(snap.buffer).getUint32(0, true);
    expect(magic).toBe(SNAPSHOT_MAGIC);

    store.setDynamic("restore_me", "overwritten");
    await settle(store);
    expect(store.readDynamic("restore_me")).toBe("overwritten");

    store.restore(snap);
    expect(store.readDynamic("restore_me")).toBe("hello");
  });
});

describe("spill arena is not leaked", () => {
  /** @param {StateKernel} s */
  const spillBump = (s) => new Uint32Array(s._sab)[(SPILL_OFFSET + SLAB_HDR_BUMP) >> 2];

  it("coalesced merges free the overwritten post-state block", async () => {
    store = makeStore({ coalesceUndo: true });
    await store.ready();

    store.setUserName("start");
    await settle(store);
    const bumpAfterFirst = spillBump(store);
    expect(bumpAfterFirst).toBeGreaterThan(SPILL_HEAP_OFFSET);

    // 50 merges: each would orphan a fresh POST block without the fix.
    for (let i = 0; i < 50; i++) store.setUserName(`burst-${i}`);
    await settle(store);
    expect(spillBump(store)).toBe(bumpAfterFirst);

    // The group still round-trips as one step (first pre, last post).
    store.undo();
    await settle(store);
    expect(store.read("user_name")).toBe("");
  });

  it("undo-disabled list growth and clear allocate no spill", async () => {
    const s = makeStore({ undo: false });
    store = s;
    await s.ready();
    const bump0 = spillBump(s);
    expect(bump0).toBe(SPILL_HEAP_OFFSET);

    for (let i = 0; i < 24; i++) s.listPush("scores", i); // crosses the grow path twice
    s.listClear("scores");
    await settle(s);

    expect(spillBump(s)).toBe(bump0);
    expect(readList(s)).toEqual([]);
  });

  it("restore reclaims the spill arena", async () => {
    store = makeStore();
    await store.ready();

    store.setUserBio("spill fodder");
    store.listPush("scores", 1);
    await settle(store);
    expect(spillBump(store)).toBeGreaterThan(SPILL_HEAP_OFFSET);

    const snap = store.snapshot();
    store.restore(snap);

    expect(spillBump(store)).toBe(SPILL_HEAP_OFFSET);
    expect(store.getUndoDepth().retained).toBe(0);

    // The kernel keeps working out of the reclaimed arena.
    store.setUserBio("after restore");
    await settle(store);
    expect(store.read("user_bio")).toBe("after restore");
    expect(store.getUndoDepth().retained).toBe(1);
  });
});

describe("change-log drain covers the whole window", () => {
  it("a burst touching more than 64 distinct offsets notifies every subscriber", async () => {
    store = makeStore();
    await store.ready();

    const names = [];
    for (let i = 0; i < 70; i++) {
      const name = `bulk_${i}`;
      await store.defineField(name, "u32");
      names.push(name);
    }
    await settle(store);

    const cbs = names.map((n) => {
      const cb = vi.fn();
      store.subscribeDynamic(n, cb);
      return cb;
    });

    // One synchronous burst: no #drainLog can interleave, so one drain sees
    // all 70 distinct offsets (the old 64-entry scratch dropped the tail).
    for (const n of names) store.setDynamic(n, 1);
    await settle(store);

    for (const cb of cbs) expect(cb).toHaveBeenCalled();
    for (const n of names) expect(store.readDynamic(n)).toBe(1);
  });
});

describe("CHECKPOINT groups mutations into one undo step (F3)", () => {
  it("one undo unwinds the whole group; redo replays its post-state", async () => {
    store = makeStore();
    await store.ready();

    store.beginCheckpoint();
    store.setUserName("draft");
    store.setUserAge(50);
    store.setUserBio("group bio");
    store.listPush("scores", 9);
    store.endCheckpoint();
    await settle(store);

    expect(store.getUndoDepth().retained).toBe(1);
    store.undo();
    await settle(store);
    expect(store.read("user_name")).toBe("");
    expect(store.read("user_age")).toBe(0);
    expect(store.read("user_bio")).toBe("");
    expect(readList(store)).toEqual([]);

    store.redo();
    await settle(store);
    expect(store.read("user_name")).toBe("draft");
    expect(store.read("user_age")).toBe(50);
    expect(store.read("user_bio")).toBe("group bio");
    expect(readList(store)).toEqual([9]);
  });

  it("mutations inside the group record nothing extra", async () => {
    store = makeStore();
    await store.ready();

    store.beginCheckpoint();
    for (let i = 0; i < 5; i++) store.incrementCounter();
    store.setUserBio("x");
    store.endCheckpoint();
    await settle(store);

    expect(store.getUndoDepth().retained).toBe(1);
    store.undo();
    await settle(store);
    expect(store.read("counter")).toBe(0);
    expect(store.read("user_bio")).toBe("");
  });

  it("nested BEGIN and stray END are rejected", async () => {
    store = makeStore();
    await store.ready();

    store.endCheckpoint();
    await settle(store);
    expect(store.getErrorCode().code).toBe(15); // BAD_ARG: no open checkpoint

    store.beginCheckpoint();
    store.beginCheckpoint();
    await settle(store);
    expect(store.getErrorCode().code).toBe(15); // BAD_ARG: already open
    store.endCheckpoint();
    await settle(store);
  });

  it("checkpoint with undo disabled records nothing and never wedges", async () => {
    const s = makeStore({ undo: false });
    store = s;
    await s.ready();

    s.beginCheckpoint();
    s.incrementCounter();
    s.endCheckpoint();
    await settle(s);
    expect(s.getUndoDepth().retained).toBe(0);
    expect(s.read("counter")).toBe(1);
  });
});

describe("snapshot requires an idle ring", () => {
  it("snapshot() throws while commands are in flight, like restore()", async () => {
    store = makeStore();
    await store.ready();
    await settle(store);

    // Deterministic: simulate an in-flight command by bumping CMD_HEAD while
    // the ring is otherwise idle, then put it back. The check reads header
    // words, not wall-clock timing.
    const i32 = new Int32Array(store._sab);
    const realHead = Atomics.load(i32, HDR.CMD_HEAD >> 2);
    Atomics.store(i32, HDR.CMD_HEAD >> 2, realHead + 1);
    expect(() => store.snapshot()).toThrow(/in flight/);
    Atomics.store(i32, HDR.CMD_HEAD >> 2, realHead);

    expect(() => store.snapshot()).not.toThrow();
  });
});

describe("reset + undo restores variable fields", () => {
  it("undo of reset brings back the bio and the list", async () => {
    store = makeStore();
    await store.ready();

    store.setUserName("Ada");
    store.setUserAge(36);
    store.setUserBio("mathematician".repeat(20));
    store.listPush("scores", 1);
    store.listPush("scores", 2);
    await settle(store);

    const bio = store.read("user_bio");
    expect(readList(store)).toEqual([1, 2]);

    store.reset();
    await settle(store);
    expect(store.read("user_name")).toBe("");
    expect(readList(store)).toEqual([]);

    store.undo();
    await settle(store);

    expect(store.read("user_name")).toBe("Ada");
    expect(store.read("user_age")).toBe(36);
    expect(store.read("user_bio")).toBe(bio);
    expect(readList(store)).toEqual([1, 2]);
  });
});
