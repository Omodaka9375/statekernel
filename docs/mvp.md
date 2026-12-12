# StateKernel — Full Project Specification

**Version:** 1.0.0
**Status:** SUPERSEDED — kept as the original MVP spec
**Target Audience:** Implementation agent (no prior context)

> **⚠ Superseded (2026-12).** This was the pre-implementation MVP spec. The
> normative layout is `src/schema.js` + `docs/PROTOCOL.md` (512 KiB, header 96 B,
> CMD ring at 96, LOG ring at 32864, state at 40960, opcodes 0-18). Items this
> spec lists as non-goals (persistence, undo/time-travel, dynamic schemas) and
> the `.github/` CI it references **do now exist / do not exist accordingly**:
> persistence, undo and dynamic fields shipped; no CI workflow was ever added.
> Historical 64 KiB numbers below are kept verbatim for provenance.

---

## 0. Executive Summary

StateKernel is a state-management runtime for web UIs that stores application state in a `SharedArrayBuffer` (linear memory) rather than a JavaScript object graph. A dedicated "Kernel" Web Worker (replaceable with a Wasm module) owns all writes; the UI thread reads via typed-array views and subscribes to byte-offset–level change notifications. The result: zero GC pressure on state, O(1) selectors, zero-copy diffing, and per-component re-renders driven by offset-keyed change logs.

The MVP delivers:

1. A schema-defined memory layout.
2. A command/log shared-memory protocol.
3. A Kernel worker implementing that protocol in pure JS (Phase 1) and Rust→Wasm (Phase 2).
4. A JS client SDK with a `Proxy` facade and React bindings.
5. A demo app proving offset-keyed re-render isolation.
6. A benchmark harness comparing against Redux Toolkit and Zustand.

---

## 1. Goals & Non-Goals

### 1.1 Goals (MVP)

| ID  | Goal                                                                                         |
| --- | -------------------------------------------------------------------------------------------- |
| G1  | State lives entirely in a single `SharedArrayBuffer`.                                        |
| G2  | All mutations go through opcodes; the Kernel is the sole writer.                             |
| G3  | Change notifications are byte-offset granular.                                               |
| G4  | React components subscribe to specific fields and re-render only on relevant changes.        |
| G5  | The Kernel implementation is interchangeable (JS Worker ↔ Wasm) with no client-side changes. |
| G6  | Cross-origin isolation works under Vite dev and a static prod build.                         |
| G7  | Bench suite shows ≥2× selector throughput vs Zustand at N≥10⁴ subscribers.                   |

### 1.2 Non-Goals (MVP)

- Persistence / serialization to disk.
- Multi-tab synchronization.
- Time-travel debugging.
- Dynamic schemas (schema is compile-time).
- Garbage-collected substructures (no dynamic-string growth beyond fixed-size fields in MVP).
- SSR.

### 1.3 Stretch (Phase 3+)

- Slab allocator for variable-length lists.
- Transaction/undo log.
- Svelte and SolidJS bindings.
- DevTools panel.

---

## 2. Glossary

| Term                   | Definition                                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **SAB**                | `SharedArrayBuffer` shared between UI thread and Kernel worker.                                                                          |
| **Kernel**             | Worker (JS or Wasm) that owns all writes to the SAB.                                                                                     |
| **Schema**             | Compile-time field map: `name → { offset, type, size }`.                                                                                 |
| **Command ring**       | SAB-resident SPSC (single-producer, single-consumer) ring buffer carrying opcodes + payloads. UI thread is producer; Kernel is consumer. |
| **Change log**         | SAB-resident SPSC ring buffer carrying byte offsets of mutated fields. Kernel is producer; UI is consumer.                               |
| **VERSION**            | Monotonic i32 counter incremented by Kernel after each command batch; UI thread `Atomics.waitAsync`-es on it.                            |
| **WAKER**              | Atomic flag the UI thread sets and notifies to wake the Kernel after enqueueing commands.                                                |
| **Field**              | A named, fixed-offset, fixed-size slot in the state region.                                                                              |
| **Side-effect kernel** | Pure function inside the Kernel run after a primary mutation (e.g., recompute `permissions` after `user_age` changes).                   |

---

## 3. Architecture Overview

```
┌─────────────────────────────────────────┐        ┌──────────────────────────┐
│ UI Thread (React)                       │        │ Kernel Worker            │
│                                         │        │   (JS Phase 1 / Wasm 2)  │
│  ┌─────────┐    ┌──────────────────┐    │        │                          │
│  │useWasm- │───▶│ StateKernel        │    │        │  Atomics.wait(WAKER)     │
│  │Field    │    │  - subscribers   │    │        │  ↓                       │
│  └─────────┘    │  - _emit(opcode) │    │        │  drain CMD ring          │
│       ▲         │  - _pumpLog()    │    │        │  ↓                       │
│       │         └──────────────────┘    │        │  apply mutation          │
│  rerender on    ▲              │        │        │  ↓                       │
│  offset match   │read          │write   │        │  side-effects            │
│                 │              ▼cmd     │        │  ↓                       │
│                 │         ┌────────────────────────────┐                    │
│                 └─────────│   SharedArrayBuffer        │◀──── write log ────│
│                           │  ┌──────────────────────┐  │                    │
│                           │  │ Header (atomics)     │  │                    │
│                           │  │ Command ring         │  │                    │
│                           │  │ Change-log ring      │  │                    │
│                           │  │ State region (typed) │  │                    │
│                           │  └──────────────────────┘  │                    │
│                           └────────────────────────────┘                    │
│                                                                             │
│  Atomics.waitAsync(VERSION) ──────────────────────  Atomics.notify(VERSION)│
└─────────────────────────────────────────────────────────────────────────────┘
```

Data flow per mutation:

1. UI calls `store.setUserName("Bran")` → writes a command slot, `Atomics.notify(WAKER)`.
2. Kernel wakes, drains command ring, mutates field bytes, runs side-effects, appends touched offsets to change-log, increments `VERSION`, `Atomics.notify(VERSION)`.
3. UI's `_pumpLog` resolves from `Atomics.waitAsync`, drains change-log, deduplicates offsets, calls subscribers whose offsets are touched.
4. Subscribed React components re-render via `useSyncExternalStore`.

---

## 4. Memory Layout (Normative)

### 4.1 Total Size

64 KiB (`65536` bytes) for MVP. Adjustable via `schema.js` constant `SAB_SIZE`.

### 4.2 Regions (offsets in bytes, lengths in bytes)

| Region             | Offset | Length           | Purpose                      |
| ------------------ | ------ | ---------------- | ---------------------------- |
| Header             | 0      | 64               | Atomic control words.        |
| Command ring       | 64     | 2048 (=16 × 128) | SPSC command slots.          |
| Change-log ring    | 2112   | 1024 (=256 × 4)  | SPSC offset entries.         |
| _Reserved padding_ | 3136   | 960              | Align state region to 4 KiB. |
| State region       | 4096   | up to end        | Typed fields per schema.     |

All atomic accesses are on `Int32Array` views (4-byte aligned).

### 4.3 Header Layout (i32 words, offsets in bytes)

| Field       | Offset | Producer | Consumer       | Notes                                              |
| ----------- | ------ | -------- | -------------- | -------------------------------------------------- |
| `CMD_HEAD`  | 0      | UI       | Kernel         | Monotonic write index into command ring.           |
| `CMD_TAIL`  | 4      | Kernel   | Kernel         | Read index into command ring.                      |
| `CMD_WAKER` | 8      | UI       | Kernel         | Flag; UI sets 1 and `notify`, Kernel `wait`s on 0. |
| `LOG_HEAD`  | 12     | Kernel   | UI (read-only) | Monotonic write index into change log.             |
| `LOG_TAIL`  | 16     | UI       | UI             | Read index into change log.                        |
| `VERSION`   | 20     | Kernel   | UI             | Bumped after each batch. UI `waitAsync`-es.        |
| `READY`     | 24     | Kernel   | UI             | 0 until Kernel boots; then 1.                      |
| _reserved_  | 28..60 | —        | —              | Future: error code, panic flag, stats.             |

### 4.4 Command Slot Layout (128 bytes)

| Offset  | Type  | Field                               |
| ------- | ----- | ----------------------------------- |
| 0       | u32   | `opcode`                            |
| 4       | u32   | `arg0` (semantics depend on opcode) |
| 8       | u32   | `arg1`                              |
| 12      | u32   | `arg2`                              |
| 16..127 | bytes | `payload` (inline strings, etc.)    |

A slot at logical index `i` lives at byte offset `64 + (i mod 16) * 128`.

### 4.5 Change-Log Slot Layout

Each slot is a single `u32` byte offset into the SAB. A slot at logical index `i` lives at byte offset `2112 + (i mod 256) * 4`.

### 4.6 State Schema (MVP)

```text
STATE_OFFSET = 4096

user_id      : u32       @ 4096  (size 4)
user_name    : str[64]   @ 4100  (size 64, null-padded UTF-8)
user_age     : u32       @ 4164  (size 4)
counter      : u32       @ 4168  (size 4)
permissions  : u32       @ 4172  (size 4, DERIVED, kernel-managed)
```

All multi-byte numerics are little-endian (host byte order; required to match `DataView` defaults and Wasm linear memory).

### 4.7 Type Encoding Rules

| Type        | Encoding                                                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `u32`/`i32` | LE, 4 bytes, 4-byte aligned.                                                                                                                             |
| `f32`       | IEEE-754 LE, 4 bytes.                                                                                                                                    |
| `f64`       | IEEE-754 LE, 8 bytes, 8-byte aligned.                                                                                                                    |
| `str[N]`    | Null-padded UTF-8. `N` includes terminator slot but not required; readers stop at first 0 byte or after `N`. Writes MUST zero the full slot before copy. |
| `bool`      | Single byte (0/1) inside u32 slot; reserve full u32 for alignment.                                                                                       |

---

## 5. Opcode Specification

| ID  | Name                | arg0          | arg1 | arg2 | payload                | Description                                          |
| --- | ------------------- | ------------- | ---- | ---- | ---------------------- | ---------------------------------------------------- |
| 0   | `NOOP`              | —             | —    | —    | —                      | No-op.                                               |
| 1   | `SET_USER_NAME`     | byte length   | —    | —    | UTF-8 bytes at slot+16 | Sets `user_name`. Triggers `recalculatePermissions`. |
| 2   | `SET_USER_AGE`      | new age (u32) | —    | —    | —                      | Sets `user_age`. Triggers `recalculatePermissions`.  |
| 3   | `INCREMENT_COUNTER` | —             | —    | —    | —                      | `counter += 1`.                                      |
| 4   | `RESET`             | —             | —    | —    | —                      | Zero all primary fields; recompute derived.          |

### 5.1 Side-Effect Kernels

```
recalculatePermissions():
  mask = 0
  if user_age >= 18 : mask |= PERM_ADULT  (1<<0)
  if user_name has any non-zero byte : mask |= PERM_NAMED  (1<<1)
  if user_age >= 65 : mask |= PERM_ELDER  (1<<2)
  if permissions != mask: write permissions, log change.
```

Side-effects MUST log their own changes.

---

## 6. Concurrency Protocol

### 6.1 Invariants

1. **Single producer per ring.** Only UI writes to command ring; only Kernel writes to change-log ring.
2. **Indexes are monotonic.** `*_HEAD` and `*_TAIL` only increase. Wrap via modulo at read time. (Acceptable for 32-bit lifetime because at 10⁶ ops/s it takes >1 hour to overflow; documented limitation.)
3. **Writes-before-publish.** Producer fully populates slot, then `Atomics.store` to `HEAD`. Consumer reads `HEAD` (`Atomics.load`) before reading slot.
4. **No allocation in hot path.** No `new` in `_emit`, `_drainLog`, `processCommand` after init.
5. **Kernel is the sole writer** to state bytes and `permissions` (and any derived fields).

### 6.2 Backpressure

If `HEAD - TAIL == CMD_RING_LEN`, the ring is full. UI MUST:

- Spin a maximum of 1000 iterations with `Atomics.load` polling.
- After that, throw `StateKernelBackpressure` error to caller.

Change-log full: Kernel MUST stall (spin) until `LOG_HEAD - LOG_TAIL < LOG_RING_LEN`. Acceptable because UI drains on every `VERSION` bump.

### 6.3 Wakeup Semantics

- UI after enqueue: `Atomics.store(WAKER, 1); Atomics.notify(WAKER, 1);`
- Kernel main loop:
  ```
  while true:
    Atomics.wait(WAKER, 0)        // blocks while WAKER==0
    Atomics.store(WAKER, 0)
    drain commands ...
    Atomics.add(VERSION, 1)
    Atomics.notify(VERSION)
  ```
- UI pump:
  ```
  while true:
    cur = Atomics.load(VERSION)
    if cur == lastVersion:
       await Atomics.waitAsync(VERSION, cur).value
    drainLog()
    lastVersion = Atomics.load(VERSION)
  ```

### 6.4 Boot Handshake

1. UI constructs SAB, instantiates Kernel worker, `postMessage({type:'init', sab})`.
2. Kernel initializes state, sets `READY=1`, increments `VERSION`, `notify(VERSION)`.
3. UI `await store.ready()` resolves when `READY==1` (polled via `Atomics.waitAsync` with 50ms timeout fallback).

---

## 7. Public Client API

### 7.1 `StateKernel` (class)

```ts
class StateKernel {
  constructor(); // also instantiates worker
  ready(): Promise<void>; // resolves after Kernel READY=1

  // Field access
  read(field: string): number | string;
  subscribe(field: string, cb: () => void): () => void; // returns unsubscribe

  // Typed mutations (one per opcode)
  setUserName(name: string): void;
  setUserAge(age: number): void;
  incrementCounter(): void;
  reset(): void;

  // Low-level (escape hatch, not for normal use)
  _emit(
    opcode: number,
    writer?: (slotOffset: number, store: StateKernel) => void,
  ): void;

  // Diagnostics
  getStats(): {
    commandsSent: number;
    eventsDelivered: number;
    lastVersion: number;
  };
  dispose(): void; // terminates worker
}
```

### 7.2 `createReactiveState(store) → Proxy`

Returns a deeply-mocked Proxy mirroring this access pattern:

```ts
state.user.id; // → store.read('user_id')
state.user.name; // → store.read('user_name')
state.user.name = x; // → store.setUserName(x)
state.user.age; // → store.read('user_age')
state.user.age = n; // → store.setUserAge(n)
state.counter; // → store.read('counter')
state.permissions; // → store.read('permissions')
```

Writes to unknown keys throw `TypeError('Unknown field: ...')`.

### 7.3 React Bindings

```ts
function useWasmField(store: StateKernel, fieldName: string): number | string;
function useWasmFields<T extends string[]>(
  store: StateKernel,
  fields: T,
): Record<T[number], number | string>;
```

- Uses `useSyncExternalStore` for tearing-free reads.
- `useWasmFields` registers one subscription per field; React batches re-renders.

---

## 8. File & Directory Layout

```
statekernel/
├── package.json
├── pnpm-workspace.yaml         (if using monorepo; otherwise omit)
├── vite.config.js
├── tsconfig.json               (optional — JS-only is allowed)
├── index.html
├── README.md
├── docs/
│   ├── ARCHITECTURE.md         (copy of §3)
│   ├── PROTOCOL.md             (copies of §4–§6)
│   └── BENCH.md                (results)
├── src/
│   ├── schema.js               (§4, §5)
│   ├── store.js                (§7.1, §7.2)
│   ├── kernel.worker.js        (Phase 1 JS Kernel)
│   ├── react/
│   │   ├── useWasmField.js
│   │   └── useWasmFields.js
│   ├── demo/
│   │   ├── App.jsx
│   │   ├── main.jsx
│   │   └── components/
│   │       ├── UserName.jsx
│   │       ├── UserAge.jsx
│   │       ├── Counter.jsx
│   │       └── Permissions.jsx
│   └── bench/
│       ├── index.html
│       ├── bench.js
│       ├── redux-baseline.js
│       └── zustand-baseline.js
├── rust-kernel/                (Phase 2; see §13)
│   ├── Cargo.toml
│   ├── build.sh
│   └── src/lib.rs
├── tests/
│   ├── protocol.test.js        (Vitest; §11)
│   ├── store.test.js
│   ├── kernel.test.js
│   ├── react.test.jsx
│   └── fixtures/
│       └── makeSab.js
└── .github/
    └── workflows/ci.yml
```

---

## 9. Build & Tooling

### 9.1 Required versions

- Node ≥ 20.10
- pnpm ≥ 9 (or npm ≥ 10)
- Vite ≥ 5.4
- React ≥ 18.3 (for `useSyncExternalStore`)
- Vitest ≥ 1.6
- For Phase 2: Rust stable + `wasm-pack` ≥ 0.13

### 9.2 `package.json`

```json
{
  "name": "statekernel",
  "version": "1.0.0",
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview",
    "test": "vitest run",
    "test:watch": "vitest",
    "bench": "vite --config vite.bench.config.js"
  },
  "dependencies": {
    "react": "^18.3.1",
    "react-dom": "^18.3.1"
  },
  "devDependencies": {
    "@vitejs/plugin-react": "^4.3.0",
    "vite": "^5.4.0",
    "vitest": "^1.6.0",
    "happy-dom": "^14.0.0",
    "@testing-library/react": "^16.0.0",
    "zustand": "^4.5.0",
    "@reduxjs/toolkit": "^2.2.0",
    "react-redux": "^9.1.0"
  }
}
```

### 9.3 `vite.config.js`

Must serve `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` for SAB:

```js
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  worker: { format: "es" },
});
```

For `vite build` output, the deploy target must also send those headers. CI must verify with a curl check or static-server config in `preview`.

### 9.4 `vitest.config.js`

```js
import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    environment: "happy-dom",
    globals: false,
    poolOptions: { threads: { singleThread: true } }, // Worker tests
    server: {
      deps: { inline: ["react"] },
    },
  },
});
```

Tests requiring real Workers run under Node ≥20 with `--experimental-vm-modules` and use `node:worker_threads`-backed adapter (see §11).

---

## 10. Implementation Order (for the agent)

Execute strictly in this order. Each step has acceptance criteria; do not advance until they pass.

### Step 1 — Project scaffolding

- Create directory tree from §8 (omit `rust-kernel/` and `bench/` files; create empty dirs).
- Add `package.json`, `vite.config.js`, `vitest.config.js`, `index.html`, `README.md` stub.
- `pnpm install` succeeds; `pnpm dev` serves a blank page with the COOP/COEP headers (verify via DevTools → Network → Response headers).

### Step 2 — `src/schema.js`

Implement exactly the constants in §4 and §5. Export:
`SAB_SIZE`, `HDR`, `CMD_RING_OFFSET`, `CMD_SLOT_SIZE`, `CMD_RING_LEN`,
`LOG_RING_OFFSET`, `LOG_RING_LEN`, `STATE_OFFSET`, `FIELDS`, `CMD`, `PERM`.

**Acceptance:** `tests/protocol.test.js` (described in §11) passes its "layout" suite.

### Step 3 — `src/kernel.worker.js` (Phase 1, JS Kernel)

Implement the loop described in §6.3, dispatcher per §5, and side-effect kernel per §5.1. Use only `Int32Array`, `Uint8Array`, `Uint32Array`, `TextEncoder`, and `Atomics`.

**Acceptance:** `tests/kernel.test.js` (single-message round-trip) passes.

### Step 4 — `src/store.js`

Implement `StateKernel` (§7.1) and `createReactiveState` (§7.2). The pump loop uses `Atomics.waitAsync` if available; if not (older browsers), fall back to `setTimeout(0)` polling. Detect once at construction.

**Acceptance:** `tests/store.test.js` passes (`set` → subscriber called within 50ms; unrelated subscriber not called).

### Step 5 — React bindings

`useWasmField` and `useWasmFields` per §7.3.

**Acceptance:** `tests/react.test.jsx` passes the "isolated re-render" assertion (a `UserName` component does not re-render when only `counter` changes).

### Step 6 — Demo app

Build `src/demo/App.jsx` and child components from the existing v0 (already designed; see appendix A). Add a render counter overlay on each component.

**Acceptance:** Manual: typing in name input never bumps the Counter's render counter; clicking `++` never bumps UserName's. `Permissions` updates when age crosses 18/65 OR when name transitions empty↔non-empty.

### Step 7 — Benchmarks (§12)

Implement `src/bench/bench.js`. Output JSON to console and HTML table.

**Acceptance:** Three scenarios run end-to-end; results saved to `docs/BENCH.md`.

### Step 8 — Rust kernel (Phase 2)

Per §13. Drop-in replacement under feature flag `VITE_KERNEL=rust`.

**Acceptance:** All Step 3–7 tests pass with `VITE_KERNEL=rust`.

### Step 9 — CI

`.github/workflows/ci.yml` runs `pnpm test` on Node 20 and 22, and builds.

---

## 11. Test Specification

Use Vitest. Worker tests run in Node's `worker_threads` via a tiny adapter:

```js
// tests/fixtures/workerAdapter.js
import { Worker } from "node:worker_threads";
export function makeWorker(url) {
  // Convert browser-style `new Worker(new URL(...))` to node Worker.
  // Use node:worker_threads with type:'module'.
  // Provide postMessage parity. See implementation guidance below.
}
```

All test files in `tests/` use ESM. Each test must clean up its worker.

### 11.1 `protocol.test.js` (no worker)

- **layout/offsets:** Asserts every field offset and size matches §4.
- **layout/cmd-slot:** `CMD_SLOT_SIZE * CMD_RING_LEN + CMD_RING_OFFSET <= LOG_RING_OFFSET`.
- **layout/log-region:** `LOG_RING_OFFSET + 4*LOG_RING_LEN <= STATE_OFFSET`.
- **layout/state-fits:** `STATE_OFFSET + sum(field.size) <= SAB_SIZE`.

### 11.2 `kernel.test.js` (worker)

- **boot:** After init, `READY==1` within 100ms.
- **set-user-name:** Sending `SET_USER_NAME("Bran")` causes `user_name` bytes to read back as `"Bran"`, `permissions` includes `NAMED`, change log contains both offsets.
- **idempotent-derived:** Sending the same age twice produces exactly one `permissions` change-log entry (not two).
- **backpressure:** Filling command ring without notifying triggers `StateKernelBackpressure`.

### 11.3 `store.test.js` (worker)

- **subscribe:** Subscriber for `user_name` is called when name changes.
- **isolation:** Subscriber for `counter` is NOT called when only `user_age` changes.
- **proxy:** `state.user.age = 42` results in `store.read('user_age') === 42` after a microtask flush.
- **unsubscribe:** After `unsub()`, subscriber is no longer called.
- **dispose:** After `dispose()`, worker is terminated (Node test asserts via worker exit event).

### 11.4 `react.test.jsx`

Use `@testing-library/react`.

- **render-count-isolation:** Wrap each demo component with a render-count probe. Drive 100 `incrementCounter()` calls; assert `UserName` render count == 1 (initial).
- **batched-rerender:** Two mutations in same microtask result in N renders ≤ number of distinct affected fields.
- **strict-mode:** Components mount/unmount cleanly under `<StrictMode>` (no leaked subscribers).

### 11.5 Coverage targets

- Lines ≥ 85% on `src/schema.js`, `src/store.js`, `src/kernel.worker.js`.

---

## 12. Benchmark Specification

### 12.1 Scenarios

| ID  | Description                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| B1  | **Selector throughput:** 10,000 subscribed components; mutate 1 field; measure ms until all relevant subscribers fired (and irrelevant ones did NOT fire).   |
| B2  | **Mutation throughput:** Fire 100,000 `incrementCounter()` calls; measure ops/sec end-to-end.                                                                |
| B3  | **GC pressure:** Allocate state equivalent to 1,000 fields; over 60s run a workload of 1k mut/s; record `performance.memory.usedJSHeapSize` deltas (Chrome). |

### 12.2 Baselines

- **Redux Toolkit + react-redux** with a normalized slice.
- **Zustand** with selectors per field.

### 12.3 Methodology

- Warm up 1s; measure 10s; report median of 5 runs.
- Use `performance.now()`.
- Run with React 18 concurrent mode and `act()` flushing.
- Output `docs/BENCH.md` with a markdown table.

### 12.4 Pass criteria

- B1: StateKernel ≥ 2× Zustand and ≥ 5× Redux at N=10,000 (G7).
- B2: StateKernel ≥ Zustand within ±20%.
- B3: StateKernel heap delta ≤ 25% of Zustand's over 60s window.

(If B2 fails, document and ship — the central claim is selector/diff cost, not raw throughput.)

---

## 13. Phase 2 — Rust Kernel

### 13.1 Goal

Replace `src/kernel.worker.js` with a Rust→Wasm module without changing any client-facing code.

### 13.2 Crate layout

```
rust-kernel/
├── Cargo.toml
├── build.sh
└── src/
    └── lib.rs
```

### 13.3 `Cargo.toml`

```toml
[package]
name = "statekernel"
version = "1.0.0"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[dependencies]
wasm-bindgen = "0.2"
js-sys = "0.3"

[profile.release]
opt-level = "z"
lto = true
codegen-units = 1
```

### 13.4 `build.sh`

```bash
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
wasm-pack build --target web --release --out-dir pkg
```

### 13.5 Public Rust API (must match)

```rust
#[wasm_bindgen]
pub fn boot(sab: js_sys::SharedArrayBuffer);

#[wasm_bindgen]
pub fn run_loop();
```

Internally:

- Build a `js_sys::Int32Array::new(&sab)` view.
- Re-implement `processCommand` and `recalculatePermissions` against raw offsets matching `FIELDS`.
- Use `js_sys::Atomics::wait`, `store`, `load`, `add`, `notify`.

### 13.6 Worker entry switch

`src/kernel.worker.js` becomes:

```js
if (import.meta.env.VITE_KERNEL === "rust") {
  const {
    default: init,
    boot,
    run_loop,
  } = await import("../rust-kernel/pkg/statekernel.js");
  self.onmessage = async (e) => {
    if (e.data.type === "init") {
      await init();
      boot(e.data.sab);
      run_loop(); // blocking; runs forever
    }
  };
} else {
  // existing JS kernel code
}
```

Add `.env` files: `.env.development` (`VITE_KERNEL=js`), `.env.rust` (`VITE_KERNEL=rust`).

### 13.7 Field-offset duplication

To avoid divergence, generate `rust-kernel/src/schema_generated.rs` from `src/schema.js` via a node script `scripts/gen-schema.js`. Output:

```rust
pub const STATE_OFFSET: usize = 4096;
pub const F_USER_ID: usize = 4096;
pub const F_USER_NAME: usize = 4100;
pub const F_USER_NAME_LEN: usize = 64;
// ...
```

Run `node scripts/gen-schema.js` as a `prebuild` step. CI must fail if the generated file is stale.

---

## 14. Error Handling

| Error                   | Where                     | Behavior                                                                                                     |
| ----------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `StateKernelBackpressure` | `_emit`                   | Throw to caller; caller may retry on microtask.                                                              |
| Unknown opcode          | Kernel                    | Set header byte 28 (`ERROR_CODE`) to 1; push a sentinel offset `0xFFFFFFFF` to log; UI logs `console.error`. |
| Schema overflow         | `_emit` (string too long) | Throw `RangeError('string exceeds field size')`.                                                             |
| SAB unsupported         | `StateKernel` ctor          | Throw with diagnostic about COOP/COEP.                                                                       |
| Kernel crash (Wasm)     | Worker `onerror`          | UI receives `error` message; `store` enters `disposed` state; further calls throw.                           |

UI surface: `store.on('error', cb)` event.

---

## 15. Security & Compatibility

- **Cross-origin isolation** mandatory; document deployment recipes for Cloudflare Pages, Netlify, and a Node static server.
- **Worker source:** Must be served same-origin; cannot be loaded from CDN due to COEP.
- **Browser matrix:** Chrome ≥92, Firefox ≥95, Safari ≥15.2 (SAB + `Atomics.waitAsync` in main thread). Safari < 16.4 lacks `waitAsync` → polling fallback used.
- **No `eval`, no `Function(...)`** anywhere.

---

## 16. Documentation Requirements

The agent must produce:

1. `README.md`: quick-start (install/dev/test/build), 50-line minimum demo, link to docs.
2. `docs/ARCHITECTURE.md`: §3 of this spec, verbatim.
3. `docs/PROTOCOL.md`: §4, §5, §6.
4. `docs/BENCH.md`: §12 results.
5. JSDoc on every exported function in `src/`.
6. A 1-minute screencast script in `docs/DEMO.md` (text storyboard, no video required) showing the offset-keyed re-render isolation.

---

## 17. Acceptance Checklist (the agent ships when all are ✅)

- [ ] Repo matches §8 layout.
- [ ] `pnpm dev` serves the demo with COOP/COEP headers; demo works in Chrome and Firefox.
- [ ] `pnpm test` passes 100% in CI on Node 20 and 22.
- [ ] `pnpm build && pnpm preview` works with isolation headers.
- [ ] All tests in §11 pass.
- [ ] Benchmark in §12 produces `docs/BENCH.md`; B1 meets §12.4 criterion.
- [ ] Phase 2: `VITE_KERNEL=rust pnpm test` passes; `wasm-pack build` succeeds in CI.
- [ ] `scripts/gen-schema.js` runs and CI fails on stale output.
- [ ] No `console.warn`/`console.error` in normal operation.
- [ ] No memory leaks: 60s benchmark heap growth < 5 MB after stabilization.
- [ ] All documentation in §16 present.

---

## 18. Risks & Mitigations

| Risk                                                       | Mitigation                                                                                          |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `Atomics.waitAsync` unsupported on some browsers/test envs | Detect at construction; fall back to `setTimeout(0)` polling.                                       |
| Vitest/happy-dom lacks real Workers                        | Use Node `worker_threads` adapter for worker tests.                                                 |
| Schema drift between JS and Rust                           | Generated `schema_generated.rs` + CI check.                                                         |
| 32-bit ring index overflow                                 | Document; not blocking for MVP.                                                                     |
| Deployment without COOP/COEP                               | README provides per-host snippets; preview command sets headers.                                    |
| Worker bundling under Vite production                      | Use `new URL('./kernel.worker.js', import.meta.url)` with `type: 'module'`; verified by build step. |

---

## 19. Appendix A — Reference Source for Step 6 Demo

Use the v0 demo code from the prior conversation (`App.jsx`, `UserName`, `UserAge`, `Permissions`, `Counter`). Augment each component with:

```jsx
const renderCount = React.useRef(0);
renderCount.current++;
<span data-testid={`${name}-rc`}>{renderCount.current}</span>;
```

These render counters are asserted in §11.4 and visible in the demo.

---

## 20. Appendix B — Reference Pseudocode

### 20.1 `_emit` (UI side)

```
function _emit(opcode, writer):
  head = Atomics.load(i32, HDR.CMD_HEAD >> 2)
  tail = Atomics.load(i32, HDR.CMD_TAIL >> 2)
  if head - tail >= CMD_RING_LEN:
    spin up to 1000 iters, re-check; else throw StateKernelBackpressure
  slot = CMD_RING_OFFSET + (head % CMD_RING_LEN) * CMD_SLOT_SIZE
  zero(slot, CMD_SLOT_SIZE)
  i32[slot >> 2] = opcode
  writer?(slot + 4)
  Atomics.store(i32, HDR.CMD_HEAD >> 2, head + 1)
  Atomics.store(i32, HDR.CMD_WAKER >> 2, 1)
  Atomics.notify(i32, HDR.CMD_WAKER >> 2, 1)
```

### 20.2 Kernel main loop

```
init state; READY=1; VERSION++; notify(VERSION)
loop:
  Atomics.wait(WAKER, 0)
  Atomics.store(WAKER, 0)
  head = load(CMD_HEAD); tail = load(CMD_TAIL); dirty=false
  while tail < head:
    slot = CMD_RING_OFFSET + (tail % CMD_RING_LEN) * CMD_SLOT_SIZE
    dispatch(slot); tail++; dirty=true
  store(CMD_TAIL, tail)
  if dirty: add(VERSION,1); notify(VERSION)
```

### 20.3 UI pump

```
loop:
  cur = load(VERSION)
  if cur == lastVersion:
    r = Atomics.waitAsync(i32, VERSION>>2, cur)
    if r.async: await r.value else continue
  drainLog()
  lastVersion = load(VERSION)
```

### 20.4 `drainLog`

```
head = load(LOG_HEAD); tail = load(LOG_TAIL)
touched = new Set()
while tail < head:
  off = i32[(LOG_RING_OFFSET + (tail % LOG_RING_LEN) * 4) >> 2]
  touched.add(off); tail++
store(LOG_TAIL, tail)
for off in touched: subscribers.get(off)?.forEach(cb => cb())
```

---

## 21. Out-of-Scope Reminders for the Agent

- Do not introduce TypeScript unless explicitly asked; JSDoc types only.
- Do not pull in additional state libraries.
- Do not change the schema mid-implementation; if a field is needed, append to the end of the state region and bump `SAB_SIZE` if needed.
- Do not parallelize Kernel work; the Kernel is single-threaded by design (multi-kernel sharding is a future RFC).

---

**End of Specification.**
