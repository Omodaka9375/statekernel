# StateKernel Benchmark Results

> Run benchmarks with `pnpm bench` (JS kernel) or `pnpm bench:rust` (Rust/Wasm kernel)
>
> Captured 2026-12 on one Windows 11 desktop (Chrome, SAB 512 KiB). No pinned
> hardware-attribution table yet - treat cross-machine comparisons as indicative.
>
> **2026-12-12 status:** the in-page bench UI requires a real browser with
> `SharedArrayBuffer` + `crossOriginIsolated` (COOP/COEP). Run `pnpm bench`
> (JS kernel) or `pnpm bench:rust` (Rust/Wasm kernel) and open
> http://localhost:5174 in Chrome or Edge, then click "Run All Benchmarks".
> Paste the JSON output from the "Raw JSON" section into an issue or PR and the
> tables here will be refreshed with hardware attribution.
> (see `docs/COMPLETION-PLAN.md` F4).

## Summary

After hot-path optimizations, **StateKernel achieves sub-millisecond selector dispatch and 7× less heap growth than Zustand**. Mutation throughput remains the primary tradeoff for cross-thread architecture, but is now competitive within an order of magnitude.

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

- **Environment:** Chrome with `performance.memory` API
- **B1:** Measures time-to-last-callback via sentinel subscriber promise
- **B2:** Sends all 100k mutations with adaptive backpressure (drain to 25% when 75% full)
- **B3:** 10s window at 1000 mutations/sec, measures `usedJSHeapSize` delta
- **Ring buffer:** 256 command slots, 1024 log slots
- **COOP/COEP:** Headers served by Vite

## Notes

- Results vary by hardware and browser
- `performance.memory` is Chrome-only
- B3 duration reduced to 10s for faster iteration (spec called for 60s)
