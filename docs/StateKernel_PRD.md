# Product Requirements Document (PRD): StateKernel

**Version:** 1.0.0  
**Status:** Final / Implementation-Ready  
**Project Codename:** StateKernel  
**Target Audience:** Implementation Agent / Core Engineering Team

> **Note (2026-12):** this is the original PRD, kept for provenance. The
> *normative* memory layout and opcode set now live in `src/schema.js` and
> `docs/PROTOCOL.md` (generated tables); where this document disagrees with
> them, they win. The layout table in §4 and the non-goals in §2.2 have been
> updated to reflect what actually shipped.

---

## 1. Executive Summary

**StateKernel** is a high-performance state-management runtime designed to eliminate the performance bottlenecks of modern web applications (specifically Garbage Collection pauses and $O(n)$ reconciliation costs).

Unlike traditional stores (Redux, Zustand) that manage state as a JavaScript object graph on the heap, StateKernel moves the "Source of Truth" into a **SharedArrayBuffer (SAB)**—a linear memory region managed by a dedicated **Kernel Worker**. The UI thread interacts with this memory via a low-latency, atomic-driven protocol, treating state as a structured byte-array rather than a collection of objects.

**Core Value Proposition:** Zero GC pressure on state, $O(1)$ selector performance, and hardware-level data integrity for complex web-based applications and Web OS environments.

---

## 2. Goals & Non-Goals

### 2.1 Goals (MVP)

- **G1: Linear Memory Ownership:** All application state must reside entirely within a single `SharedArrayBuffer`.
- **G2: Single-Writer Architecture:** The Kernel (JS or Wasm) is the sole authority allowed to mutate state.
- **G3: Granular Reactivity:** Change notifications must be byte-offset granular, allowing components to subscribe to specific memory addresses.
- **G4: Zero-Copy Reads:** The UI thread should read data directly from the SAB using TypedArrays without intermediate object allocation.
- **G5: Phase-Shift Ready:** The architecture must allow swapping the JS-based Kernel for a Rust-based Wasm Kernel without changing the client-side SDK.
- **G6: Performance Benchmark:** Demonstrate $\ge 2\times$ selector throughput vs. Zustand at $N \ge 10^4$ subscribers.

### 2.2 Non-Goals

- **SSR:** StateKernel is designed for client-side, high-frequency interactive runtimes.
- **Multi-tab Sync:** Focus is on single-tab, multi-thread (Worker $\leftrightarrow$ Main) synchronization.

> Shipped since this PRD was written (no longer non-goals): persistence via
> `snapshot()` / `restore()` / IndexedDB-backed `persist()` / `hydrate()`, and
> runtime dynamic fields via `DEFINE_FIELD` / `defineField()`.

---

## 3. Technical Architecture

### 3.1 System Components

1.  **The State Region (SAB):** The raw memory containing the Command Ring, Change-Log Ring, and the structured State Data.
2.  **The Kernel (Worker):** An isolated thread that listens for commands, performs mutations, executes side-effects, and logs changes.
3.  **The Client SDK (UI Thread):** A lightweight layer providing a `Proxy` facade for developer ergonomics and a subscription engine for React/SolidJS.
4.  **The Communication Protocol:** An Atomic-based SPSC (Single-Producer, Single-Consumer) ring buffer system for ultra-low latency messaging.

### 3.2 Data Flow (The Mutation Lifecycle)

1.  **Command:** UI thread writes an opcode + payload to the **Command Ring** $\rightarrow$ `Atomics.notify(WAKER)`.
2.  **Process:** Kernel wakes $\rightarrow$ drains Command Ring $\rightarrow$ applies mutation to **State Region** $\rightarrow$ runs side-effects.
3.  **Log:** Kernel writes the byte-offsets of mutated fields into the **Change-Log Ring** $\rightarrow$ `Atomics.notify(VERSION)`.
4.  **Notify:** UI thread (via `Atomics.waitAsync`) detects `VERSION` bump $\rightarrow$ drains Change-Log $\rightarrow$ triggers specific component re-renders via `useSyncExternalStore`.

---

## 4. Memory Layout (Normative)

**Total Allocated Size:** 512 KiB (fixed by `SAB_SIZE` in `src/schema.js`)

| Region               | Offset (Bytes) | Length (Bytes) | Purpose                                        |
| :------------------- | :------------- | :------------- | :--------------------------------------------- |
| **Header**           | 0              | 96             | Atomic control words (HEAD/TAIL/VERSION/WAKER) |
| **Command Ring**     | 96             | 32768          | SPSC slots (256 x 128 B) for incoming mutations |
| **Change-Log Ring**  | 32864          | 4096           | SPSC slots (1024 x 4 B) for mutated byte-offsets |
| **Reserved Padding** | 36960          | 4000           | Alignment for 4 KiB page boundaries            |
| **State Region**     | 40960          | 4096           | Typed fields                                   |
| **Dynamic Registry + Data** | 45056 / 49152 | 4096 / 4096 | Runtime-defined fields                  |
| **Undo Log**         | 53248          | 16384          | 128 x 128 B undo records                       |
| **Slab Heap**        | 69632          | 262144         | Variable-length data (strings/lists)           |
| **Spill Arena**      | 331776         | 131072         | Undo record payloads                           |

---

## 5. Implementation Roadmap

### Phase 1: The JS Foundation (Current Focus)

- **Step 1: Scaffolding:** Project structure, Vite config (COOP/COEP headers), and Vitest setup.
- **Step 2: Schema Engine:** Implementation of `src/schema.js` to define offsets and types.
- **Step 3: JS Kernel:** Pure JS Worker implementing the command dispatcher and side-effect engine.
- **Step 4: Client SDK:** `StateKernel` class and `createReactiveState` Proxy implementation.
- **Step 5: React Bindings:** `useWasmField` and `useWasmFields` hooks.
- **Step 6: Benchmarking:** Establishing the baseline against Zustand and Redux Toolkit.

### Phase 2: The Wasm Acceleration

- **Step 7: Rust Kernel:** Re-implementing the Kernel logic in Rust using `wasm-bindgen`.
- **Step 8: Unified Interface:** Implementing the feature-flag switch to swap JS Kernel $\leftrightarrow$ Wasm Kernel.

### Phase 3: Advanced Features

- **Step 9: Slab Allocation:** Support for variable-length data (strings/lists).
- **Step 10: Expanded Framework Support:** SolidJS and Svelte adapters.

---

## 6. Success Metrics & Acceptance Criteria

### 6.1 Functional Acceptance

- [ ] All mutations through the Proxy correctly update the SAB.
- [ ] Side-effects (e.g., derived permissions) trigger automatically.
- [ ] React components re-render **only** when their subscribed offset is modified.
- [ ] The system handles "Backpressure" (Command Ring full) by throwing `StateKernelBackpressure`.

### 6.2 Performance Acceptance

- **Selector Throughput:** StateKernel must outperform Zustand by $\ge 2\times$ at 10,000 subscribers.
- **GC Impact:** `performance.memory.usedJSHeapSize` must show significantly lower delta during high-frequency updates compared to Redux.

---

## 7. Risks & Mitigations

| Risk                  | Impact   | Mitigation                                                                           |
| :-------------------- | :------- | :----------------------------------------------------------------------------------- |
| **Browser Support**   | High     | Implement `setTimeout` polling fallback for browsers lacking `Atomics.waitAsync`.    |
| **Schema Drift**      | High     | Automated script (`gen-schema.js`) to sync JS constants with Rust bindings.          |
| **Memory Corruption** | Critical | Strict "Single-Writer" enforcement and atomic-only access for control words.         |
| **Complexity**        | Medium   | Focus on a robust "Proxy Facade" to hide low-level byte manipulation from end-users. |
