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

/**
 * B1b: Selective subscribers - 10 fields, mutate 1.
 * Zustand's vanilla store notifies EVERY subscriber on every setState
 * (no per-field selector), so all 10k callbacks fire even though only
 * field f0 changed. This measures the fan-out cost that per-field
 * subscription architectures avoid.
 * @param {number} subscriberCount
 * @returns {number} ms
 */
function benchB1b(subscriberCount) {
  const store = createStore(() => ({
    f0: 0, f1: 0, f2: 0, f3: 0, f4: 0, f5: 0, f6: 0, f7: 0, f8: 0, f9: 0,
  }));

  let callCount = 0;
  for (let i = 0; i < subscriberCount; i++) {
    // Round-robin across 10 fields — but zustand can't tell which slice a
    // subscriber cares about, so ALL of them run on every setState.
    store.subscribe(() => {
      callCount++;
    });
  }

  // Warm up
  store.setState({ f0: 1 });
  callCount = 0;

  // Mutate ONE field; all 10k subscribers still fire.
  const start = performance.now();
  store.setState({ f0: 2 });
  const end = performance.now();

  return end - start;
}

export const runZustandBenchmarks = {
  b1: benchB1,
  b1b: benchB1b,
  b2: benchB2,
  b3: benchB3,
};
