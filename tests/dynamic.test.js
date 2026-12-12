import { describe, it, expect, afterEach } from "vitest";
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

describe("dynamic/defineField", () => {
  it("defines a u32 field at runtime", async () => {
    store = createTestStore();
    await store.ready();
    await store.defineField("health", "u32");
    expect(store.readDynamic("health")).toBe(0);
  });

  it("defines multiple fields", async () => {
    store = createTestStore();
    await store.ready();
    await store.defineField("x", "u32");
    await store.defineField("y", "u32");
    await store.defineField("z", "u32");
    expect(store.readDynamic("x")).toBe(0);
    expect(store.readDynamic("y")).toBe(0);
    expect(store.readDynamic("z")).toBe(0);
  });

  it("duplicate definition is ignored", async () => {
    store = createTestStore();
    await store.ready();
    await store.defineField("hp", "u32");
    await store.defineField("hp", "u32"); // should be no-op
    expect(store.readDynamic("hp")).toBe(0);
  });
});

describe("dynamic/setDynamic", () => {
  it("sets and reads a u32 dynamic field", async () => {
    store = createTestStore();
    await store.ready();
    await store.defineField("score", "u32");
    store.setDynamic("score", 42);
    await tick(); // wait for kernel to process SET_DYNAMIC
    expect(store.readDynamic("score")).toBe(42);
  });

  it("throws for undefined field", async () => {
    store = createTestStore();
    await store.ready();
    expect(() => store.readDynamic("nope")).toThrow(TypeError);
    expect(() => store.setDynamic("nope", 1)).toThrow(TypeError);
  });
});

describe("dynamic/subscribeDynamic", () => {
  it("throws for undefined field", async () => {
    store = createTestStore();
    await store.ready();
    expect(() => store.subscribeDynamic("nope", () => {})).toThrow(TypeError);
  });
});
