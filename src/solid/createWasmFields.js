import { createStore } from "solid-js/store";
import { onCleanup } from "solid-js";

/**
 * Subscribe to multiple StateKernel fields in a SolidJS context.
 * @template {string[]} T
 * @param {import('../store.js').StateKernel} store
 * @param {T} fields
 * @returns {Record<T[number], number | string | boolean | readonly number[]>} Solid store proxy
 */
export function createWasmFields(store, fields) {
  /** @type {Record<string, number | string | boolean | readonly number[]>} */
  const initial = {};
  for (const f of fields) {
    initial[f] = store.read(f);
  }
  const [state, setState] = createStore(initial);

  const unsubs = fields.map((f) =>
    store.subscribe(f, () => {
      setState(/** @type {string} */ (f), store.read(f));
    }),
  );

  onCleanup(() => {
    for (const u of unsubs) u();
  });

  return /** @type {Record<T[number], number | string | boolean | readonly number[]>} */ (state);
}
