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
