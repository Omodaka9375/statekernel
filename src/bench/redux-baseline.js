/**
 * Redux Toolkit Baseline Benchmarks
 */

import { configureStore, createSlice } from "@reduxjs/toolkit";
import { usedJSHeapSize } from "./heap.js";

const counterSlice = createSlice({
  name: "counter",
  initialState: { value: 0 },
  reducers: {
    increment: (state) => {
      state.value += 1;
    },
  },
});

/**
 * B1: Selector throughput
 * @param {number} subscriberCount
 * @returns {Promise<number>} Time in ms
 */
async function benchB1(subscriberCount) {
  const store = configureStore({
    reducer: { counter: counterSlice.reducer },
  });

  let callCount = 0;

  // Create subscribers
  for (let i = 0; i < subscriberCount; i++) {
    store.subscribe(() => {
      callCount++;
    });
  }

  // Warm up
  store.dispatch(counterSlice.actions.increment());
  callCount = 0;

  // Measure synchronous dispatch time (redux fires subscribers sync)
  const start = performance.now();
  store.dispatch(counterSlice.actions.increment());
  const end = performance.now();

  return end - start;
}

/**
 * B2: Mutation throughput
 * @param {number} mutationCount
 * @returns {Promise<number>} ops/sec
 */
async function benchB2(mutationCount) {
  const store = configureStore({
    reducer: { counter: counterSlice.reducer },
  });

  const start = performance.now();

  for (let i = 0; i < mutationCount; i++) {
    store.dispatch(counterSlice.actions.increment());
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
  const store = configureStore({
    reducer: { counter: counterSlice.reducer },
  });

  const initialHeap = usedJSHeapSize();

  const intervalMs = 1000 / opsPerSec;
  const ops = Math.floor(durationMs / intervalMs);

  for (let i = 0; i < ops; i++) {
    store.dispatch(counterSlice.actions.increment());
    if (i % 100 === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  await new Promise((r) => setTimeout(r, 500));

  const finalHeap = usedJSHeapSize();

  return Math.max(0, (finalHeap - initialHeap) / 1024);
}

export const runReduxBenchmarks = {
  b1: benchB1,
  b2: benchB2,
  b3: benchB3,
};
