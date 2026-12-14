# StateKernel

High-performance state management runtime using SharedArrayBuffer. State lives in linear memory managed by a dedicated Kernel Worker, enabling zero GC pressure, O(1) selectors, and offset-keyed reactivity.

## Features

- **Linear Memory:** State resides in a single 1 MiB SharedArrayBuffer
- **Single Writer:** The Kernel Worker is the sole writer of state bytes in steady state
- **Zero-Copy Reads:** UI thread reads directly via TypedArray views
- **Offset-Keyed Subscriptions:** Components re-render only when their specific memory offset changes
- **Undo/Redo:** 100-deep window with variable-length payloads spilled to a dedicated arena; `beginCheckpoint()`/`endCheckpoint()` group mutations into one step
- **Runtime Schema:** `defineField()` adds dynamic fields without recompiling the layout
- **Persistence:** `snapshot()`/`restore()` plus IndexedDB `persist()`/`hydrate()`
- **Adapters:** React (`useSyncExternalStore`), Solid (signals), Svelte (Readable)
- **Two Kernels:** JavaScript by default, Rust/Wasm via `VITE_KERNEL=rust`, locked by a shared parity suite

## Quick Start

```bash
pnpm install
pnpm dev      # http://localhost:5173
pnpm test
pnpm bench    # http://localhost:5174
```

## Rust/Wasm kernel

The Rust kernel is a drop-in replacement selected by `VITE_KERNEL=rust`
(`src/kernel-boot.js` falls back to JS when the pkg is missing).

```bash
pnpm build:rust       # builds BOTH pkgs: pkg (web) + pkg-node (tests)
pnpm test -- tests/parity.test.js   # same behaviour script on both kernels
```

`tests/parity.test.js` is the R3 lock: one behaviour script, two kernels.
The Rust half skips loudly if `rust-kernel/pkg-node` has not been built.
Requires `wasm-pack` (`cargo install wasm-pack`).

## 50-Line Demo

Import paths below are package-style (`statekernel/react`); inside this repo,
use relative paths (`./src/store.js`, `./src/react/index.js`) until published.

```jsx
import React from "react";
import { createRoot } from "react-dom/client";
import { StateKernel } from "statekernel";
import { useWasmField } from "statekernel/react";

const store = new StateKernel();
await store.ready();

function Counter() {
  const counter = useWasmField(store, "counter");
  return (
    <div>
      <h1>Count: {counter}</h1>
      <button onClick={() => store.incrementCounter()}>++</button>
    </div>
  );
}

function UserName() {
  const name = useWasmField(store, "user_name");
  return (
    <input value={name} onChange={(e) => store.setUserName(e.target.value)} />
  );
}

function Permissions() {
  const perms = useWasmField(store, "permissions");
  return (
    <span>
      Adult: {perms & 1 ? "✓" : "✗"} | Named: {perms & 2 ? "✓" : "✗"} | Elder:{" "}
      {perms & 4 ? "✓" : "✗"}
    </span>
  );
}

function App() {
  return (
    <>
      <Counter />
      <UserName />
      <Permissions />
    </>
  );
}

createRoot(document.getElementById("root")).render(<App />);
```

## API

### StateKernel

```js
const store = new StateKernel();
await store.ready();

store.read("counter"); // number
store.read("user_name"); // string

store.incrementCounter();
store.setUserName("Alice");
store.setUserAge(25);
store.reset();

// Group mutations into ONE kernel wake (one CMD_HEAD publish + one notify).
// Nested calls join the outer batch; commands written before a throw are
// still flushed, then the error propagates.
store.batch(() => {
  for (let i = 0; i < 100; i++) store.incrementCounter();
});

const unsub = store.subscribe("counter", callback);
store.dispose();
```

### Undo, checkpoints, dynamic fields, persistence

```js
store.undo();
store.redo();
store.getUndoDepth(); // { retained, max: 100 }

store.beginCheckpoint(); // mutations in between record no undo entries
store.incrementCounter();
store.endCheckpoint();   // one undo() unwinds the whole group

await store.defineField("level", "u32"); // runtime schema: u32/str/slab/f32/f64/i32/bool
store.setDynamic("level", 42);
store.readDynamic("level"); // 42

const snap = store.snapshot(); // Uint8Array; throws mid-batch
store.restore(snap);           // requires an idle command ring
await store.persist();         // IndexedDB round-trip (persist + hydrate)
await store.hydrate();
```

### Numbers, booleans, dates, string lists, JSON

```js
store.setPrice(19.99);      // f64, full double precision
store.setBalance(-3.5);     // f32
store.setDelta(-7);         // signed i32
store.setActive(true);      // bool, stored as u32 0/1

store.setDate(new Date());  // f64 epoch ms; getDate() -> Date | null (0 = unset)

store.setTags(["alpha", "beta"]);  // string array in the `tags` slab
store.getTags();                   // ["alpha", "beta"]

// Anything JSON-serializable (null, undefined, nested objects, string arrays)
store.setJson("user_bio", { roles: ["admin", "dev"], note: null });
store.getJson("user_bio"); // { roles: [...], note: null }
```

### React Hooks

```js
import { useWasmField, useWasmFields } from "statekernel/react";

const counter = useWasmField(store, "counter");
const { user_name, user_age } = useWasmFields(store, ["user_name", "user_age"]);
```

## Memory Layout

<!-- GENERATED by `node scripts/gen-schema.js --markdown` (npm run gen:layout). Do not hand-edit numbers. -->

| Region           |  Offset |  Size (B) | Contents                                          |
| ---------------- | ------: | --------: | ------------------------------------------------- |
| Header           |       0 |        96 | Atomic control words                              |
| CMD ring         |      96 |    131072 | 1024 × 128 B — UI → kernel commands                |
| LOG ring         |  131168 |      4096 | 1024 × 4 B — kernel → UI changed byte offsets      |
| State            |  139264 |       136 | Fixed schema fields                               |
| Dyn registry     |  143360 |      4096 | 256 × 16 B — runtime-defined fields                |
| Dyn data         |  147456 |      4096 | Backing bytes for dynamic fields                  |
| Undo log         |  151552 |    16384 | 128 × 128 B, depth capped at 100                  |
| Slab heap        |  167936 |    262144 | Size-classed allocator for `str`/`slab`/`list`     |
| Undo spill arena |  430080 |    618496 | Full pre/post state for oversized undo records     |

Run `pnpm gen:layout` to regenerate this table from `src/schema.js`.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Protocol](docs/PROTOCOL.md)
- [Undo & Checkpoints](docs/UNDO.md)
- [Adapters](docs/ADAPTERS.md)
- [Benchmarks](docs/BENCH.md)
- [Demo Walkthrough](docs/DEMO.md)
- [Completion Plan](docs/COMPLETION-PLAN.md)

## Browser Requirements

Chrome ≥92, Firefox ≥95, Safari ≥15.2. Requires COOP/COEP headers (configured in Vite).

## License

MIT
