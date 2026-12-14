/**
 * R3 — JS↔Rust kernel parity suite.
 *
 * The SAME behaviour script runs against both kernels: the JS worker and the
 * Rust/Wasm worker built into rust-kernel/pkg-node. A gap in the Rust port
 * becomes a named failing assertion instead of a silent TODO.
 *
 * The Rust half is skipped (with an explicit message) when pkg-node/ has not
 * been built, so JS-only environments stay green. `pnpm build:pkg-node`
 * produces it.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { StateKernel } from "../src/store.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";
import { HDR, FIELDS } from "../src/schema.js";

const PKG_NODE = resolve(import.meta.dirname, "../rust-kernel/pkg-node/statekernel.js");
const hasRustPkg = existsSync(PKG_NODE);

/** @param {number} [ms] */
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

/**
 * Drain in-flight commands: ring idle AND change log fully consumed.
 * @param {StateKernel} s
 * @param {number} [timeoutMs]
 */
async function settle(s, timeoutMs = 5000) {
  const i32 = new Int32Array(s._sab);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cmdHead = Atomics.load(i32, HDR.CMD_HEAD >> 2);
    const cmdTail = Atomics.load(i32, HDR.CMD_TAIL >> 2);
    const logHead = Atomics.load(i32, HDR.LOG_HEAD >> 2);
    const logTail = Atomics.load(i32, HDR.LOG_TAIL >> 2);
    if (cmdHead === cmdTail && logHead === logTail) return;
    await tick(5);
  }
  throw new Error("settle(): kernel did not drain");
}

/** @param {StateKernel} s @param {string} [field] */
function readList(s, field = "scores") {
  return [.../** @type {readonly number[]} */ (s.read(field))];
}

/**
 * Register the shared behaviour suite under a label. Every test here is kernel-
 * agnostic: it talks only through StateKernel's public API.
 * @param {string} label
 * @param {() => StateKernel} makeStore
 * @param {boolean} enabled
 */
function behaviorSuite(label, makeStore, enabled) {
  /** @type {StateKernel} */
  let store;

  const d = enabled ? describe : describe.skip;
  d(label, () => {
    beforeEach(() => {
      store = makeStore();
    });
    afterEach(() => {
      store.dispose();
    });

    it("boots and reports ready", async () => {
      await store.ready();
      const i32 = new Int32Array(store._sab);
      expect(Atomics.load(i32, HDR.READY >> 2)).toBe(1);
    });

    it("scalar writes round-trip and drive derived permissions", async () => {
      await store.ready();
      store.setUserName("Ada");
      await settle(store);
      expect(store.read("user_name")).toBe("Ada");
      expect(/** @type {number} */ (store.read("permissions")) & 2).toBe(2); // NAMED

      store.setUserAge(25);
      await settle(store);
      expect(store.read("user_age")).toBe(25);
      expect(/** @type {number} */ (store.read("permissions")) & 1).toBe(1); // ADULT

      store.setUserAge(70);
      await settle(store);
      expect(/** @type {number} */ (store.read("permissions")) & 4).toBe(4); // ELDER

      store.incrementCounter();
      store.incrementCounter();
      await settle(store);
      expect(store.read("counter")).toBe(2);
    });

    it("rejects an oversized name without corrupting the field", async () => {
      await store.ready();
      expect(() => store.setUserName("x".repeat(200))).toThrow(RangeError);
      await settle(store);
      expect(store.read("user_name")).toBe("");
    });

    it("slab writes round-trip, including the multi-slot path", async () => {
      await store.ready();
      store.setUserBio("small bio");
      await settle(store);
      expect(store.read("user_bio")).toBe("small bio");

      const big = "b".repeat(400); // > CMD_FIRST_PAYLOAD (112) -> continuations
      store.setUserBio(big);
      await settle(store);
      expect(store.read("user_bio")).toBe(big);
      expect(/** @type {string} */ (store.read("user_bio")).length).toBe(400);
    });

    it("list push/pop/setAt/clear behave", async () => {
      await store.ready();
      for (let i = 0; i < 10; i++) store.listPush("scores", i * 3);
      await settle(store);
      expect(readList(store)).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24, 27]);

      store.listSetAt("scores", 2, 100);
      store.listPop("scores");
      await settle(store);
      expect(readList(store)).toEqual([0, 3, 100, 9, 12, 15, 18, 21, 24]);

      store.listClear("scores");
      await settle(store);
      expect(readList(store)).toEqual([]);
    });

    it("undo reverts scalars, slab and list; redo replays them", async () => {
      await store.ready();
      store.setUserName("first");
      store.setUserAge(30);
      store.setUserBio("bio text");
      store.listPush("scores", 7);
      await settle(store);

      // 4 undos: the whole history drains (records stay retained for redo).
      for (let i = 0; i < 4; i++) store.undo();
      await settle(store);
      expect(store.canUndo()).toBe(false);
      expect(store.canRedo()).toBe(true);
      expect(store.read("user_name")).toBe("");
      expect(store.read("user_age")).toBe(0);
      expect(store.read("user_bio")).toBe("");
      expect(readList(store)).toEqual([]);

      for (let i = 0; i < 4; i++) store.redo();
      await settle(store);
      expect(store.canRedo()).toBe(false);
      expect(store.read("user_name")).toBe("first");
      expect(store.read("user_age")).toBe(30);
      expect(store.read("user_bio")).toBe("bio text");
      expect(readList(store)).toEqual([7]);
    });

    it("reset is undoable and restores variable fields", async () => {
      await store.ready();
      store.setUserName("Ada");
      store.setUserAge(36);
      store.incrementCounter();
      store.setUserBio("mathematician");
      store.listPush("scores", 1);
      await settle(store);

      const bio = store.read("user_bio");
      store.reset();
      await settle(store);
      expect(store.read("user_name")).toBe("");
      expect(store.read("counter")).toBe(0);
      expect(readList(store)).toEqual([]);

      store.undo();
      await settle(store);
      expect(store.read("user_name")).toBe("Ada");
      expect(store.read("user_age")).toBe(36);
      expect(store.read("counter")).toBe(1);
      expect(store.read("user_bio")).toBe(bio);
      expect(readList(store)).toEqual([1]);
    });

    it("dynamic fields: define, write u32/str/slab, read back", async () => {
      await store.ready();
      await store.defineField("level", "u32");
      await store.defineField("nick", "str", 32);
      await store.defineField("blob", "slab", 64);

      store.setDynamic("level", 42);
      store.setDynamicStr("nick", "neo");
      await settle(store);
      expect(store.readDynamic("level")).toBe(42);
      expect(store.readDynamic("nick")).toBe("neo");

      // slab dyn fields go through the multi-slot path
      const big = "z".repeat(200);
      store.setDynamicSlab("blob", big);
      await settle(store);
      expect(store.readDynamic("blob")).toBe(big);

      expect(() => store.setDynamic("nick", 1)).toThrow(TypeError);
      expect(() => store.setDynamic("ghost", 1)).toThrow(TypeError);
      const listed = store.listDynamicFields().map((f) => f.name);
      expect(listed).toEqual(expect.arrayContaining(["level", "nick", "blob"]));
    });

    it("checkpoint groups several mutations into one undo step", async () => {
      await store.ready();

      store.beginCheckpoint();
      store.setUserName("draft");
      store.setUserAge(50);
      store.setUserBio("group bio");
      store.listPush("scores", 9);
      store.endCheckpoint();
      await settle(store);

      // The group is exactly one step.
      expect(store.getUndoDepth().retained).toBe(1);
      store.undo();
      await settle(store);
      expect(store.read("user_name")).toBe("");
      expect(store.read("user_age")).toBe(0);
      expect(store.read("user_bio")).toBe("");
      expect(readList(store)).toEqual([]);

      // Redo replays the group's captured post-state.
      store.redo();
      await settle(store);
      expect(store.read("user_name")).toBe("draft");
      expect(store.read("user_age")).toBe(50);
      expect(store.read("user_bio")).toBe("group bio");
      expect(readList(store)).toEqual([9]);
    });

    it("undo history respects MAX_DEPTH with spill reclamation", async () => {
      await store.ready();
      for (let i = 0; i < 120; i++) store.setUserAge((i % 80) + 1);
      await settle(store);
      expect(store.getUndoDepth().retained).toBe(100);

      // Drain the whole window back to the floor: retained stays 100 (the redo
      // branch is alive), but cursor == floor and the age equals the oldest
      // RETAINED record's pre-state (write i=20's pre was 20, from i=19).
      for (let i = 0; i < 100; i++) store.undo();
      await settle(store);
      expect(store.getUndoDepth().retained).toBe(100);
      const u32 = new Uint32Array(store._sab);
      expect(u32[FIELDS.user_age.offset >> 2]).toBe(20);
    });

    it("numeric types (f32/f64/i32/bool) round-trip and undo/redo", async () => {
      await store.ready();
      store.setPrice(19.99);
      store.setBalance(-3.5);
      store.setDelta(-7);
      store.setActive(true);
      await settle(store);
      expect(store.read("price")).toBeCloseTo(19.99, 10);
      expect(store.read("balance")).toBeCloseTo(-3.5, 5);
      expect(store.read("delta")).toBe(-7);
      expect(store.read("active")).toBe(true);

      for (let i = 0; i < 4; i++) store.undo();
      await settle(store);
      expect(store.read("price")).toBe(0);
      expect(store.read("balance")).toBe(0);
      expect(store.read("delta")).toBe(0);
      expect(store.read("active")).toBe(false);

      for (let i = 0; i < 4; i++) store.redo();
      await settle(store);
      expect(store.read("price")).toBeCloseTo(19.99, 10);
      expect(store.read("delta")).toBe(-7);
      expect(store.read("active")).toBe(true);
    });

    it("reset restores the numeric fields too", async () => {
      await store.ready();
      store.setPrice(99.5);
      store.setDelta(-42);
      store.setActive(true);
      store.setDate(new Date("2026-12-12T10:00:00Z"));
      await settle(store);

      store.reset();
      await settle(store);
      expect(store.read("price")).toBe(0);
      expect(store.read("delta")).toBe(0);
      expect(store.read("active")).toBe(false);
      expect(store.getDate()).toBe(null);

      store.undo();
      await settle(store);
      expect(store.read("price")).toBeCloseTo(99.5, 10);
      expect(store.read("delta")).toBe(-42);
      expect(store.read("active")).toBe(true);
      expect(store.getDate()?.getTime()).toBe(Date.parse("2026-12-12T10:00:00Z"));
    });

    it("string lists (tags) round-trip", async () => {
      await store.ready();
      const tags = ["alpha", "beta gamma", "ünïcodé ✓", "x".repeat(150)];
      store.setTags(tags);
      await settle(store);
      expect(store.getTags()).toEqual(tags);

      store.setTags([]);
      await settle(store);
      expect(store.getTags()).toEqual([]);

      store.undo();
      await settle(store);
      expect(store.getTags()).toEqual(tags);
    });

    it("dynamic numeric fields: f32/f64/i32/bool", async () => {
      await store.ready();
      await store.defineField("ratio", "f32");
      await store.defineField("epoch", "f64");
      await store.defineField("offset", "i32");
      await store.defineField("enabled", "bool");

      store.setDynamic("ratio", 0.25);
      store.setDynamic("epoch", 1765533600000);
      store.setDynamic("offset", -123);
      store.setDynamic("enabled", true);
      await settle(store);

      expect(store.readDynamic("ratio")).toBeCloseTo(0.25, 5);
      expect(store.readDynamic("epoch")).toBe(1765533600000);
      expect(store.readDynamic("offset")).toBe(-123);
      expect(store.readDynamic("enabled")).toBe(true);
    });

    it("reports kernel errors through getErrorCode", async () => {
      await store.ready();
      expect(store.getErrorCode().name).toBe("NONE");
      // LIST_SET_AT out of range -> ERR_LIST_INDEX_RANGE (6), kernel-side.
      store.listPush("scores", 1);
      await settle(store);
      store.listSetAt("scores", 5, 0);
      await settle(store);
      expect(store.getErrorCode().code).toBe(6);
    });
  });
}

behaviorSuite("parity [js]", () => new StateKernel({ workerFactory: createKernelWorker }), true);
behaviorSuite(
  "parity [rust/wasm]",
  () => new StateKernel({ workerFactory: () => createKernelWorker({ kernel: "rust" }) }),
  hasRustPkg,
);

/**
 * Coalescing regression: a merged record's POST must track the LAST write.
 * Regression guard for a kernel bug where `undoRecordSlabPost` left a stale
 * POST block when the newest state was empty - redo after a merged clear
 * replayed the previous write instead of the clear. Runs on both kernels.
 * @param {string} label
 * @param {() => StateKernel} makeStore
 */
function coalesceSuite(label, makeStore) {
  const d = hasRustPkg || label.includes("[js]") ? describe : describe.skip;
  d(label, () => {
    /** @type {StateKernel} */
    let store;

    beforeEach(() => {
      store = makeStore();
    });
    afterEach(() => {
      store.dispose();
    });

    it("merged clear: undo restores the original, redo replays the clear", async () => {
      await store.ready();

      store.setUserBio("hello");
      await settle(store);
      store.setUserBio(""); // merges into the previous record's POST
      await settle(store);

      store.undo();
      await settle(store);
      expect(store.read("user_bio")).toBe("");

      // Redo must replay the CLEAR (empty), not the stale pre-clear value.
      store.redo();
      await settle(store);
      expect(store.read("user_bio")).toBe("");
    });

    it("merged writes: one record, redo ends on the final value", async () => {
      await store.ready();

      store.setUserBio("first");
      await settle(store);
      store.setUserBio("second"); // merges
      await settle(store);
      expect(store.getUndoDepth().retained).toBe(1);

      store.undo();
      await settle(store);
      expect(store.read("user_bio")).toBe("");

      store.redo();
      await settle(store);
      expect(store.read("user_bio")).toBe("second");
    });
  });
}

coalesceSuite(
  "parity coalescing [js]",
  () => new StateKernel({ coalesceUndo: true, workerFactory: createKernelWorker }),
);
coalesceSuite(
  "parity coalescing [rust/wasm]",
  () =>
    new StateKernel({
      coalesceUndo: true,
      workerFactory: () => createKernelWorker({ kernel: "rust" }),
    }),
);

if (!hasRustPkg) {
  describe("parity [rust/wasm]", () => {
    it("skipped: rust-kernel/pkg-node not built (run `pnpm build:pkg-node`)", () => {
      expect(true).toBe(true);
    });
  });
}
