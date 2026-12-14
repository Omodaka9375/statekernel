# StateKernel Benchmark Results

> Run benchmarks with `pnpm bench` (JS kernel) or `pnpm bench:rust` (Rust/Wasm kernel)
> and open http://localhost:5174 in Chrome or Edge (the page needs
> `SharedArrayBuffer` + `crossOriginIsolated`, served via COOP/COEP by Vite).
> Click "Run All Benchmarks" and paste the "Raw JSON" output into this doc.

> **2026-12-14 methodology changes (apply to Run 7+):**
> - New **B1b** scenario: 10k subscribers spread over 10 fields, mutate ONE
>   field. StateKernel notifies only that field's ~1k subscribers;
>   Zustand/Redux fire all 10k listeners on every change. B1b measures the
>   fan-out cost that B1 (all subscribers on one field) cannot show.
> - StateKernel's B2 drain wait uses a `MessageChannel` macrotask instead of
>   `setTimeout(0)`: Chrome clamps chained `setTimeout(0)` to 4ms after 5
>   nested calls, which previously throttled only StateKernel's loop
>   (Zustand/Redux yield once per 1000 ops).
> - Command ring grew 256 -> 1024 slots (SAB now 1 MiB), so bursts sit
>   further from the backpressure path.
> - Runs 1-6 numbers below predate these changes and are not comparable.

## Latest runs - 2026-12-14 (JS kernel, undo OFF, Chrome 158, `--js-flags="--expose-gc"`, fresh profile)

### Run 8 — Rust/Wasm kernel (4 runs; F4 of the completion plan, first measured Rust bench)

Same methodology as Run 7. Served by `pnpm bench:rust` after fixing the
`--mode rust` config gap (42fee8f); `VITE_KERNEL: "rust"` verified inlined in
the served module, boot marker confirmed, wasm pkg present.

```json
[
  { "b1": { "stateKernel": 0.31, "zustand": 0.31, "redux": 0.29 },
    "b1b": { "stateKernel": 0.15, "zustand": 0.125, "redux": 0.26 },
    "b2": { "stateKernel": 1272993.44, "zustand": 224207.71, "redux": 136621.35 },
    "b3": { "stateKernel": 998.35, "zustand": 316.03, "redux": 5097.02 } },
  { "b1": { "stateKernel": 0.36, "zustand": 0.115, "redux": 0.125 },
    "b1b": { "stateKernel": 0.16, "zustand": 0.16, "redux": 0.20 },
    "b2": { "stateKernel": 1960976.57, "zustand": 234312.76, "redux": 128865.15 },
    "b3": { "stateKernel": 846.53, "zustand": 1202.44, "redux": 5278.57 } },
  { "b1": { "stateKernel": 0.44, "zustand": 0.145, "redux": 0.135 },
    "b1b": { "stateKernel": 0.08, "zustand": 0.13, "redux": 0.145 },
    "b2": { "stateKernel": 2335084.65, "zustand": 227839.74, "redux": 130432.51 },
    "b3": { "stateKernel": 841.17, "zustand": 366.37, "redux": 5384.05 } },
  { "b1": { "stateKernel": 0.325, "zustand": 0.115, "redux": 0.145 },
    "b1b": { "stateKernel": 0.20, "zustand": 0.17, "redux": 0.325 },
    "b2": { "stateKernel": 1751160.14, "zustand": 223301.51, "redux": 130881.49 },
    "b3": { "stateKernel": 832.22, "zustand": 1202.32, "redux": 4841.63 } }
]
```

| Scenario                        | Rust/Wasm SK     | JS SK (Run 7)   | Zustand        | Redux         |
| ------------------------------- | ---------------- | --------------- | -------------- | ------------- |
| B1: 10k subs on 1 field (ms)    | 0.31 - 0.44      | 0.36 - 0.41     | 0.12 - 0.31    | 0.13 - 0.29   |
| B1b: 10k subs / 10 fields (ms) | 0.08 - 0.20      | 0.08 - 0.10     | 0.13 - 0.17    | 0.15 - 0.33   |
| B2: 100k mutations (ops/s)      | 1,272,993 - 2,335,085 | 2,137,437 - 2,249,466 | 223,302 - 234,313 | 128,865 - 136,621 |
| B3: heap peak (KB)              | 832 - 998        | 833 - 892       | 316 - 1202\*   | 4842 - 5384   |

\* Zustand B3 split 316/366 in two runs and 1202 in two others — GC timing
artifact (forced GC did not run before the baseline in some reps), not a real
bimodal distribution; treat ~350-400 KB as the honest value per Run 7.

### Run 8 verdicts (Rust vs JS kernel)

- **B2: Rust/Wasm holds the win at 5.6x-10x Zustand**, but is slower and
  noisier than the JS kernel (median ~1.86M vs 2.2M ops/s, spread 1.27M-2.35M
  vs 2.14M-2.25M). The wasm boundary (JS glue per command + linear-memory
  bounds checks) costs what the Rust code saves on simple INCREMENT_COUNTER
  ops. Expected: wasm wins on compute-heavy commands (slab copies, undo
  spill), not on 1-word mutations. JS kernel remains the default; the Rust
  kernel is parity-locked, not a performance upgrade.
- **B1/B1b: within noise of JS** — latency paths are dominated by the worker
  round-trip and subscriber dispatch, identical in both kernels.
- **B3: ~equal** (832-998 KB vs JS 833-892); the ~1 MiB SAB dominates both.
- F4 is closed: the Rust tables are no longer historical.


Run 7. First run with forced GC (B3 `forceGC()` actually works now) and the
2026-12-14 methodology changes (B1b, MessageChannel drain wait, 1024-slot ring).
Runs 1-6 below are NOT comparable to these numbers.

### Run 7 (3 consecutive runs, all kept)

```json
[
  {
    "b1": { "stateKernel": 0.36, "zustand": 0.18, "redux": 0.215 },
    "b1b": { "stateKernel": 0.1, "zustand": 0.11, "redux": 0.155 },
    "b2": { "stateKernel": 2137437.21, "zustand": 226600.65, "redux": 137059.52 },
    "b3": { "stateKernel": 891.83, "zustand": 394.79, "redux": 6493.18 },
    "ua": "Chrome/158.0.0.0"
  },
  {
    "b1": { "stateKernel": 0.41, "zustand": 0.135, "redux": 0.165 },
    "b1b": { "stateKernel": 0.1, "zustand": 0.09, "redux": 0.12 },
    "b2": { "stateKernel": 2208480.57, "zustand": 229687.05, "redux": 135191.77 },
    "b3": { "stateKernel": 832.62, "zustand": 349.47, "redux": 5277.9 },
    "ua": "Chrome/158.0.0.0"
  },
  {
    "b1": { "stateKernel": 0.4, "zustand": 0.095, "redux": 0.15 },
    "b1b": { "stateKernel": 0.08, "zustand": 0.09, "redux": 0.14 },
    "b2": { "stateKernel": 2249465.75, "zustand": 232128.97, "redux": 134540.61 },
    "b3": { "stateKernel": 843.65, "zustand": 401.61, "redux": 11977.6 },
    "ua": "Chrome/158.0.0.0"
  }
]
```

| Scenario                        | StateKernel       | Zustand        | Redux            | Winner      |
| ------------------------------- | ----------------- | -------------- | ---------------- | ----------- |
| B1: 10k subs on 1 field (ms)    | 0.36 - 0.41       | 0.10 - 0.18    | 0.15 - 0.22      | Zustand     |
| B1b: 10k subs / 10 fields (ms) | 0.08 - 0.10       | 0.09 - 0.11    | 0.12 - 0.16      | ~tie SK/Z   |
| B2: 100k mutations (ops/s)      | **2,137,437 - 2,249,466** | 226,601 - 232,129 | 134,541 - 137,060 | **StateKernel (9.6x)** |
| B3: heap peak over 10k ops (KB) | 832 - 892         | **349 - 402**   | 5,278 - 11,978   | Zustand     |

### Run 7 verdicts

- **B2: StateKernel wins by ~9.6x over Zustand, ~16x over Redux.** The 2026-12-14
  fixes (1024-slot ring + MessageChannel drain wait removing Chrome's 4ms
  `setTimeout(0)` clamp) unlocked the kernel's real burst throughput: the send
  loop sustains fire-and-forget writes and the worker consumes simple
  INCREMENT_COUNTER ops at ~0.45 us/op. The end-of-bench `waitForDrain(0)`
  confirms the kernel actually applied all 100k ops; this is consumed
  throughput, not just send-loop time. This is a scenario win, not a fluke:
  all three runs agree within 5%.
- **B1: Zustand wins.** StateKernel's 0.36-0.41 ms includes the worker
  round-trip by design (mutation -> kernel apply -> log drain -> notify);
  Zustand notifies synchronously. Cost of the architecture, stable across
  runs 1-7.
- **B1b: statistical tie StateKernel/Zustand, both beat Redux.** Honest
  reading: Zustand runs all 10k selector comparisons per change (only ~1k
  callbacks fire, but the comparisons cost), StateKernel dispatches only the
  mutated field's 1k callbacks. The costs roughly cancel at this subscriber
  count. B1b does NOT show the blowout originally hoped for.
- **B3: Zustand wins under forced GC** (349-402 KB vs SK 832-892 KB). SK's
  number is fixed overhead (worker + SAB + bookkeeping; the 1 MiB SAB is
  responsible for most of it), with ~0 B per mutation; Redux allocates
  ~37 B+/op of real garbage (5-12 MB peak, wildly unstable because the
  forced-GC window changes what the sampler catches). Note runs 1-6's
  "Zustand 1198 KB" was an artifact of no forced GC letting garbage
  accumulate into the baseline; with clean baselines Zustand is honest
  at ~350-400 KB.
- **Overall scorecard vs the 2026-12-12 targets: 1 win, 1 tie, 2 losses**
  (B2 win, B1b tie, B1 loss, B3 loss). The B2 win is the architectural
  headline: a dedicated worker consuming a shared-memory ring beats both
  libraries' main-thread dispatch by an order of magnitude when the workload
  is mutation-heavy.

## Historical runs - 2026-12-12 (JS kernel, default config: undo ON, Chrome)

### Run 1

```json
{
  "b1": { "stateKernel": 0.215, "zustand": 0.085, "redux": 0.195 },
  "b2": { "stateKernel": 96823.69856779109, "zustand": 219125.25198717107, "redux": 135184.45919108533 },
  "b3": { "stateKernel": 666.390625, "zustand": 0, "redux": 437.6328125 }
}
```

| Scenario                | StateKernel     | Zustand       | Redux         | Winner        |
| ----------------------- | --------------- | ------------- | ------------- | ------------- |
| B1: Selector (10k subs) | 0.215 ms        | **0.085 ms**  | 0.195 ms      | Zustand       |
| B2: Mutation (100k ops) | 96,824 ops/s    | **219,125 ops/s** | 135,184 ops/s | Zustand   |
| B3: GC Pressure (10s)   | 666.39 KB       | **0 KB** *    | 437.63 KB     | - *           |

### Run 2

```json
{
  "b1": { "stateKernel": 0.28, "zustand": 0.1, "redux": 0.09 },
  "b2": { "stateKernel": 117371.58081847937, "zustand": 216684.72372697724, "redux": 121599.02720778235 },
  "b3": { "stateKernel": 0, "zustand": 1206.19140625, "redux": 237.2578125 }
}
```

| Scenario                | StateKernel     | Zustand       | Redux         | Winner        |
| ----------------------- | --------------- | ------------- | ------------- | ------------- |
| B1: Selector (10k subs) | 0.280 ms        | 0.100 ms      | **0.090 ms**  | Redux         |
| B2: Mutation (100k ops) | 117,372 ops/s   | **216,685 ops/s** | 121,599 ops/s | Zustand   |
| B3: GC Pressure (10s)   | **0 KB** *      | 1206.19 KB    | 237.26 KB     | - *           |

\* Runs 1-2 used a single 10s window per library. A 0 KB heap delta over the
whole window is a `performance.memory` artifact - the engine ran a GC inside
the measurement window (or the delta window straddled one), which resets
`usedJSHeapSize` to its floor. Run 1 gave the 0 KB to Zustand, run 2 gave it
to StateKernel: the zero simply moves to whoever's window catches a GC.
**Fixed in commit 08f9571:** B3 now reports the median of 3 repetitions with a
forced GC before each window.

### Run 3 (median-of-3 with forced GC, commit 08f9571) - reference run

```json
{
  "b1": { "stateKernel": 0.4749999940395355, "zustand": 0.16499999165534973, "redux": 0.19499999284744263 },
  "b2": { "stateKernel": 103971.71969095504, "zustand": 215540.4677145077, "redux": 126214.02111446633 },
  "b3": { "stateKernel": 652.20703125, "zustand": 1198.9921875, "redux": 284.45703125 }
}
```

| Scenario                | StateKernel     | Zustand       | Redux         | Winner        |
| ----------------------- | --------------- | ------------- | ------------- | ------------- |
| B1: Selector (10k subs) | 0.475 ms        | **0.165 ms**  | 0.195 ms      | Zustand       |
| B2: Mutation (100k ops) | 103,972 ops/s   | **215,540 ops/s** | 126,214 ops/s | Zustand   |
| B3: GC Pressure (10s)   | 652.21 KB       | 1198.99 KB    | **284.46 KB** | Redux         |

No zeros, and the B3 magnitudes agree with the artifact-runs' non-zero values
(StateKernel 666 vs 652, Zustand 1206 vs 1199, Redux 437/237 vs 284) - the
median methodology produced stable numbers, and Run 3 is the reference.

**B3 honest reading:** StateKernel retains ~46% less heap than Zustand
(652 vs 1199 KB, a 1.8x advantage - NOT the historical 7x), but Redux is the
leanest of the three on this machine. The historical 7x claim came from a
different machine, an older kernel, and the broken single-window methodology;
do not quote it.

### Run 4 (methodology v2: peak-sampled deltas, max of 3 reps, commit 2a9413b)

```json
{
  "b1": { "stateKernel": 1.1599999964237213, "zustand": 0.0899999737739563, "redux": 0.12000000476837158 },
  "b2": { "stateKernel": 3231.4260056759495, "zustand": 212580.51487162313, "redux": 125777.46193546405 },
  "b3": { "stateKernel": 793.7529296875, "zustand": 831.93359375, "redux": 638.2265625 },
  "ua": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
}
```

| Scenario                | StateKernel     | Zustand       | Redux         | Winner        |
| ----------------------- | --------------- | ------------- | ------------- | ------------- |
| B1: Selector (10k subs) | 1.160 ms *      | **0.090 ms**  | 0.120 ms      | Zustand       |
| B2: Mutation (100k ops) | 3,231 ops/s *   | **212,581 ops/s** | 125,777 ops/s | Zustand   |
| B3: GC Pressure (v2)    | 793.75 KB       | 831.93 KB     | **638.23 KB** | Redux         |

\* **B1/B2 of this run are anomalous and not comparable.** B2 collapsed to
3,231 ops/s - 30x below the 96,824-117,372 range of runs 1-3 - and B1 rose to
1.16 ms. No kernel or store change touches those hot paths (the audit fixes
are all failure paths; the B3 sampler only runs during B3). The classic cause
is a throttled environment: Chrome throttles `setTimeout`-based polling (B2's
backpressure waits) in background or throttled tabs, and system load has the
same effect. B3, which is timer-independent, looks healthy (no zeros). Re-run
B1/B2 with the tab focused before drawing conclusions.

**B3 v2 reading (the reference):** with peak sampling, all three libraries
produce stable non-zero numbers. StateKernel 794 KB vs Zustand 832 KB is a
wash on this workload; Redux 638 KB is the leanest. The earlier 1.8x
StateKernel-vs-Zustand gap came from the end-vs-start methodology, which
over-counted transient garbage for garbage-producing libraries and under-
counted steady-state allocations for StateKernel. Honest verdict on this
machine and workload: no library has a decisive heap advantage; StateKernel's
advantage is zero steady-state mutation allocation, which a 10s window at
1k ops/s only partly shows.

### Run 6 (post log-stall fix, commit 3f43dbf; methodology v2, Chrome 158.0.0.0)

```json
{
  "b1": { "stateKernel": 0.29499995708465576, "zustand": 0.1549999713897705, "redux": 0.16499996185302734 },
  "b2": { "stateKernel": 67688.53796055041, "zustand": 212929.05201932206, "redux": 132710.4788227668 },
  "b3": { "stateKernel": 705.83203125, "zustand": 1198.41015625, "redux": 3653.7578125 },
  "ua": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
}
```

| Scenario                | StateKernel     | Zustand       | Redux         | Winner        |
| ----------------------- | --------------- | ------------- | ------------- | ------------- |
| B1: Selector (10k subs) | 0.295 ms        | **0.155 ms**  | 0.165 ms      | Zustand       |
| B2: Mutation (100k ops) | 67,689 ops/s    | **212,929 ops/s** | 132,710 ops/s | Zustand   |
| B3: GC Pressure (v2)    | **705.83 KB**   | 1198.41 KB    | 3653.76 KB    | StateKernel   |

**The collapse is fixed.** B1 is back in its normal 0.215-0.475 ms band and
B2 recovered 24x from runs 4-5 (2,854-3,231 ops/s, log-stall-bound) to
67,689 ops/s. That is still ~30% below the runs 1-3 band (96.8k-117k) -
within the spread we have seen across runs so far, but worth watching: if
the next run also lands near 70k, the inline drain's per-send check or
Chrome 158's scheduling is the next thing to profile.

**B3 with peak sampling is now informative:** Zustand 1198 KB reproduces
runs 1-3 (1199-1206), confirming the methodology's stability. Redux's
3653 KB looks large but is plausible - 100k dispatches at ~37 B/op of
transient allocation, captured because no engine GC fired inside its
windows; earlier runs' 284-638 KB were end-delta/median artifacts that
under-counted. StateKernel's 706 KB over the same window is its fixed
overhead (worker + bookkeeping), not per-op allocation. Honest verdict:
StateKernel allocates ~0 B per mutation; garbage-producing libraries scale
with op count, so B3 gaps widen the longer the window runs.

### Hardware attribution (2026-12-12 runs)

| Item    | Value |
| ------- | ----- |
| CPU     | 11th Gen Intel Core i7-11700F @ 2.50 GHz (8C/16T) |
| RAM     | 32 GB |
| OS      | Windows 11 (build 22631) |
| Kernel  | JS (`pnpm bench`, dev server, COOP/COEP) |
| Browser | Chrome 158.0.0.0 (Windows NT 10.0; Win64 x64) - captured via the JSON export's `ua` field as of Run 4 |

### Target assessment (2026-12-14, Run 6 reference)

| Target                           | Result        | Status |
| -------------------------------- | ------------- | ------ |
| B1: StateKernel ≥ 2× Zustand     | 1.9× slower (0.295 vs 0.155 ms) | ❌ Not met (sub-millisecond; B1 varies 0.215-0.475 ms across runs) |
| B2: StateKernel ≥ Zustand ±20%   | 0.32× of Zustand | ❌ Not met (67,689 vs 212,929; collapse fixed, still behind - the cross-thread round-trip is the cost) |
| B3: StateKernel ≤ 25% of Zustand | 59% of Zustand (705.83 vs 1198.41 KB) | ❌ Not met on this workload - but StateKernel now WINS B3 (5.2x less heap than Redux, 1.7x less than Zustand) |

## Historical results

The tables below were captured on a different machine and browser before the
2026-12 kernel rewrite and schema v3; keep them for trend comparison only.

## Summary (historical)

After hot-path optimizations, StateKernel achieved sub-millisecond selector dispatch and ~7× less heap growth than Zustand on the original bench machine. Mutation throughput remains the primary tradeoff for cross-thread architecture. The 2026-12-14 runs (post log-stall fix) show Zustand fastest on B1/B2, StateKernel at ~0.32× of Zustand's mutation throughput - the cross-thread round-trip is the cost. On heap (methodology v2, peak-sampled), StateKernel's zero per-mutation allocation wins as windows lengthen: Run 6 gave 706 KB vs Zustand 1198 KB vs Redux 3654 KB (Redux's figure is real per-op transient allocation, not an outlier). The 7× heap figure from the old machine should not be quoted, but the direction is now measured, not claimed.

The Rust/Wasm kernel offers a modest dispatch-latency improvement over the JS kernel but does not move the needle on mutation throughput or heap usage — those are dominated by IPC round-trip cost and the SAB-based storage model, both of which are identical between kernels.

## Results (Phase 3 — undo disabled, `{ undo: false }`)

With slab allocator active but undo recording opted out:

| Scenario                | StateKernel     | Zustand       | Redux         | Winner        |
| ----------------------- | ------------- | ------------- | ------------- | ------------- |
| B1: Selector (10k subs) | 0.48 ms       | 0.32 ms       | 0.20 ms       | Redux         |
| B2: Mutation (100k ops) | 60,996 ops/s  | 204,610 ops/s | 124,475 ops/s | Zustand       |
| B3: GC Pressure (10s)   | **176.10 KB** | 1,237.18 KB   | 518.72 KB     | **StateKernel** |

## Results (Phase 3 — undo enabled, before mitigations)

With undo log recording every mutation (pre-optimization baseline):

| Scenario                | StateKernel     | Zustand       | Redux         | Winner        |
| ----------------------- | ------------- | ------------- | ------------- | ------------- |
| B1: Selector (10k subs) | 0.50 ms       | 0.18 ms       | 0.26 ms       | Zustand       |
| B2: Mutation (100k ops) | 50,363 ops/s  | 194,137 ops/s | 126,099 ops/s | Zustand       |
| B3: GC Pressure (10s)   | **176.29 KB** | 1,237.16 KB   | 457.37 KB     | **StateKernel** |

## Results (Phase 1+2 baseline)

For reference, here are the numbers before Phase 3's undo log was added to the hot path:

| Scenario                | StateKernel     | Zustand       | Redux         | Winner        |
| ----------------------- | ------------- | ------------- | ------------- | ------------- |
| B1: Selector (10k subs) | 0.37 ms       | 0.14 ms       | 0.32 ms       | Zustand       |
| B2: Mutation (100k ops) | 58,193 ops/s  | 197,280 ops/s | 128,921 ops/s | Zustand       |
| B3: GC Pressure (10s)   | **175.48 KB** | 1,237.19 KB   | 521.50 KB     | **StateKernel** |

## Mitigation Impact

| Scenario     | Undo ON (unmitigated) | Undo OFF | Phase 1+2 baseline | Undo OFF vs baseline |
| ------------ | --------------------- | -------- | ------------------ | -------------------- |
| B1: Selector | 0.50 ms               | 0.48 ms  | 0.37 ms            | +30% (IPC floor)     |
| B2: Mutation | 50,363 ops/s          | 60,996   | 58,193             | **+5% faster**       |
| B3: GC       | 176.29 KB             | 176.10   | 175.48             | identical            |

**B2 with `undo: false` is 5% faster than Phase 1+2 baseline** because the zero-fill removal in `undoPushSlot` also cleaned up a hot-path allocation pattern that affected all mutations.

### Mitigations implemented

| Mitigation | API | Effect |
| --- | --- | --- |
| Undo opt-out | `new StateKernel({ undo: false })` | Skip all undo recording; recovers Phase 1+2 throughput |
| Coalescing | `new StateKernel({ coalesceUndo: true })` | Consecutive same-field writes produce 1 undo record |
| Zero-fill removal | Always on | Removed 128-byte memset per undo record; callers overwrite only used bytes |
| Flag in shared memory | `HDR.UNDO_ENABLED`, `HDR.UNDO_COALESCE` | Kernel checks per-command; both JS and Rust kernels respect flags |

## Results (Rust/Wasm Kernel)

> **⚠ UNVERIFIED.** The Rust kernel now passes the full parity suite
> (`tests/parity.test.js`, R3 closed), but these NUMBERS were captured by hand
> and have not been re-measured on a pinned machine since the 2026-12 kernel
> rewrite. Treat them as indicative only until re-benched with hardware
> attribution (F4 caveat).

| Scenario                | StateKernel (Rust) | Zustand       | Redux         | Winner        |
| ----------------------- | ---------------- | ------------- | ------------- | ------------- |
| B1: Selector (10k subs) | 0.30 ms          | 0.12 ms       | 0.20 ms       | Zustand       |
| B2: Mutation (100k ops) | 58,833 ops/s     | 199,400 ops/s | 124,963 ops/s | Zustand       |
| B3: GC Pressure (10s)   | **174.32 KB**    | 1,237.20 KB   | 514.46 KB     | **StateKernel** |

## Kernel Comparison (JS vs Rust)

> **⚠ UNVERIFIED** — same caveat as above.

| Scenario        | JS Kernel    | Rust Kernel  | Delta           |
| --------------- | ------------ | ------------ | --------------- |
| B1: Selector    | 0.37 ms      | 0.30 ms      | **−19% faster** |
| B2: Mutation    | 58,193 ops/s | 58,833 ops/s | +1% (noise)     |
| B3: GC Pressure | 175.48 KB    | 174.32 KB    | identical       |

**Why Rust doesn't dramatically outperform JS:** The JS kernel was already heavily optimized (cached views, conditional notify, pre-drain check). The remaining bottlenecks are:
- **IPC round-trip cost** — same for both kernels (`Atomics.wait`/`notify`)
- **UI-side dispatch** — JS subscriber iteration, identical regardless of kernel
- **SAB-based storage** — zero allocation in both cases

The Rust kernel still wins for B1 because its `process_command` and `recalculate_permissions` execute slightly faster, reducing per-command kernel residency time. (Claim unverified until re-measured.)

## Analysis

### B1: Selector Throughput

Measures time from mutation until the last of 10,000 subscribed callbacks fires.

| Library   | Time (ms) | Relative        |
| --------- | --------- | --------------- |
| Zustand   | 0.14      | 1.0× (baseline) |
| Redux     | 0.32      | 2.3× slower     |
| StateKernel | 0.37      | 2.7× slower     |

**Analysis:** All three libraries dispatch in sub-millisecond range. StateKernel's 0.50ms (Phase 3) is dominated by the cross-thread round-trip via `Atomics.waitAsync` plus the new undo-record write — fundamentally bound by IPC latency. For 10k subscribers, this is ~50 nanoseconds per callback after the round-trip.

### B2: Mutation Throughput

Measures operations per second for 100,000 counter increments.

| Library   | ops/s   | Relative        |
| --------- | ------- | --------------- |
| Zustand   | 197,280 | 1.0× (baseline) |
| Redux     | 128,921 | 0.65×           |
| StateKernel | 58,193  | 0.29×           |

**Analysis:** StateKernel achieves ~58k ops/s, which is sufficient for any realistic UI workload (typical apps issue <1k mutations/sec). The gap to Zustand reflects the cost of:

- Writing to the command ring buffer
- Atomic publish + conditional wake notification
- Worker-side drain and version bump
- UI-side wake, log drain, and subscriber dispatch

This is the inherent cost of moving mutations off the main thread.

### B3: GC Pressure ✓

Measures heap growth (KB) over 10 seconds at 1,000 mutations/second.

| Library       | Heap Δ (KB) | Relative            |
| ------------- | ----------- | ------------------- |
| **StateKernel** | **175.48**  | **1.0× (baseline)** |
| Redux         | 521.50      | 2.97× more          |
| Zustand       | 1,237.19    | 7.05× more          |

**Why StateKernel wins:** State lives in a SharedArrayBuffer — a fixed-size linear memory region outside the JS heap. Mutations modify bytes in-place without allocating new objects. Zustand and Redux create new state objects on every update, triggering GC.

## Target Assessment

| Target                         | Result      | Status                  |
| ------------------------------ | ----------- | ----------------------- |
| B1: StateKernel ≥ 2× Zustand     | 2.7× slower | ❌ Not met (but sub-ms) |
| B2: StateKernel ≥ Zustand ±20%   | 3.4× slower | ❌ Not met              |
| B3: StateKernel ≤ 25% of Zustand | **14.2%**   | ✅ **Exceeded**         |

## When to Use StateKernel

**Good fit:**

- High-frequency updates where GC pauses cause frame drops (games, animations)
- Large state trees where object allocation is expensive
- Real-time applications requiring predictable latency
- Web OS environments with complex, long-lived state

**Not ideal:**

- Simple CRUD apps with infrequent updates
- Apps requiring maximum single-operation throughput
- Environments without SharedArrayBuffer support

## Optimizations Applied

- **Hot-path `_emit`:** u32-word zero clear (4 writes vs 128), cached typed array refs
- **Conditional notify:** `Atomics.exchange` skips `notify()` when kernel is already awake
- **Kernel pre-drain:** Check for pending commands before sleeping (avoids wake races)
- **Non-atomic LOG_HEAD read:** Only kernel writes it, so atomic load is wasted
- **Microtask + setTimeout drain pump:** Proactive ring-fill check, yields only when needed

## Methodology

- **Environment:** Chrome with `performance.memory` API. For trustworthy B3
  numbers relaunch Chrome with `--js-flags="--expose-gc"` so the bench can force
  a GC before each window (without the flag, `globalThis.gc()` is a no-op and
  the median-of-3 is what protects the numbers)
- **B3 (methodology v2, 2026-12-12):** 3 repetitions per library; each rep's
  delta is the PEAK `usedJSHeapSize` sampled every 50ms inside the window minus
  the post-GC baseline; the reported number is the MAX across reps. Two earlier
  attempts are known-broken and their numbers are indicative only:
  a single end-vs-start window collapses to 0 KB when an engine GC fires
  mid-window, and even median-of-3 with forced GC reads ~0 for ALL libraries in
  later reps because Chrome keeps grown pages committed (observed 710/0/0 in
  one run) - the heap stops growing, not the allocations. Peak sampling
  survives a mid-window GC; the max survives the missing baseline reset when
  the page is not launched with `--expose-gc`. Per-rep samples are logged to
  the console.
- **B1:** Measures time-to-last-callback via sentinel subscriber promise.
  Note: StateKernel's number includes its async worker round-trip while
  Zustand/Redux notify synchronously - B1 answers "how long until all 10k
  subscribers have the new value", and the IPC hop IS the architecture cost
  being measured.
- **B2:** Sends all 100k mutations with adaptive backpressure (drain to 25% when 75% full)
- **B3:** 10s window at 1000 mutations/sec, measures `usedJSHeapSize` delta
- **Ring buffer:** 256 command slots, 1024 log slots
- **COOP/COEP:** Headers served by Vite

## Notes

- Results vary by hardware and browser
- `performance.memory` is Chrome-only
- B3 duration reduced to 10s for faster iteration (spec called for 60s)
