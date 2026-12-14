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

/**
 * B1b: Selective subscribers - 10 fields, mutate 1.
 * Redux notifies every store.subscribe() listener on every dispatch, so
 * all 10k callbacks fire even though only slice f0 changed.
 * @param {number} subscriberCount
 * @returns {number} ms
 */
function benchB1b(subscriberCount) {
  const slice = createSlice({
    name: "fields",
    initialState: { f0: 0, f1: 0, f2: 0, f3: 0, f4: 0, f5: 0, f6: 0, f7: 0, f8: 0, f9: 0 },
    reducers: {
      setF0: (state, action) => {
        state.f0 = action.payload;
      },
    },
  });
  const store = configureStore({ reducer: { fields: slice.reducer } });

  let callCount = 0;
  for (let i = 0; i < subscriberCount; i++) {
    store.subscribe(() => {
      callCount++;
    });
  }

  // Warm up
  store.dispatch(slice.actions.setF0(1));
  callCount = 0;

  // Mutate ONE field; all 10k listeners still fire.
  const start = performance.now();
  store.dispatch(slice.actions.setF0(2));
  const end = performance.now();

  return end - start;
}

export const runReduxBenchmarks = {
  b1: benchB1,
  b1b: benchB1b,
  b2: benchB2,
  b3: benchB3,
};
