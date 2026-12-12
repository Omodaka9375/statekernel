import { describe, it, expect, afterEach, vi } from "vitest";
import { StateKernel } from "../src/store.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";

/** @type {StateKernel | null} */
let store = null;

/** @param {ConstructorParameters<typeof StateKernel>[0]} [opts] */
function createTestStore(opts = {}) {
  return new StateKernel({ workerFactory: createKernelWorker, ...opts });
}

afterEach(() => {
  if (store) {
    store.dispose();
    store = null;
  }
});

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

describe("persistence/snapshot", () => {
  it("snapshot returns a Uint8Array", async () => {
    store = createTestStore();
    await store.ready();
    const snap = store.snapshot();
    expect(snap).toBeInstanceOf(Uint8Array);
    expect(snap.length).toBeGreaterThan(0);
  });

  it("snapshot captures current state", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserName("Alice");
    store.setUserAge(30);
    store.incrementCounter();
    await tick();

    const snap = store.snapshot();
    // Snapshot is a detached copy - modifying it shouldn't affect store
    snap[0] = 255;
    expect(store.read("user_name")).toBe("Alice");
  });
});

describe("persistence/restore", () => {
  it("restore recovers state from snapshot", async () => {
    store = createTestStore();
    await store.ready();

    // Set some state
    store.setUserName("Bob");
    store.setUserAge(42);
    store.incrementCounter();
    store.incrementCounter();
    await tick();

    // Take snapshot
    const snap = store.snapshot();

    // Modify state
    store.reset();
    await tick();
    expect(store.read("user_name")).toBe("");
    expect(store.read("counter")).toBe(0);

    // Restore
    store.restore(snap);
    await tick();

    expect(store.read("user_name")).toBe("Bob");
    expect(store.read("user_age")).toBe(42);
    expect(store.read("counter")).toBe(2);
  });

  it("restore notifies subscribers via version bump", async () => {
    store = createTestStore();
    await store.ready();

    store.setUserName("Original");
    await tick();

    const snap = store.snapshot();

    store.setUserName("Changed");
    await tick();

    // T2: this test used to set `notified` and never assert it, so it was
    // structurally incapable of failing. restore() notifies synchronously now,
    // so the assertion needs no timer at all.
    const notified = vi.fn();
    store.subscribe("user_name", notified);

    store.restore(snap);

    expect(notified).toHaveBeenCalledTimes(1);
    expect(store.read("user_name")).toBe("Original");
  });
});

describe("persistence/indexeddb", () => {
  it("persist throws in Node (no IndexedDB)", async () => {
    store = createTestStore();
    await store.ready();
    await expect(store.persist()).rejects.toThrow("IndexedDB not available");
  });

  it("hydrate throws in Node (no IndexedDB)", async () => {
    store = createTestStore();
    await store.ready();
    await expect(store.hydrate()).rejects.toThrow("IndexedDB not available");
  });
});
