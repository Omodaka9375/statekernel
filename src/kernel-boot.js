/**
 * Kernel boot: picks the JS or Rust/Wasm implementation for a given SAB.
 *
 * Side-effect-free on purpose. The two entries below are the only callers, and
 * each wires up the message source its environment provides:
 *   - `src/kernel.worker.js`                 → browser `self.onmessage`
 *   - `tests/fixtures/kernel.worker.node.js` → Node `parentPort`
 *
 * Keeping `node:worker_threads` out of the browser entry is not cosmetic: a
 * top-level `await import("node:worker_threads")` here made `vite build` fail
 * outright ("Top-level await is not available in the configured target").
 */

import { init as initJsKernel } from "./kernel-js.js";

/**
 * @param {SharedArrayBuffer} sab
 */
export async function initKernel(sab) {
  const wantRust =
    typeof import.meta !== "undefined" && import.meta.env?.VITE_KERNEL === "rust";

  // Loud marker: bench and demo must be able to prove which kernel booted;
  // the silent JS fallback below has masked misconfigured --mode runs before.
  console.info(`[kernel] booting ${wantRust ? "Rust/Wasm" : "JS"} kernel`);

  if (wantRust) {
    try {
      const mod = await import(
        /* @vite-ignore */
        "../rust-kernel/pkg/statekernel.js"
      );
      await mod.default();
      mod.boot(sab);
      mod.run_loop();
      console.info("[kernel] Rust/Wasm kernel booted");
      return;
    } catch (err) {
      console.warn(
        "[kernel] Rust kernel unavailable, falling back to JS:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  initJsKernel(sab);
}
