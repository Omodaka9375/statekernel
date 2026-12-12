import { createDevtoolsPanel } from "./Panel.js";

/**
 * Mount the StateKernel DevTools panel into the document.
 * Returns a dispose function.
 *
 * @param {import('../store.js').StateKernel} store
 * @param {{ autoMount?: boolean }} [opts]
 * @returns {{ host: HTMLElement, dispose: () => void, toggle: () => void }}
 */
export function mountDevtools(store, opts = {}) {
  if (typeof document === "undefined") {
    throw new Error("mountDevtools requires a browser environment");
  }

  const panel = createDevtoolsPanel(store);

  if (opts.autoMount !== false) {
    document.body.appendChild(panel.host);
  }

  return {
    host: panel.host,
    dispose: panel.dispose,
    toggle: panel.toggle,
  };
}
