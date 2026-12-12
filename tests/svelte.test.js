import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StateKernel } from "../src/store.js";
import { wasmField, wasmFields } from "../src/svelte/index.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";

/** @type {StateKernel} */
let store;

/** @returns {Promise<void>} wait for the command ring to drain */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

beforeEach(async () => {
  store = new StateKernel({ workerFactory: createKernelWorker });
  await store.ready();
});

afterEach(() => {
  store.dispose();
});

describe("svelte/wasmField", () => {
  it("calls run immediately with the current value (Svelte contract)", () => {
    /** @type {unknown[]} */
    const seen = [];
    const unsub = wasmField(store, "counter").subscribe((v) => seen.push(v));
    unsub();
    expect(seen).toEqual([0]);
  });

  it("scalar field: emits on change, stops after unsubscribe", async () => {
    /** @type {unknown[]} */
    const seen = [];
    const unsub = wasmField(store, "counter").subscribe((v) => seen.push(v));

    store.incrementCounter();
    store.incrementCounter();
    await settle();
    const countBefore = seen.length;
    expect(seen[seen.length - 1]).toBe(2);

    unsub();
    store.incrementCounter();
    await settle();
    expect(seen.length).toBe(countBefore); // no emissions after unsub
  });

  it("slab field (user_bio) emits decoded strings", async () => {
    /** @type {unknown[]} */
    const seen = [];
    const unsub = wasmField(store, "user_bio").subscribe((v) => seen.push(v));
    store.setUserBio("hello slab");
    await settle();
    unsub();
    expect(seen).toEqual(["", "hello slab"]);
  });

  it("float field (price) emits exact f64 values", async () => {
    /** @type {unknown[]} */
    const seen = [];
    const unsub = wasmField(store, "price").subscribe((v) => seen.push(v));
    store.setPrice(123.456789012345);
    await settle();
    unsub();
    expect(seen[seen.length - 1]).toBe(123.456789012345);
  });
});

describe("svelte/wasmFields", () => {
  it("emits the full snapshot on any constituent change", async () => {
    /** @type {Record<string, unknown>[]} */
    const seen = [];
    const unsub = wasmFields(store, ["user_name", "user_age"]).subscribe((v) => seen.push(v));

    store.setUserName("Alice");
    await settle();
    store.setUserAge(30);
    await settle();
    unsub();

    expect(seen[0]).toEqual({ user_name: "", user_age: 0 });
    expect(seen[seen.length - 1]).toEqual({ user_name: "Alice", user_age: 30 });
  });
});
