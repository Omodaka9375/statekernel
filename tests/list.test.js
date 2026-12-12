import { describe, it, expect, afterEach, vi } from "vitest";
import { StateKernel } from "../src/store.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";

/** @type {import("../src/store.js").StateKernel} */
let store;

/** @param {ConstructorParameters<typeof import("../src/store.js").StateKernel>[0]} [opts] */
function createTestStore(opts = {}) {
  return new StateKernel({ workerFactory: createKernelWorker, ...opts });
}

afterEach(() => {
  store?.dispose();
});

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

describe("list/basic", () => {
  it("empty list returns []", async () => {
    store = createTestStore();
    await store.ready();
    expect(store.read("scores")).toEqual([]);
  });

  it("push adds elements in order", async () => {
    store = createTestStore();
    await store.ready();
    store.listPush("scores", 10);
    store.listPush("scores", 20);
    store.listPush("scores", 30);
    await tick();
    expect(store.read("scores")).toEqual([10, 20, 30]);
  });

  it("pop removes last element", async () => {
    store = createTestStore();
    await store.ready();
    store.listPush("scores", 1);
    store.listPush("scores", 2);
    store.listPush("scores", 3);
    await tick();
    store.listPop("scores");
    await tick();
    expect(store.read("scores")).toEqual([1, 2]);
  });

  it("setAt replaces element at index", async () => {
    store = createTestStore();
    await store.ready();
    store.listPush("scores", 10);
    store.listPush("scores", 20);
    store.listPush("scores", 30);
    await tick();
    store.listSetAt("scores", 1, 99);
    await tick();
    expect(store.read("scores")).toEqual([10, 99, 30]);
  });

  it("clear empties the list", async () => {
    store = createTestStore();
    await store.ready();
    store.listPush("scores", 1);
    store.listPush("scores", 2);
    await tick();
    store.listClear("scores");
    await tick();
    expect(store.read("scores")).toEqual([]);
  });
});

describe("list/subscription", () => {
  it("subscribers fire on push", async () => {
    store = createTestStore();
    await store.ready();
    const cb = vi.fn();
    store.subscribe("scores", cb);
    store.listPush("scores", 42);
    await tick();
    expect(cb).toHaveBeenCalled();
  });

  it("counter subscribers don't fire on list push", async () => {
    store = createTestStore();
    await store.ready();
    const counterCb = vi.fn();
    store.subscribe("counter", counterCb);
    store.listPush("scores", 1);
    await tick();
    expect(counterCb).not.toHaveBeenCalled();
  });
});

describe("list/growth", () => {
  it("grows capacity automatically", async () => {
    store = createTestStore();
    await store.ready();
    // Push 50 items (exceeds initial capacity of 8)
    for (let i = 0; i < 50; i++) {
      store.listPush("scores", i);
      if (i % 15 === 0) await tick(20);
    }
    await tick(100);
    const result = /** @type {readonly number[]} */ (store.read("scores"));
    expect(result.length).toBe(50);
    expect(result[0]).toBe(0);
    expect(result[49]).toBe(49);
  });
});

describe("list/errors", () => {
  it("throws TypeError for non-list fields", async () => {
    store = createTestStore();
    await store.ready();
    expect(() => store.listPush("counter", 1)).toThrow(TypeError);
  });
});
