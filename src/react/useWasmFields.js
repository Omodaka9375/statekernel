import { useSyncExternalStore, useCallback, useMemo, useRef } from "react";

/**
 * Subscribe to multiple StateKernel fields.
 *
 * List fields read as `readonly number[]`; the store memoizes those arrays so
 * the reference is stable while the list is unchanged, which is what makes the
 * identity comparison below correct.
 * @template {string[]} T
 * @param {import('../store.js').StateKernel} store
 * @param {T} fields
 * @returns {Record<T[number], number | string | boolean | readonly number[]>}
 */
export function useWasmFields(store, fields) {
  // Memoize fields array to prevent unnecessary re-subscriptions
  const fieldKeys = useMemo(() => fields.join(","), [fields]);

  // Cache last snapshot to maintain referential equality when values unchanged
  const cacheRef = useRef(
    /** @type {Record<string, number | string | boolean | readonly number[]> | null} */ (null),
  );

  const subscribe = useCallback(
    /** @param {() => void} onStoreChange */
    (onStoreChange) => {
      const unsubscribes = fields.map((f) => store.subscribe(f, onStoreChange));
      return () => unsubscribes.forEach((unsub) => unsub());
    },
    [store, fieldKeys],
  );

  /** @returns {Record<string, number | string | boolean | readonly number[]>} */
  const getSnapshot = useCallback(() => {
    // A changed key set must invalidate the cached object: a different list
    // would otherwise keep returning stale keys (every overlapping field
    // compares equal, so `changed` would never flip and the removed key
    // would survive forever), which breaks the useSyncExternalStore contract.
    // Compare the joined keys, not just the length: ["a","b"] -> ["b","c"]
    // has the same length but a different key set.
    if (cacheRef.current && Object.keys(cacheRef.current).join() !== fieldKeys) {
      cacheRef.current = null;
    }

    const result = /** @type {Record<string, number | string | boolean | readonly number[]>} */ ({});
    let changed = cacheRef.current === null;

    for (const f of fields) {
      const val = store.read(f);
      result[f] = val;
      if (!changed && cacheRef.current && cacheRef.current[f] !== val) {
        changed = true;
      }
    }

    if (changed) {
      cacheRef.current = result;
    }

    // Non-null: cacheRef starts as null and `changed` is then true, so every
    // reachable path above has assigned it.
    return /** @type {Record<string, number | string | boolean | readonly number[]>} */ (cacheRef.current);
  }, [store, fieldKeys]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
