import { useSyncExternalStore } from "react";

/**
 * Subscribe to a single StateKernel field.
 * @param {import('../store.js').StateKernel} store
 * @param {string} fieldName
 * @returns {number | string | boolean | readonly number[]}
 */
export function useWasmField(store, fieldName) {
  return useSyncExternalStore(
    (onStoreChange) => store.subscribe(fieldName, onStoreChange),
    () => store.read(fieldName),
    () => store.read(fieldName), // Server snapshot (same as client for SAB)
  );
}
