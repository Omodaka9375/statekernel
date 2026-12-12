/**
 * React's `CSSProperties` has no index signature, so a CSS custom property
 * (`--card-accent`) is not assignable to it. One cast in one helper beats a
 * suppression comment in every card.
 *
 * @param {string} accent
 * @param {import("react").CSSProperties} [extra]
 * @returns {import("react").CSSProperties}
 */
export function cardStyle(accent, extra) {
  return /** @type {import("react").CSSProperties} */ (
    /** @type {Record<string, string>} */ ({ "--card-accent": accent, ...extra })
  );
}
