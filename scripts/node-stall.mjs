/**
 * Exact replica of bench B2's send loop (every-64 ring check, waitForDrain
 * with setTimeout(0) polling, catch -> waitForDrain -> retry), to verify the
 * inline-log-drain fix against the pre-fix collapse (3,896 ops/s).
 *
 * Usage: node scripts/node-stall.mjs [N]
 */
import { StateKernel } from "../src/store.js";
import { createKernelWorker } from "../tests/fixtures/workerAdapter.js";
import { HDR, CMD_RING_LEN } from "../src/schema.js";

const N = Number(process.argv[2] ?? 100000);

const store = new StateKernel({ undo: false, workerFactory: createKernelWorker });
await store.ready();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; i < 500; i++) store.incrementCounter();
await sleep(100);

// @ts-expect-error diagnostic probe reading the semi-public SAB (bench uses it too)
const i32 = new Int32Array(/** @type {SharedArrayBuffer} */ (store._sab));
const HEAD_IDX = HDR.CMD_HEAD >> 2;
const TAIL_IDX = HDR.CMD_TAIL >> 2;
console.log(`ring=${CMD_RING_LEN}`);

const waitForDrain =
  /** @param {number} targetSpace @returns {Promise<void>} */
  (targetSpace) =>
    new Promise((resolve) => {
      const check = () => {
        const head = Atomics.load(i32, HEAD_IDX);
        const tail = Atomics.load(i32, TAIL_IDX);
        if (head - tail <= targetSpace) resolve();
        else setTimeout(check, 0);
      };
      check();
    });

const t0 = performance.now();
let successCount = 0;
let hardWaits = 0;

// Fixed in-flight thresholds (NOT derived from ring size) so this probe
// compares store builds fairly regardless of CMD_RING_LEN.
const NEAR_FULL = 200;
const DRAIN_TO = 100;

for (let i = 0; i < N; i++) {
  if ((i & 63) === 0) {
    const head = Atomics.load(i32, HEAD_IDX);
    const tail = Atomics.load(i32, TAIL_IDX);
    if (head - tail > NEAR_FULL) await waitForDrain(DRAIN_TO);
  }
  try {
    store.incrementCounter();
    successCount++;
  } catch {
    hardWaits++;
    await waitForDrain(DRAIN_TO);
    try {
      store.incrementCounter();
      successCount++;
    } catch {
      /* skip */
    }
  }
}
await waitForDrain(0);
const end = performance.now();
console.log(`B2-style: ${Math.round(successCount / ((end - t0) / 1000)).toLocaleString()} ops/s (success=${successCount}, hardWaits=${hardWaits})`);
store.dispose();
process.exit(0);
