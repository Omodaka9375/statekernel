/**
 * StateKernel Kernel Worker - browser entry.
 *
 * Node's worker_threads entry lives in
 * `tests/fixtures/kernel.worker.node.js`, deliberately separate: importing
 * `node:worker_threads` from this file breaks `vite build` (see kernel-boot.js).
 */

import { initKernel } from "./kernel-boot.js";

self.onmessage = (/** @type {MessageEvent} */ e) => {
  const data = /** @type {{ type?: string, sab?: SharedArrayBuffer }} */ (e.data);
  if (data.type !== "init") return;
  // Throw rather than no-op: a missing SAB here would otherwise leave the client
  // waiting on ready() with nothing ever arriving.
  if (!data.sab) throw new Error("kernel.worker: init message carried no SAB");
  initKernel(data.sab);
};
