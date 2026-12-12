import { describe, it, expect, afterEach } from "vitest";
import { makeSab } from "./fixtures/makeSab.js";
import { createKernelWorker, waitForReady } from "./fixtures/workerAdapter.js";
import {
  HDR,
  CMD,
  PERM,
  FIELDS,
  CMD_RING_LEN,
  cmdSlotOffset,
  logSlotOffset,
} from "../src/schema.js";

/** @type {ReturnType<typeof createKernelWorker> | null} */
let worker = null;

afterEach(() => {
  if (worker) {
    worker.terminate();
    worker = null;
  }
});

/**
 * Emit a command to the kernel
 * @param {Int32Array} i32
 * @param {Uint32Array} u32
 * @param {Uint8Array} u8
 * @param {number} opcode
 * @param {((slotOffset: number) => void)} [writer]
 */
function emitCommand(i32, u32, u8, opcode, writer) {
  const head = Atomics.load(i32, HDR.CMD_HEAD >> 2);
  const tail = Atomics.load(i32, HDR.CMD_TAIL >> 2);

  if (head - tail >= CMD_RING_LEN) {
    throw new Error("Command ring full");
  }

  const slotOffset = cmdSlotOffset(head);

  // Zero the slot
  for (let i = 0; i < 128; i++) {
    u8[slotOffset + i] = 0;
  }

  // Write opcode
  u32[slotOffset >> 2] = opcode;

  // Run custom writer if provided
  if (writer) {
    writer(slotOffset);
  }

  // Publish
  Atomics.store(i32, HDR.CMD_HEAD >> 2, head + 1);
  Atomics.store(i32, HDR.CMD_WAKER >> 2, 1);
  Atomics.notify(i32, HDR.CMD_WAKER >> 2, 1);
}

/**
 * Wait for VERSION to increment
 * @param {Int32Array} i32
 * @param {number} minVersion
 * @param {number} [timeout]
 * @returns {Promise<number>}
 */
async function waitForVersion(i32, minVersion, timeout = 500) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const ver = Atomics.load(i32, HDR.VERSION >> 2);
    if (ver >= minVersion) return ver;
    await new Promise((r) => setTimeout(r, 5));
  }
  return Atomics.load(i32, HDR.VERSION >> 2);
}

/**
 * Read change log entries
 * @param {Int32Array} i32
 * @param {Uint32Array} u32
 * @returns {number[]}
 */
function readChangeLog(i32, u32) {
  const head = Atomics.load(i32, HDR.LOG_HEAD >> 2);
  const tail = Atomics.load(i32, HDR.LOG_TAIL >> 2);
  const offsets = [];

  for (let i = tail; i < head; i++) {
    const slotOffset = logSlotOffset(i);
    offsets.push(u32[slotOffset >> 2]);
  }

  // Update tail
  Atomics.store(i32, HDR.LOG_TAIL >> 2, head);

  return offsets;
}

describe("kernel/boot", () => {
  it("sets READY=1 within 100ms after init", async () => {
    const sab = makeSab();
    const i32 = new Int32Array(sab);

    worker = createKernelWorker();
    worker.postMessage({ type: "init", sab });

    const ready = await waitForReady(i32, HDR.READY, 100);
    expect(ready).toBe(true);
  });

  it("increments VERSION on boot", async () => {
    const sab = makeSab();
    const i32 = new Int32Array(sab);

    // VERSION starts at 0
    expect(Atomics.load(i32, HDR.VERSION >> 2)).toBe(0);

    worker = createKernelWorker();
    worker.postMessage({ type: "init", sab });

    await waitForReady(i32, HDR.READY, 100);

    expect(Atomics.load(i32, HDR.VERSION >> 2)).toBeGreaterThanOrEqual(1);
  });
});

describe("kernel/set-user-name", () => {
  it("writes name bytes and sets NAMED permission", async () => {
    const sab = makeSab();
    const i32 = new Int32Array(sab);
    const u32 = new Uint32Array(sab);
    const u8 = new Uint8Array(sab);

    worker = createKernelWorker();
    worker.postMessage({ type: "init", sab });
    await waitForReady(i32, HDR.READY, 100);

    const encoder = new TextEncoder();
    const nameBytes = encoder.encode("Bran");

    const initVersion = Atomics.load(i32, HDR.VERSION >> 2);

    emitCommand(i32, u32, u8, CMD.SET_USER_NAME, (/** @type {number} */ slot) => {
      // arg0 = byte length
      u32[(slot + 4) >> 2] = nameBytes.length;
      // payload at slot + 16
      for (let i = 0; i < nameBytes.length; i++) {
        u8[slot + 16 + i] = nameBytes[i];
      }
    });

    await waitForVersion(i32, initVersion + 1);

    // Read name back
    const decoder = new TextDecoder();
    const nameSlice = u8.slice(
      FIELDS.user_name.offset,
      FIELDS.user_name.offset + 4,
    );
    const name = decoder.decode(nameSlice);
    expect(name).toBe("Bran");

    // Check permissions includes NAMED
    const perms = u32[FIELDS.permissions.offset >> 2];
    expect(perms & PERM.NAMED).toBe(PERM.NAMED);

    // Check change log contains both offsets
    const changes = readChangeLog(i32, u32);
    expect(changes).toContain(FIELDS.user_name.offset);
    expect(changes).toContain(FIELDS.permissions.offset);
  });
});

describe("kernel/set-user-age", () => {
  it("sets age and ADULT permission when >= 18", async () => {
    const sab = makeSab();
    const i32 = new Int32Array(sab);
    const u32 = new Uint32Array(sab);
    const u8 = new Uint8Array(sab);

    worker = createKernelWorker();
    worker.postMessage({ type: "init", sab });
    await waitForReady(i32, HDR.READY, 100);

    const initVersion = Atomics.load(i32, HDR.VERSION >> 2);

    emitCommand(i32, u32, u8, CMD.SET_USER_AGE, (/** @type {number} */ slot) => {
      u32[(slot + 4) >> 2] = 25;
    });

    await waitForVersion(i32, initVersion + 1);

    expect(u32[FIELDS.user_age.offset >> 2]).toBe(25);

    const perms = u32[FIELDS.permissions.offset >> 2];
    expect(perms & PERM.ADULT).toBe(PERM.ADULT);
    expect(perms & PERM.ELDER).toBe(0);
  });

  it("sets ELDER permission when >= 65", async () => {
    const sab = makeSab();
    const i32 = new Int32Array(sab);
    const u32 = new Uint32Array(sab);
    const u8 = new Uint8Array(sab);

    worker = createKernelWorker();
    worker.postMessage({ type: "init", sab });
    await waitForReady(i32, HDR.READY, 100);

    readChangeLog(i32, u32); // Clear initial log

    const initVersion = Atomics.load(i32, HDR.VERSION >> 2);

    emitCommand(i32, u32, u8, CMD.SET_USER_AGE, (/** @type {number} */ slot) => {
      u32[(slot + 4) >> 2] = 70;
    });

    await waitForVersion(i32, initVersion + 1);

    const perms = u32[FIELDS.permissions.offset >> 2];
    expect(perms & PERM.ADULT).toBe(PERM.ADULT);
    expect(perms & PERM.ELDER).toBe(PERM.ELDER);
  });
});

describe("kernel/idempotent-derived", () => {
  it("does not log permissions twice when setting same age", async () => {
    const sab = makeSab();
    const i32 = new Int32Array(sab);
    const u32 = new Uint32Array(sab);
    const u8 = new Uint8Array(sab);

    worker = createKernelWorker();
    worker.postMessage({ type: "init", sab });
    await waitForReady(i32, HDR.READY, 100);

    // First: set age to 25
    let version = Atomics.load(i32, HDR.VERSION >> 2);
    emitCommand(i32, u32, u8, CMD.SET_USER_AGE, (/** @type {number} */ slot) => {
      u32[(slot + 4) >> 2] = 25;
    });
    await waitForVersion(i32, version + 1);
    readChangeLog(i32, u32); // Clear log

    // Second: set same age again
    version = Atomics.load(i32, HDR.VERSION >> 2);
    emitCommand(i32, u32, u8, CMD.SET_USER_AGE, (/** @type {number} */ slot) => {
      u32[(slot + 4) >> 2] = 25;
    });
    await waitForVersion(i32, version + 1);

    const changes = readChangeLog(i32, u32);

    // Should have age offset but NOT permissions (permissions unchanged)
    expect(changes).toContain(FIELDS.user_age.offset);
    expect(changes).not.toContain(FIELDS.permissions.offset);
  });
});

describe("kernel/increment-counter", () => {
  it("increments counter", async () => {
    const sab = makeSab();
    const i32 = new Int32Array(sab);
    const u32 = new Uint32Array(sab);
    const u8 = new Uint8Array(sab);

    worker = createKernelWorker();
    worker.postMessage({ type: "init", sab });
    await waitForReady(i32, HDR.READY, 100);

    let version = Atomics.load(i32, HDR.VERSION >> 2);

    emitCommand(i32, u32, u8, CMD.INCREMENT_COUNTER);
    await waitForVersion(i32, version + 1);
    expect(u32[FIELDS.counter.offset >> 2]).toBe(1);

    version = Atomics.load(i32, HDR.VERSION >> 2);
    emitCommand(i32, u32, u8, CMD.INCREMENT_COUNTER);
    await waitForVersion(i32, version + 1);
    expect(u32[FIELDS.counter.offset >> 2]).toBe(2);
  });
});

describe("kernel/reset", () => {
  it("zeros all fields and recomputes permissions", async () => {
    const sab = makeSab();
    const i32 = new Int32Array(sab);
    const u32 = new Uint32Array(sab);
    const u8 = new Uint8Array(sab);

    worker = createKernelWorker();
    worker.postMessage({ type: "init", sab });
    await waitForReady(i32, HDR.READY, 100);

    // Set some values first
    let version = Atomics.load(i32, HDR.VERSION >> 2);
    emitCommand(i32, u32, u8, CMD.SET_USER_AGE, (/** @type {number} */ slot) => {
      u32[(slot + 4) >> 2] = 30;
    });
    await waitForVersion(i32, version + 1);

    version = Atomics.load(i32, HDR.VERSION >> 2);
    emitCommand(i32, u32, u8, CMD.INCREMENT_COUNTER);
    await waitForVersion(i32, version + 1);

    // Now reset
    version = Atomics.load(i32, HDR.VERSION >> 2);
    emitCommand(i32, u32, u8, CMD.RESET);
    await waitForVersion(i32, version + 1);

    expect(u32[FIELDS.user_age.offset >> 2]).toBe(0);
    expect(u32[FIELDS.counter.offset >> 2]).toBe(0);
    expect(u32[FIELDS.permissions.offset >> 2]).toBe(0);
  });
});
