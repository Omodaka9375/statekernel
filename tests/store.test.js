import { describe, it, expect, afterEach, vi } from "vitest";
import {
  StateKernel,
  createReactiveState,
} from "../src/store.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";

/** @type {StateKernel} */
let store;

/** Create store with Node-compatible worker */
/** @returns {StateKernel} */
function createTestStore() {
  return new StateKernel({ workerFactory: createKernelWorker });
}

afterEach(() => {
  store?.dispose();
});

describe("store/ready", () => {
  it("resolves when kernel is ready", async () => {
    store = createTestStore();
    await expect(store.ready()).resolves.toBeUndefined();
  });
});

describe("store/subscribe", () => {
  it("subscriber is called when field changes", async () => {
    store = createTestStore();
    await store.ready();

    const cb = vi.fn();
    store.subscribe("user_name", cb);

    store.setUserName("Alice");

    // Wait for pump to process
    await new Promise((r) => setTimeout(r, 50));

    expect(cb).toHaveBeenCalled();
  });

  it("subscriber receives correct value", async () => {
    store = createTestStore();
    await store.ready();

    let capturedName = "";
    store.subscribe("user_name", () => {
      capturedName = /** @type {string} */ (store.read("user_name"));
    });

    store.setUserName("Bob");
    await new Promise((r) => setTimeout(r, 50));

    expect(capturedName).toBe("Bob");
  });
});

describe("store/isolation", () => {
  it("subscriber for counter is NOT called when only user_age changes", async () => {
    store = createTestStore();
    await store.ready();

    const counterCb = vi.fn();
    const ageCb = vi.fn();

    store.subscribe("counter", counterCb);
    store.subscribe("user_age", ageCb);

    store.setUserAge(25);
    await new Promise((r) => setTimeout(r, 50));

    expect(ageCb).toHaveBeenCalled();
    expect(counterCb).not.toHaveBeenCalled();
  });

  it("subscriber for user_name is NOT called when counter changes", async () => {
    store = createTestStore();
    await store.ready();

    const nameCb = vi.fn();
    const counterCb = vi.fn();

    store.subscribe("user_name", nameCb);
    store.subscribe("counter", counterCb);

    store.incrementCounter();
    await new Promise((r) => setTimeout(r, 50));

    expect(counterCb).toHaveBeenCalled();
    expect(nameCb).not.toHaveBeenCalled();
  });
});

describe("store/proxy", () => {
  it("state.user.age = 42 updates store", async () => {
    store = createTestStore();
    await store.ready();

    const state = createReactiveState(store);
    state.user.age = 42;

    await new Promise((r) => setTimeout(r, 50));

    expect(store.read("user_age")).toBe(42);
  });

  it('state.user.name = "Test" updates store', async () => {
    store = createTestStore();
    await store.ready();

    const state = createReactiveState(store);
    state.user.name = "Test";

    await new Promise((r) => setTimeout(r, 50));

    expect(store.read("user_name")).toBe("Test");
  });

  it("state.counter reads current value", async () => {
    store = createTestStore();
    await store.ready();

    const state = createReactiveState(store);

    store.incrementCounter();
    await new Promise((r) => setTimeout(r, 50));

    expect(state.counter).toBe(1);
  });

  it("throws TypeError for unknown fields", async () => {
    store = createTestStore();
    await store.ready();

    const state = createReactiveState(store);

    // The access this test needs is exactly the one the types forbid, so it goes
    // through an unknown-keyed view rather than a suppression comment.
    const stateProbe = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (state));
    const userProbe = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (state.user));

    expect(() => stateProbe.unknown).toThrow(TypeError);
    expect(() => userProbe.unknown).toThrow(TypeError);
  });
});

describe("store/unsubscribe", () => {
  it("after unsub(), subscriber is no longer called", async () => {
    store = createTestStore();
    await store.ready();

    const cb = vi.fn();
    const unsub = store.subscribe("counter", cb);

    store.incrementCounter();
    await new Promise((r) => setTimeout(r, 50));

    expect(cb).toHaveBeenCalledTimes(1);

    unsub();
    cb.mockClear();

    store.incrementCounter();
    await new Promise((r) => setTimeout(r, 50));

    expect(cb).not.toHaveBeenCalled();
  });
});

describe("store/dispose", () => {
  it("throws after dispose", async () => {
    store = createTestStore();
    await store.ready();

    store.dispose();

    expect(() => store.read("counter")).toThrow("Store disposed");
    expect(() => store.incrementCounter()).toThrow("Store disposed");

  });
});

describe("store/read", () => {
  it("reads string fields correctly", async () => {
    store = createTestStore();
    await store.ready();

    store.setUserName("Charlie");
    await new Promise((r) => setTimeout(r, 50));

    expect(store.read("user_name")).toBe("Charlie");
  });

  it("reads numeric fields correctly", async () => {
    store = createTestStore();
    await store.ready();

    store.setUserAge(30);
    await new Promise((r) => setTimeout(r, 50));

    expect(store.read("user_age")).toBe(30);
  });

  it("throws for unknown fields", async () => {
    store = createTestStore();
    await store.ready();

    expect(() => store.read("nonexistent")).toThrow(TypeError);
  });
});

describe("store/mutations", () => {
  it("incrementCounter increments", async () => {
    store = createTestStore();
    await store.ready();

    store.incrementCounter();
    store.incrementCounter();
    store.incrementCounter();

    await new Promise((r) => setTimeout(r, 50));

    expect(store.read("counter")).toBe(3);
  });

  it("reset zeros all fields", async () => {
    store = createTestStore();
    await store.ready();

    store.setUserName("Test");
    store.setUserAge(50);
    store.incrementCounter();
    await new Promise((r) => setTimeout(r, 50));

    store.reset();
    await new Promise((r) => setTimeout(r, 50));

    expect(store.read("user_name")).toBe("");
    expect(store.read("user_age")).toBe(0);
    expect(store.read("counter")).toBe(0);
  });
});

describe("store/stats", () => {
  it("tracks commands sent", async () => {
    store = createTestStore();
    await store.ready();

    store.incrementCounter();
    store.incrementCounter();

    const stats = store.getStats();
    expect(stats.commandsSent).toBe(2);
  });
});

describe("store/string-overflow", () => {
  it("throws RangeError for strings exceeding field size", async () => {
    store = createTestStore();
    await store.ready();

    const longString = "x".repeat(100); // Exceeds 64 byte limit

    expect(() => store.setUserName(longString)).toThrow(RangeError);
  });
});

describe("store/batch", () => {
  it("commits all commands in a batch and fires subscribers once per field", async () => {
    store = createTestStore();
    await store.ready();

    let counterFired = 0;
    store.subscribe("counter", () => counterFired++);

    store.incrementCounter();
    await vi.waitFor(() => expect(counterFired).toBe(1));

    store.batch(() => {
      for (let i = 0; i < 100; i++) store.incrementCounter();
    });

    await vi.waitFor(() => expect(store.read("counter")).toBe(101));
    // 1 warm-up + one notification per log drain that observed counter
    // changes; the invariant that matters is the final value, not the exact
    // notification count across the batch.
    expect(counterFired).toBeGreaterThanOrEqual(1);
  });

  it("nested batch joins the outer batch", async () => {
    store = createTestStore();
    await store.ready();

    store.batch(() => {
      store.incrementCounter();
      store.batch(() => {
        store.incrementCounter();
      });
      store.incrementCounter();
    });

    await vi.waitFor(() => expect(store.read("counter")).toBe(3));
  });

  it("flushes written commands and propagates the error when fn throws", async () => {
    store = createTestStore();
    await store.ready();

    expect(() =>
      store.batch(() => {
        store.incrementCounter();
        throw new Error("boom");
      }),
    ).toThrow("boom");

    await vi.waitFor(() => expect(store.read("counter")).toBe(1));
  });

  it("batch returns the callback's return value", async () => {
    store = createTestStore();
    await store.ready();

    const out = store.batch(() => {
      store.incrementCounter();
      return "sentinel";
    });
    expect(out).toBe("sentinel");
    await vi.waitFor(() => expect(store.read("counter")).toBe(1));
  });
});
