# Framework Adapters

StateKernel ships with first-class bindings for React, SolidJS, and Svelte. All adapters share the same core: `store.subscribe(field, cb)` and `store.read(field)`.

> **Import paths.** `package.json` now carries an `exports` map, so once the
> package is published, subpath specifiers resolve:
> `import { useWasmField } from "statekernel/react"`. While working inside
> this repo (before publishing), import relatively, e.g.
> `import { useWasmField } from "../src/react/index.js"`, or use a bundler
> alias. `react` is a `peerDependency` (plus a devDependency for the repo's own
> demo/tests).

## React

```js
import { useWasmField, useWasmFields } from "statekernel/react";

function Counter({ store }) {
  const counter = useWasmField(store, "counter");
  return <span>{counter}</span>;
}
```

- Uses `useSyncExternalStore` for tearing-free reads
- Subscriber lifecycle tied to component mount/unmount
- Multiple-field variant returns a memoized object reference

## SolidJS

```js
import { createWasmField, createWasmFields } from "statekernel/solid";

function Counter(props) {
  const counter = createWasmField(props.store, "counter");
  return <span>{counter()}</span>;
}
```

- `createWasmField` returns a Solid Signal accessor
- `createWasmFields` returns a Solid Store proxy
- Auto-cleanup via `onCleanup`

## Svelte

```svelte
<script>
  import { wasmField } from "statekernel/svelte";
  export let store;
  const counter = wasmField(store, "counter");
</script>

<span>{$counter}</span>
```

- `wasmField` returns a Svelte Readable (the `{ subscribe }` contract)
- Compatible with `$store` syntax for auto-subscription
- `wasmFields` returns an object-shaped Readable

## Render Isolation

All three adapters preserve offset-keyed isolation: components only re-render when their subscribed field changes. Updating the counter does NOT re-render components subscribed to `user_name`.

## Test Coverage

| Adapter | Tests | Location               |
| ------- | ----- | ---------------------- |
| React   | 7     | `tests/react.test.jsx` |
| SolidJS | 4     | `tests/solid.test.js`  |
| Svelte  | 6     | `tests/svelte.test.js` |

## Framework Dependencies

In this repo the frameworks are ordinary `devDependencies` (there is no
`peerDependencies` field because nothing is published):

- `react >=18` (for `useSyncExternalStore`)
- `solid-js >=1.8` (the only framework the tests import directly)
- `svelte` — **removed from devDependencies** (N6): `src/svelte/*` implements
  the `Readable` contract by hand, so the package was never imported.
  Re-add it only if the adapter starts using real Svelte tooling.
