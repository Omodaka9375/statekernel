import { Worker as NodeWorker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The subset of the browser Worker API that StateKernel actually uses, plus the
 * Node worker handle for cleanup.
 * @typedef {Object} AdapterWorker
 * @property {(data: any) => void} postMessage
 * @property {() => void} terminate
 * @property {(type: string, handler: (e: any) => void) => void} addEventListener
 * @property {(type: string, handler: (e: any) => void) => void} removeEventListener
 * @property {((e: any) => void) | null} onmessage
 * @property {((e: any) => void) | null} onerror
 * @property {NodeWorker} _nodeWorker
 */

/**
 * Create a kernel worker that works in both Node and browser environments.
 * Node's worker_threads needs `"module"` as a string rather than the browser
 * Worker's `type: "module"` descriptor.
 * @returns {AdapterWorker}
 */
export function createKernelWorker(/** @type {{ kernel?: "js" | "rust" }} */ opts = {}) {
  const kernel = opts.kernel ?? "js";
  const workerPath = resolve(
    __dirname,
    kernel === "rust" ? "kernel.worker.rust.node.js" : "kernel.worker.node.js",
  );

  const worker = new NodeWorker(workerPath, /** @type {any} */ ({ type: "module" }));

  // Adapt to match browser Worker API
  return {
    /** @param {any} data */
    postMessage: (data) => worker.postMessage(data),
    terminate: () => worker.terminate(),
    /**
     * @param {string} type
     * @param {(e: any) => void} handler
     */
    addEventListener: (type, handler) => {
      if (type === "message") {
        worker.on("message", (/** @type {any} */ data) => handler({ data }));
      } else if (type === "error") {
        worker.on("error", handler);
      }
    },
    removeEventListener: () => {
      // Simplified - not fully implemented for tests
    },
    onmessage: null,
    onerror: null,
    _nodeWorker: worker, // Expose for cleanup
  };
}

/**
 * Wait for kernel to be ready
 * @param {Int32Array} i32 - Int32Array view of SAB
 * @param {number} hdrReady - Byte offset of READY flag
 * @param {number} timeout - Max wait time in ms
 * @returns {Promise<boolean>}
 */
export async function waitForReady(i32, hdrReady, timeout = 1000) {
  const start = Date.now();
  const wordIndex = hdrReady >> 2;

  while (Date.now() - start < timeout) {
    if (Atomics.load(i32, wordIndex) === 1) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}
