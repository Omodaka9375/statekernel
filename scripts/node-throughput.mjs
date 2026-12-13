/**
 * Node-side B2-style throughput probe with two phases:
 *  1. burst-drain latency - is the kernel waker/pump healthy? (200-op bursts)
 *  2. sustained throughput - 100k sends, tolerating both backpressure styles
 *
 * Usage: node scripts/node-throughput.mjs [N]
 */
import { StateKernel } from "../src/store.js";
import { createKernelWorker } from "../tests/fixtures/workerAdapter.js";

const N = Number(process.argv[2] ?? 100000);

const store = new StateKernel({ undo: false, workerFactory: createKernelWorker });
await store.ready();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Phase 1: burst drain latency -------------------------------------------
// 200-op bursts fit under the 256-slot ring limit; time how long the kernel
// takes to drain each burst (counter readback).

async function waitDrain(target) {
  // Poll counter; cheap and version-agnostic.
  while (/** @type {number} */ (store.read("counter")) < target) {
    await sleep(1);
  }
}

for (let i = 0; i < 500; i++) store.incrementCounter();
await waitDrain(500);

let burstTotal = 0;
for (let b = 0; b < 20; b++) {
  const base = 500 + b * 200;
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) store.incrementCounter();
  await waitDrain(base + 200);
  burstTotal += performance.now() - t0;
}
console.log(`burst drain: ${(burstTotal / 20).toFixed(2)} ms per 200-op burst (${((burstTotal / 20 / 200) * 1000).toFixed(1)} us/op)`);

// --- Phase 2: sustained throughput -------------------------------------------
const target = /** @type {number} */ (store.read("counter")) + N;
let threw = 0;
const t0 = performance.now();
let sent = 0;
while (sent < N) {
  try {
    store.incrementCounter();
    sent++;
  } catch {
    threw++;
    await sleep(2); // backpressure: yield briefly, then retry
  }
}
const sentAt = performance.now();
await waitDrain(target);
const drained = performance.now();

console.log(`sustained: sent ${N} in ${(sentAt - t0).toFixed(1)} ms -> ${Math.round(N / ((sentAt - t0) / 1000)).toLocaleString()} ops/s`);
console.log(`sustained: drained in ${(drained - t0).toFixed(1)} ms -> ${Math.round(N / ((drained - t0) / 1000)).toLocaleString()} ops/s`);
console.log(`backpressure throws: ${threw}, final counter: ${store.read("counter")} / target ${target}`);
store.dispose();
process.exit(0);
