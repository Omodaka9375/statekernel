/**
 * Node-side micro-probe for the wake path:
 *  - wake latency: 1 op to a PARKED kernel, timed via tight counter-poll
 *  - kernel processing rate: 200-op burst drain, timed via tight counter-poll
 * (No setTimeout inside the measured sections - the earlier probe's 1ms
 * polling granularity poisoned the burst number.)
 *
 * Usage: node scripts/node-latency.mjs
 */
import { StateKernel } from "../src/store.js";
import { createKernelWorker } from "../tests/fixtures/workerAdapter.js";

const store = new StateKernel({ undo: false, workerFactory: createKernelWorker });
await store.ready();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Drain warmup.
for (let i = 0; i < 100; i++) store.incrementCounter();
await sleep(100);

// --- wake latency: kernel is parked after the idle ---
const wakeSamples = [];
for (let i = 0; i < 200; i++) {
  const before = /** @type {number} */ (store.read("counter"));
  const t0 = performance.now();
  store.incrementCounter();
  let spins = 0;
  while (/** @type {number} */ (store.read("counter")) === before) {
    if (++spins > 2e8) break;
  }
  wakeSamples.push(performance.now() - t0);
  await sleep(2); // let it park again
}
wakeSamples.sort((a, b) => a - b);
console.log(
  `wake latency (parked): median ${wakeSamples[Math.floor(wakeSamples.length / 2)].toFixed(3)} ms, ` +
    `p90 ${wakeSamples[Math.floor(wakeSamples.length * 0.9)].toFixed(3)} ms`,
);

// --- kernel processing rate: 200-op burst, counter-poll until drained ---
const burstTimes = [];
let lastCounter = /** @type {number} */ (store.read("counter"));
for (let b = 0; b < 20; b++) {
  await sleep(5); // let it park
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) store.incrementCounter();
  const target = lastCounter + 200;
  let spins = 0;
  while (/** @type {number} */ (store.read("counter")) < target) {
    if (++spins > 5e8) break;
  }
  burstTimes.push(performance.now() - t0);
  lastCounter = target;
}
burstTimes.sort((a, b) => a - b);
const med = burstTimes[Math.floor(burstTimes.length / 2)];
console.log(
  `200-op burst (counter-poll): median ${med.toFixed(3)} ms -> ${(200 / med).toFixed(0)} ops/s effective`,
);
store.dispose();
process.exit(0);
