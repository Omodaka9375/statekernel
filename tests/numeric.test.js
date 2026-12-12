import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StateKernel } from "../src/store.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";

/** @returns {Promise<void>} wait for the command ring to drain + version bump */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 30));
}

describe("numeric + composite fields", () => {
  /** @type {StateKernel} */
  let store;
  beforeEach(() => {
    store = new StateKernel({ workerFactory: createKernelWorker });
  });
  afterEach(() => {
    store.dispose();
  });

  it("f64 price keeps full double precision", async () => {
    await store.ready();
    store.setPrice(123.456789012345);
    await settle();
    expect(store.read("price")).toBe(123.456789012345);
  });

  it("f32 balance rounds to float32 precision", async () => {
    await store.ready();
    store.setBalance(0.1);
    await settle();
    expect(store.read("balance")).toBe(Math.fround(0.1));
    expect(store.read("balance")).not.toBe(0.1);
  });

  it("i32 delta accepts negatives and boundaries", async () => {
    await store.ready();
    store.setDelta(-2147483648);
    await settle();
    expect(store.read("delta")).toBe(-2147483648);
    store.setDelta(2147483647);
    await settle();
    expect(store.read("delta")).toBe(2147483647);
    expect(() => store.setDelta(2147483648)).toThrow(RangeError);
    expect(() => store.setDelta(-2147483649)).toThrow(RangeError);
    expect(() => store.setDelta(1.5)).toThrow(TypeError);
  });

  it("bool active normalizes and rejects non-booleans", async () => {
    await store.ready();
    store.setActive(true);
    await settle();
    expect(store.read("active")).toBe(true);
    store.setActive(false);
    await settle();
    expect(store.read("active")).toBe(false);
    expect(() => /** @type {any} */ (store).setActive(1)).toThrow(TypeError);
  });

  it("setPrice rejects non-finite values", async () => {
    await store.ready();
    expect(() => store.setPrice(Number.NaN)).toThrow(TypeError);
    expect(() => store.setPrice(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => /** @type {any} */ (store).setPrice("9.99")).toThrow(TypeError);
  });

  it("setDate/getDate round-trips Date objects; 0 is null", async () => {
    await store.ready();
    expect(store.getDate()).toBe(null);
    const d = new Date("2026-06-15T08:30:00.000Z");
    store.setDate(d);
    await settle();
    expect(store.getDate()?.getTime()).toBe(d.getTime());
    store.setDate(0);
    await settle();
    expect(store.getDate()).toBe(null);
  });

  it("tags round-trips unicode, many strings and multi-slot payloads", async () => {
    await store.ready();
    const tags = [
      "",
      "a",
      "ünïcodé ✓ 日本語",
      "z".repeat(200),
      "tail",
    ];
    store.setTags(tags);
    await settle();
    expect(store.getTags()).toEqual(tags);
  });

  it("setTags rejects non-strings", async () => {
    await store.ready();
    expect(() => /** @type {any} */ (store).setTags([1, 2])).toThrow(TypeError);
    expect(() => /** @type {any} */ (store).setTags("nope")).toThrow(TypeError);
  });

  it("setJson/getJson stores null, undefined, nested objects and string arrays", async () => {
    await store.ready();
    store.setJson("user_bio", { nested: { list: ["a", "b", null] }, n: 42 });
    await settle();
    expect(store.getJson("user_bio")).toEqual({ nested: { list: ["a", "b", null] }, n: 42 });

    store.setJson("user_bio", null);
    await settle();
    expect(store.getJson("user_bio")).toBe(null);

    store.setJson("user_bio", undefined);
    await settle();
    expect(store.getJson("user_bio")).toBe(undefined);
  });

  it("dynamic f64 fields read back exactly (8-aligned)", async () => {
    await store.ready();
    await store.defineField("big", "f64");
    store.setDynamic("big", 123456789.123456789);
    await settle();
    expect(store.readDynamic("big")).toBe(123456789.123456789);
  });

  it("dynamic bool normalizes to true/false", async () => {
    await store.ready();
    await store.defineField("flag", "bool");
    store.setDynamic("flag", true);
    await settle();
    expect(store.readDynamic("flag")).toBe(true);
    store.setDynamic("flag", false);
    await settle();
    expect(store.readDynamic("flag")).toBe(false);
  });
});
