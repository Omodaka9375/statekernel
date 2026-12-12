# StateKernel Architecture

## System Components

1. **The State Region (SAB):** The raw memory containing the Command Ring, Change-Log Ring, and the structured State Data.

2. **The Kernel (Worker):** An isolated thread that listens for commands, performs mutations, executes side-effects, and logs changes.

3. **The Client SDK (UI Thread):** A lightweight layer providing a `Proxy` facade for developer ergonomics and a subscription engine for React.

4. **The Communication Protocol:** An Atomic-based SPSC (Single-Producer, Single-Consumer) ring buffer system for ultra-low latency messaging.

## Data Flow Diagram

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

## Mutation Lifecycle

1. **Command:** UI thread fills every slot of the batch (header + continuations), then publishes with a single `Atomics.store` to `CMD_HEAD`, then `Atomics.exchange(WAKER, 1)` — notifying only when that exchange returns 0, i.e. the kernel is actually parked.

2. **Process:** Kernel wakes → drains Command Ring → applies mutation to State Region → runs side-effects.

3. **Log:** Kernel writes the byte-offsets of mutated fields into the Change-Log Ring → `Atomics.notify(VERSION)`.

4. **Notify:** UI thread (via `Atomics.waitAsync`) detects VERSION bump → drains Change-Log → triggers specific component re-renders via `useSyncExternalStore`.

## Key Invariants

- **Single Writer in steady state:** Only the Kernel writes to state bytes and derived fields. `store.restore()` is the one sanctioned exception: a controlled bulk operation permitted only while the command ring is idle (`CMD_HEAD === CMD_TAIL`); it throws otherwise. See `docs/PROTOCOL.md` §Concurrency Protocol.
- **Monotonic Indexes:** Ring buffer HEAD/TAIL counters only increase (power-of-two lengths, so wrap via bitmask at read time)
- **Writes-before-Publish:** Producer fully populates every slot of a batch before the single atomic store to HEAD
- **No Allocation in Hot Path:** No `new` in `_emit`, `#drainLog`, or `processCommand` after init. `copyWithin` / `subarray` on SAB-backed views are permitted — they do not allocate a new buffer.

## Phase Progression

- **Phase 1:** Pure JS Kernel
- **Phase 2:** Rust → Wasm Kernel — full port of every opcode, locked by `tests/parity.test.js` (one behaviour script, both kernels, 22 tests each). Select with `VITE_KERNEL=rust`; build with `pnpm build:rust`.
- **Phase 3:** Slab allocator for variable-length data — done
