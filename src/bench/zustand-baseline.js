/**
 * Zustand Baseline Benchmarks
 */

import { createStore } from "zustand/vanilla";
import { usedJSHeapSize } from "./heap.js";

/**
 * B1: Selector throughput
 * @param {number} subscriberCount
 * @returns {Promise<number>} Time in ms
 */
async function benchB1(subscriberCount) {
  const store = createStore(() => ({ counter: 0 }));

  let callCount = 0;

  // Zustand v4's vanilla store has a single-argument subscribe(listener);
  // there is no selector form, so the counter is read from the listener's state.
  for (let i = 0; i < subscriberCount; i++) {
    store.subscribe(() => {
      callCount++;
    });
  }

  // Warm up
  store.setState({ counter: 1 });
  callCount = 0;

  // Measure synchronous dispatch time (zustand fires subscribers sync)
  const start = performance.now();
  store.setState({ counter: 2 });
  const end = performance.now();

  return end - start;
}

/**
 * B2: Mutation throughput
 * @param {number} mutationCount
 * @returns {Promise<number>} ops/sec
 */
async function benchB2(mutationCount) {
  const store = createStore(() => ({ counter: 0 }));

  const start = performance.now();

  for (let i = 0; i < mutationCount; i++) {
    store.setState((state) => ({ counter: state.counter + 1 }));
    if (i % 1000 === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  const end = performance.now();
  const durationSec = (end - start) / 1000;

  return mutationCount / durationSec;
}

/**
 * B3: GC pressure
 * @param {number} durationMs
 * @param {number} opsPerSec
 * @returns {Promise<number>} Heap delta in KB
 */
async function benchB3(durationMs, opsPerSec) {
  const store = createStore(() => ({ counter: 0 }));

  const initialHeap = usedJSHeapSize();

  const intervalMs = 1000 / opsPerSec;
  const ops = Math.floor(durationMs / intervalMs);

  for (let i = 0; i < ops; i++) {
    store.setState((state) => ({ counter: state.counter + 1 }));
    if (i % 100 === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  await new Promise((r) => setTimeout(r, 500));

  const finalHeap = usedJSHeapSize();

  return Math.max(0, (finalHeap - initialHeap) / 1024);
}

export const runZustandBenchmarks = {
  b1: benchB1,
  b2: benchB2,
  b3: benchB3,
};
