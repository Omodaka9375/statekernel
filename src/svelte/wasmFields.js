/**
 * Wrap multiple StateKernel fields as a single Svelte Readable store.
 * Emits the full object on any constituent field change.
 *
 * @param {import('../store.js').StateKernel} store
 * @param {string[]} fields
 * @returns {{ subscribe(cb: (value: Record<string, number | string | boolean | readonly number[]>) => void): () => void }}
 */
export function wasmFields(store, fields) {
  return {
    subscribe(run) {
      /** @returns {Record<string, number | string | boolean | readonly number[]>} */
      const snapshot = () => {
        /** @type {Record<string, number | string | boolean | readonly number[]>} */
        const obj = {};
        for (const f of fields) obj[f] = store.read(f);
        return obj;
      };

      run(snapshot());

      const unsubs = fields.map((f) =>
        store.subscribe(f, () => run(snapshot())),
      );

      return () => {
        for (const u of unsubs) u();
      };
    },
  };
}
