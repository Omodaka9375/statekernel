/**
 * `performance.memory` is a non-standard Chromium-only extension, so the DOM lib
 * types do not declare it. One typed accessor here, used by every B3 variant,
 * keeps that cast in a single auditable place rather than in a suppression
 * comment per call site.
 *
 * @returns {number} used JS heap in bytes, or 0 where the API is unavailable
 */
export function usedJSHeapSize() {
  const perf = /** @type {{ memory?: { usedJSHeapSize?: number } }} */ (
    /** @type {unknown} */ (performance)
  );
  return perf.memory?.usedJSHeapSize ?? 0;
}

/**
 * Force a full GC when the engine exposes `globalThis.gc` (Chrome/Edge launched
 * with `--js-flags="--expose-gc"`). Without that flag this is a NO-OP and the
 * B3 heap-delta windows are left to the engine's own GC schedule - the median
 * of N repetitions is what saves the numbers then, not this call.
 *
 * @returns {boolean} true when a real forced GC ran
 */
export function forceGC() {
  const g = /** @type {{ gc?: () => void }} */ (
    /** @type {unknown} */ (globalThis)
  );
  if (typeof g.gc === "function") {
    g.gc();
    return true;
  }
  return false;
}
