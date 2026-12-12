/**
 * Wrap a StateKernel field as a Svelte Readable store.
 * Implements the `{ subscribe(cb) => unsubscribe }` contract.
 *
 * @param {import('../store.js').StateKernel} store
 * @param {string} fieldName
 * @returns {{ subscribe(cb: (value: number | string | boolean | readonly number[]) => void): () => void }}
 */
export function wasmField(store, fieldName) {
  return {
    subscribe(run) {
      // Call immediately with current value (Svelte contract)
      run(store.read(fieldName));
      const unsub = store.subscribe(fieldName, () => {
        run(store.read(fieldName));
      });
      return unsub;
    },
  };
}
