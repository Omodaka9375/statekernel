/**
 * StateKernel Benchmark Suite
 * Compares against Zustand and Redux Toolkit
 */

import { StateKernel } from "../store.js";
import { CMD_RING_LEN } from "../schema.js";
import { usedJSHeapSize, forceGC } from "./heap.js";
import { runZustandBenchmarks } from "./zustand-baseline.js";
import { runReduxBenchmarks } from "./redux-baseline.js";

// ============================================================================
// CONFIGURABLE PARAMETERS
// ============================================================================

const B1_SUBSCRIBER_COUNT = 10000;
const B2_MUTATION_COUNT = 100000;
const B3_DURATION_MS = 10000; // 10s for faster iteration
const B3_OPS_PER_SEC = 1000;
const B3_REPS = 3;

/**
 * Run a B3 variant B3_REPS times and return the MAX over per-rep
 * "peak heap minus baseline" deltas, sampling `usedJSHeapSize` every 50ms
 * inside each repetition's window.
 *
 * Why not a plain end-vs-start delta, median-of-N?
 * - An engine GC inside the window resets `usedJSHeapSize` to its floor, so
 *   the final read collapses to ~0 (two recorded runs each showed a 0 for a
 *   DIFFERENT library). The peak sample still captures the growth that
 *   happened before the GC.
 * - Chrome does not decommit grown pages, so after the first repetition the
 *   heap has permanent headroom: the workload no longer GROWS
 *   `usedJSHeapSize` and later reps read ~0 (observed: 710/0/0 for one
 *   library in a single run). The median would pick the 0; the max picks the
 *   one repetition that actually measured the workload's footprint.
 *
 * A forced `gc()` before each rep (needs --expose-gc) puts the baseline at the
 * floor and makes all reps agree; the max stays correct without the flag.
 *
 * @template {Promise<number>} T
 * @param {() => T} runFn - one full B3 repetition for one library
 * @param {string} label - library name for the console sample log
 * @returns {Promise<number>} max peak-over-baseline KB delta across reps
 */
async function medianB3(runFn, label) {
  if (typeof /** @type {any} */ (globalThis).gc !== "function") {
    console.warn(
      "bench: globalThis.gc() unavailable - relaunch Chrome with " +
        '--js-flags="--expose-gc" for hard B3 numbers (all reps then agree). ' +
        "Without it, the max over reps stands in for the missing baseline reset.",
    );
  }

  /** @type {number[]} */
  const samples = [];
  for (let i = 0; i < B3_REPS; i++) {
    forceGC();
    const baseline = usedJSHeapSize();

    // Sample through the whole window: a mid-window engine GC resets the
    // final read, but the peak retains the growth seen up to that point.
    let peak = baseline;
    const sampler = setInterval(() => {
      const current = usedJSHeapSize();
      if (current > peak) peak = current;
    }, 50);

    try {
      await runFn();
      const finalRead = usedJSHeapSize();
      if (finalRead > peak) peak = finalRead;
    } finally {
      clearInterval(sampler);
    }

    const peakDeltaKB = Math.max(0, (peak - baseline) / 1024);
    samples.push(peakDeltaKB);
    console.log(`bench: B3 rep ${i + 1}/${B3_REPS} [${label}] = ${peakDeltaKB.toFixed(2)} KB (peak-over-baseline)`);
  }
  return Math.max(...samples);
}

// ============================================================================
// STATE
// ============================================================================

/** One benchmark row: ms / ops-per-sec / KB depending on the row. */
export class BenchRow {
  /** @param {number | null} [v] */
  constructor(v = null) {
    /** @type {number | null} */
    this.stateKernel = v;
    /** @type {number | null} */
    this.zustand = v;
    /** @type {number | null} */
    this.redux = v;
  }
}

export const results = {
  b1: new BenchRow(),
  b1b: new BenchRow(),
  b2: new BenchRow(),
  b3: new BenchRow(),
  // So a pasted JSON export carries its own environment (the BENCH.md
  // attribution table previously had a permanent "version not captured" hole).
  ua: typeof navigator !== "undefined" ? navigator.userAgent : "unknown",
};

// ============================================================================
// UI HELPERS
// ============================================================================

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
function mustGet(id) {
  const el = document.getElementById(id);
  if (!el) throw new Error(`bench: missing element "#${id}"`);
  return el;
}

/**
 * @param {string} msg
 * @param {boolean} [running]
 */
function setStatus(msg, running = false) {
  const el = mustGet("status");
  el.textContent = msg;
  el.className = running ? "status running" : "status";
}

function updateTable() {
  /**
   * @param {string} id
   * @param {BenchRow} data
   * @param {string} unit
   * @param {boolean} [lowerIsBetter]
   */
  const updateRow = (id, data, unit, lowerIsBetter = true) => {
    const row = mustGet(id);
    const cells = /** @type {NodeListOf<HTMLTableCellElement>} */ (
      row.querySelectorAll("td")
    );

    const wasm = data.stateKernel;
    const zus = data.zustand;
    const redux = data.redux;

    cells[1].textContent = wasm !== null ? `${wasm.toFixed(2)} ${unit}` : "-";
    cells[2].textContent = zus !== null ? `${zus.toFixed(2)} ${unit}` : "-";
    cells[3].textContent = redux !== null ? `${redux.toFixed(2)} ${unit}` : "-";

    if (wasm !== null && zus !== null && redux !== null) {
      const all = [
        { name: "StateKernel", val: wasm },
        { name: "Zustand", val: zus },
        { name: "Redux", val: redux },
      ];
      all.sort((a, b) => (lowerIsBetter ? a.val - b.val : b.val - a.val));
      cells[4].textContent = all[0].name;
      cells[4].className = "winner";
    }
  };

  updateRow("b1-row", results.b1, "ms", true);
  updateRow("b1b-row", results.b1b, "ms", true);
  updateRow("b2-row", results.b2, "ops/s", false);
  updateRow("b3-row", results.b3, "KB", true);

  mustGet("json-output").textContent = JSON.stringify(results, null, 2);
  console.log("Benchmark Results:", results);
}

// ============================================================================
// STATEKERNEL BENCHMARKS
// ============================================================================

async function benchB1_StateKernel() {
  setStatus("B1: Creating StateKernel store...", true);

  // Disable undo for fair comparison with Zustand/Redux (which have no undo log)
  const store = new StateKernel({ undo: false });
  await store.ready();
  let callCount = 0;
  /** @type {(() => void) | null} */
  let resolveBatch = null;

  // Create N-1 simple subscribers + 1 sentinel that resolves when all fired
  for (let i = 0; i < B1_SUBSCRIBER_COUNT - 1; i++) {
    store.subscribe("counter", () => {
      callCount++;
    });
  }
  // Sentinel as last subscriber - resolves promise when fired
  store.subscribe("counter", () => {
    callCount++;
    resolveBatch?.();
  });

  /** @returns {Promise<void>} */
  const nextBatch = () =>
    new Promise((/** @type {(v: void) => void} */ r) => {
      resolveBatch = () => r();
    });

  // Warm up
  const warmup = nextBatch();
  store.incrementCounter();
  await warmup;
  resolveBatch = null;
  callCount = 0;

  // Measure: time from mutation to last callback firing.
  // COMPARABILITY NOTE: this deliberately includes StateKernel's async worker
  // round-trip, while Zustand/Redux notify synchronously inside dispatch. B1
  // therefore answers "how long until all 10k subscribers have the new value",
  // which is the user-visible latency of each architecture - for StateKernel
  // that is dominated by the IPC hop, which is the cost being measured.
  const start = performance.now();
  const done = nextBatch();
  store.incrementCounter();
  await done;
  const end = performance.now();

  store.dispose();

  return end - start;
}

/**
 * B1b: Selective subscribers — 10 fields, 10k subscribers spread evenly,
 * mutate ONE field. StateKernel notifies only the 1k subscribers of the
 * mutated field; Zustand/Redux notify all 10k regardless. This is the
 * architectural scenario B1 cannot show.
 * @returns {Promise<number>} ms from mutation to the last fired callback
 *   of the MUTATED field
 */
async function benchB1b_StateKernel() {
  setStatus("B1b: Selective subscribers (10 fields)...", true);

  const store = new StateKernel({ undo: false });
  await store.ready();

  // 10 mutable fields; counter is the one we mutate.
  const fields = [
    "user_id", "user_name", "user_age", "counter", "permissions",
    "balance", "delta", "active", "price", "last_seen",
  ];
  const perField = B1_SUBSCRIBER_COUNT / fields.length; // 1000 each

  let callCount = 0;
  /** @type {(() => void) | null} */
  let resolveBatch = null;
  for (const f of fields) {
    const isCounter = f === "counter";
    const n = isCounter ? perField - 1 : perField;
    for (let i = 0; i < n; i++) {
      store.subscribe(f, () => {
        callCount++;
      });
    }
    if (isCounter) {
      // Sentinel as the LAST counter subscriber.
      store.subscribe(f, () => {
        callCount++;
        resolveBatch?.();
      });
    }
  }

  /** @returns {Promise<void>} */
  const nextBatch = () =>
    new Promise((/** @type {(v: void) => void} */ r) => {
      resolveBatch = () => r();
    });

  // Warm up
  const warmup = nextBatch();
  store.incrementCounter();
  await warmup;
  resolveBatch = null;
  callCount = 0;

  // Mutate ONE field; only its 1k subscribers (plus sentinel) fire.
  const start = performance.now();
  const done = nextBatch();
  store.incrementCounter();
  await done;
  const end = performance.now();

  if (callCount !== perField) {
    console.warn(`bench B1b: expected ${perField} callbacks, got ${callCount}`);
  }

  store.dispose();

  return end - start;
}

async function benchB2_StateKernel() {
  setStatus('B2: Mutation throughput test...', true);

  const store = new StateKernel({ undo: false });
  await store.ready();

  const i32 = new Int32Array(store._sab);
  const HEAD_IDX = 0; // HDR.CMD_HEAD >> 2
  const TAIL_IDX = 1; // HDR.CMD_TAIL >> 2

  // Wait for kernel to drain the ring before sending more.
  // MessageChannel macrotask, NOT setTimeout: Chrome clamps chained
  // setTimeout(0) calls to 4ms after 5 levels, which throttled this very
  // poll and made StateKernel's B2 numbers 16x more yield-bound than the
  // Zustand/Redux loops (which yield only once per 1000 ops).
  // MessageChannel yields a macrotask with no timer clamp and no timer
  // allocation, so the yield cost matches what the baselines pay.
  const drainChan = new MessageChannel();
  /**
   * @param {number} targetSpace
   * @returns {Promise<void>}
   */
  const waitForDrain = (targetSpace, timeoutMs = 5000) =>
    new Promise((/** @type {(v: void) => void} */ resolve) => {
      const deadline = performance.now() + timeoutMs;
      const check = () => {
        const head = Atomics.load(i32, HEAD_IDX);
        const tail = Atomics.load(i32, TAIL_IDX);
        if (head - tail <= targetSpace || performance.now() > deadline) {
          // Deadline hit: give up rather than deadlock on a wedged kernel.
          resolve();
        } else {
          drainChan.port1.onmessage = check;
          drainChan.port2.postMessage(0);
        }
      };
      check();
    });

  const RING_NEAR_FULL = CMD_RING_LEN - 256; // wait when <256 free slots
  const RING_DRAIN_TARGET = 256; // resume when >=256 free slots

  const start = performance.now();
  let successCount = 0;

  // Send all mutations, waiting only when ring is near-full
  for (let i = 0; i < B2_MUTATION_COUNT; i++) {
    // Check ring space every 64 ops - cheap check, avoids exceptions
    if ((i & 63) === 0) {
      const head = Atomics.load(i32, HEAD_IDX);
      const tail = Atomics.load(i32, TAIL_IDX);
      // If ring more than 75% full, wait for it to drain to 25%
      if (head - tail > RING_NEAR_FULL) {
        await waitForDrain(RING_DRAIN_TARGET);
      }
    }

    try {
      store.incrementCounter();
      successCount++;
    } catch {
      // Hard backpressure - wait for drain
      await waitForDrain(RING_DRAIN_TARGET);
      try {
        store.incrementCounter();
        successCount++;
      } catch {
        // Skip
      }
    }
  }

  // Wait for full drain at end
  await waitForDrain(0);

  const end = performance.now();
  const durationSec = (end - start) / 1000;
  const opsPerSec = successCount / durationSec;

  store.dispose();

  return opsPerSec;
}

async function benchB3_StateKernel() {
  setStatus('B3: GC pressure test...', true);

  const store = new StateKernel({ undo: false });
  await store.ready();

  const initialHeap = usedJSHeapSize();

  const totalOps = Math.floor((B3_DURATION_MS / 1000) * B3_OPS_PER_SEC);
  const batchSize = 100; // Larger batches with 256-slot ring

  for (let i = 0; i < totalOps; i++) {
    try {
      store.incrementCounter();
    } catch {
      // Backpressure - wait for kernel to drain
      await new Promise((r) => setTimeout(r, 5));
      try {
        store.incrementCounter();
      } catch {
        // Skip
      }
    }

    // Yield every batch to let kernel process
    if (i % batchSize === 0) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  await new Promise((r) => setTimeout(r, 500));

  const finalHeap = usedJSHeapSize();
  const deltaKB = (finalHeap - initialHeap) / 1024;

  store.dispose();

  return Math.max(0, deltaKB);
}

// ============================================================================
// RUNNER
// ============================================================================

async function runAllBenchmarks() {
  const buttons = document.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));

  try {
    // B1
    setStatus("Running B1: Selector throughput...", true);
    results.b1.stateKernel = await benchB1_StateKernel();
    results.b1.zustand = await runZustandBenchmarks.b1(B1_SUBSCRIBER_COUNT);
    results.b1.redux = await runReduxBenchmarks.b1(B1_SUBSCRIBER_COUNT);
    updateTable();

    // B1b
    setStatus("Running B1b: Selective subscribers...", true);
    results.b1b.stateKernel = await benchB1b_StateKernel();
    results.b1b.zustand = await runZustandBenchmarks.b1b(B1_SUBSCRIBER_COUNT);
    results.b1b.redux = await runReduxBenchmarks.b1b(B1_SUBSCRIBER_COUNT);
    updateTable();

    // B2
    setStatus("Running B2: Mutation throughput...", true);
    results.b2.stateKernel = await benchB2_StateKernel();
    results.b2.zustand = await runZustandBenchmarks.b2(B2_MUTATION_COUNT);
    results.b2.redux = await runReduxBenchmarks.b2(B2_MUTATION_COUNT);
    updateTable();

    // B3
    setStatus(
      `Running B3: GC pressure (median of ${B3_REPS} reps, ~${(B3_DURATION_MS * B3_REPS * 3) / 1000}s total)...`,
      true,
    );
    results.b3.stateKernel = await medianB3(
      () => benchB3_StateKernel(),
      "StateKernel",
    );
    results.b3.zustand = await medianB3(
      () => runZustandBenchmarks.b3(B3_DURATION_MS, B3_OPS_PER_SEC),
      "Zustand",
    );
    results.b3.redux = await medianB3(
      () => runReduxBenchmarks.b3(B3_DURATION_MS, B3_OPS_PER_SEC),
      "Redux",
    );
    updateTable();

    setStatus("Benchmarks complete!");
  } catch (err) {
    setStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(err);
  }

  buttons.forEach((b) => (b.disabled = false));
}

// ============================================================================
// EVENT HANDLERS
// ============================================================================

document.getElementById("run-all")?.addEventListener("click", runAllBenchmarks);

document.getElementById("run-b1")?.addEventListener("click", async () => {
  const buttons = document.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  try {
    setStatus("Running B1...", true);
    results.b1.stateKernel = await benchB1_StateKernel();
    results.b1.zustand = await runZustandBenchmarks.b1(B1_SUBSCRIBER_COUNT);
    results.b1.redux = await runReduxBenchmarks.b1(B1_SUBSCRIBER_COUNT);
    updateTable();
    setStatus("B1 complete!");
  } catch (err) {
    setStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(err);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
});

document.getElementById("run-b1b")?.addEventListener("click", async () => {
  const buttons = document.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  try {
    setStatus("Running B1b...", true);
    results.b1b.stateKernel = await benchB1b_StateKernel();
    results.b1b.zustand = await runZustandBenchmarks.b1b(B1_SUBSCRIBER_COUNT);
    results.b1b.redux = await runReduxBenchmarks.b1b(B1_SUBSCRIBER_COUNT);
    updateTable();
    setStatus("B1b complete!");
  } catch (err) {
    setStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(err);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
});

document.getElementById("run-b2")?.addEventListener("click", async () => {
  const buttons = document.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  try {
    setStatus("Running B2...", true);
    results.b2.stateKernel = await benchB2_StateKernel();
    results.b2.zustand = await runZustandBenchmarks.b2(B2_MUTATION_COUNT);
    results.b2.redux = await runReduxBenchmarks.b2(B2_MUTATION_COUNT);
    updateTable();
    setStatus("B2 complete!");
  } catch (err) {
    setStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(err);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
});

document.getElementById("run-b3")?.addEventListener("click", async () => {
  const buttons = document.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  try {
    setStatus(
      `Running B3: GC pressure (median of ${B3_REPS} reps, ~${(B3_DURATION_MS * B3_REPS * 3) / 1000}s total)...`,
      true,
    );
    results.b3.stateKernel = await medianB3(
      () => benchB3_StateKernel(),
      "StateKernel",
    );
    results.b3.zustand = await medianB3(
      () => runZustandBenchmarks.b3(B3_DURATION_MS, B3_OPS_PER_SEC),
      "Zustand",
    );
    results.b3.redux = await medianB3(
      () => runReduxBenchmarks.b3(B3_DURATION_MS, B3_OPS_PER_SEC),
      "Redux",
    );
    updateTable();
    setStatus("B3 complete!");
  } catch (err) {
    setStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(err);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
});
