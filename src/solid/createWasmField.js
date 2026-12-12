import { createSignal, onCleanup } from "solid-js";

/**
 * Subscribe to a single StateKernel field in a SolidJS context.
 * @param {import('../store.js').StateKernel} store
 * @param {string} fieldName
 * @returns {() => number | string | boolean | readonly number[]} Solid signal accessor
 */
export function createWasmField(store, fieldName) {
  const [value, setValue] = createSignal(store.read(fieldName));
  const unsub = store.subscribe(fieldName, () => {
    setValue(store.read(fieldName));
  });
  onCleanup(unsub);
  return value;
}
