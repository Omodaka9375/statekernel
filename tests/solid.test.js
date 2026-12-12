import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRoot, createEffect } from "solid-js";
import { StateKernel } from "../src/store.js";
import { createWasmField, createWasmFields } from "../src/solid/index.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";

/** @type {StateKernel} */
let store;

/** @type {Array<() => void>} */
const disposers = [];

/**
 * Wrap createRoot so the reactive context lives for the whole test and is
 * disposed in afterEach (an immediate dispose would unsubscribe before the
 * mutations under test).
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
function withRoot(fn) {
  let out;
  createRoot((dispose) => {
    disposers.push(dispose);
    out = fn();
  });
  return /** @type {T} */ (out);
}

/** @returns {Promise<void>} wait for the command ring to drain */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

beforeEach(async () => {
  store = new StateKernel({ workerFactory: createKernelWorker });
  await store.ready();
});

afterEach(() => {
  for (const d of disposers.splice(0)) d();
  store.dispose();
});

describe("solid/createWasmField", () => {
  it("scalar field: tracks updates and counts reads (render counts)", async () => {
    let effectRuns = 0;
    let latest;

    withRoot(() => {
      const counter = createWasmField(store, "counter");
      createEffect(() => {
        latest = counter();
        effectRuns++;
      });
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(latest).toBe(0);

    for (let i = 0; i < 3; i++) store.incrementCounter();
    await settle();

    expect(latest).toBe(3);
    // One initial run + one per settled batch, NOT one per mutation.
    expect(effectRuns).toBeGreaterThanOrEqual(2);
    expect(effectRuns).toBeLessThanOrEqual(3);
  });

  it("slab field (user_bio) updates through the signal", async () => {
    let latest;
    withRoot(() => {
      const bio = createWasmField(store, "user_bio");
      createEffect(() => {
        latest = bio();
      });
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(latest).toBe("");

    store.setUserBio("hello slab");
    await settle();
    expect(latest).toBe("hello slab");
  });

  it("float field (price) updates through the signal", async () => {
    let latest;
    withRoot(() => {
      const price = createWasmField(store, "price");
      createEffect(() => {
        latest = price();
      });
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(latest).toBe(0);

    store.setPrice(9.99);
    await settle();
    expect(latest).toBeCloseTo(9.99, 10);
  });

  it("one field's mutation does not re-run another field's effect", async () => {
    let counterRuns = 0;
    let nameRuns = 0;
    withRoot(() => {
      const counter = createWasmField(store, "counter");
      const name = createWasmField(store, "user_name");
      createEffect(() => {
        counter();
        counterRuns++;
      });
      createEffect(() => {
        name();
        nameRuns++;
      });
    });
    await new Promise((r) => setTimeout(r, 5));

    store.setUserName("Alice");
    await settle();

    expect(nameRuns).toBe(2);
    expect(counterRuns).toBe(1);
  });
});

describe("solid/createWasmFields", () => {
  it("multi-field store proxy tracks each field", async () => {
    /** @type {Record<string, any>} */
    let data = {};
    withRoot(() => {
      data = createWasmFields(store, ["user_name", "user_age"]);
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(data.user_name).toBe("");
    expect(data.user_age).toBe(0);

    store.setUserName("Bob");
    store.setUserAge(33);
    await settle();

    expect(data.user_name).toBe("Bob");
    expect(data.user_age).toBe(33);
  });
});
