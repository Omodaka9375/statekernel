# DevTools Panel

StateKernel ships with an in-page DevTools panel for inspecting state, memory regions, and ring buffers in real time. No browser extension required.

## Usage

```js
import { mountDevtools } from "statekernel/devtools";
const store = new StateKernel();
await store.ready();
mountDevtools(store);
```

The panel mounts as a floating overlay in the bottom-right corner. Toggle visibility with **Ctrl+Shift+S**.

## What It Shows

### State Fields

Each schema field with:

- Field name + memory offset (hex)
- Current value (string truncated to 24 chars)

### Memory Regions

- Total SAB size
- Slab heap usage (bytes + percentage)
- Visual fill bar

### Ring Buffers

- CMD ring fill: pending commands / capacity
- LOG ring fill: pending offsets / capacity
- UNDO depth: cursor position + head

### Stats

- Total commands sent
- Total events delivered
- Current version number

## Implementation

- **Shadow DOM** — completely isolated styles, no leakage into host page
- **30 Hz refresh** — passive polling of ring buffer atomics
- **Subscription-driven** — state field updates via `store.subscribe` callbacks
- **Vanilla JS** — no React/Solid/Svelte dependency
- **~5 KB** — minimal footprint

## API

```js
const panel = mountDevtools(store, { autoMount: true });
panel.toggle(); // show/hide
panel.dispose(); // unmount completely
```

## Limitations

- Single store per page (devtools is global)
- Polling-based slab/ring metrics may briefly lag mutations by ~33ms
- Not optimized for very high mutation rates (>10k/sec)
