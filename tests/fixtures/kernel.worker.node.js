/**
 * Kernel worker entry for Node's `worker_threads` — used by the test suite only.
 *
 * This is the sibling of `src/kernel.worker.js` (the browser entry). It lives in
 * tests/ so the shipped bundle can never pull `node:worker_threads` into it:
 * a top-level `await import("node:worker_threads")` in the browser entry is what
 * made `vite build` fail.
 */

import { initKernel } from "../../src/kernel-boot.js";
import { parentPort } from "node:worker_threads";

if (!parentPort) throw new Error("kernel.worker.node: no parentPort");

parentPort.on("message", (/** @type {{ type?: string, sab?: SharedArrayBuffer }} */ data) => {
  if (data.type !== "init") return;
  if (!data.sab) throw new Error("kernel.worker.node: init message carried no SAB");
  initKernel(data.sab);
});
