/** Quick sanity probe: store.batch() groups commands into one wake. */
import { StateKernel } from "../src/store.js";
import { createKernelWorker } from "../tests/fixtures/workerAdapter.js";
import { HDR } from "../src/schema.js";

const store = new StateKernel({ undo: false, workerFactory: createKernelWorker });
await store.ready();

const i32 = new Int32Array(store._sab);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fired = 0;
store.subscribe("counter", () => fired++);

// Warm-up
store.incrementCounter();
await sleep(100);

// Batch of 100
const headBefore = Atomics.load(i32, HDR.CMD_HEAD >> 2);
store.batch(() => {
  for (let i = 0; i < 100; i++) store.incrementCounter();
});
const headAfter = Atomics.load(i32, HDR.CMD_HEAD >> 2);
console.log(`head advanced by ${headAfter - headBefore} (expect 100, single publish)`);

await sleep(200);
console.log(`counter = ${store.read("counter")} (expect 101), subscriber fired ${fired}x`);

// Nested batch
store.batch(() => {
  store.incrementCounter();
  store.batch(() => {
    store.incrementCounter();
  });
  store.incrementCounter();
});
await sleep(200);
console.log(`counter = ${store.read("counter")} (expect 104)`);

// Throw inside batch: written commands flushed, error propagates
try {
  store.batch(() => {
    store.incrementCounter();
    throw new Error("boom");
  });
} catch (e) {
  console.log(`threw as expected: ${e.message}`);
}
await sleep(200);
console.log(`counter = ${store.read("counter")} (expect 105)`);
store.dispose();
process.exit(0);
