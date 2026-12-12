/**
 * Kernel worker entry that boots the RUST kernel inside Node's worker_threads —
 * used by tests/parity.test.js (R3) only.
 *
 * The wasm module is loaded from rust-kernel/pkg-node (wasm-pack --target
 * nodejs). That pkg is CommonJS and self-instantiates at require time, so it
 * must be loaded with createRequire — a dynamic `import()` would wrap it in a
 * default export and `mod.default` would be the module object, not the init
 * function (which does not exist for this target anyway).
 */

import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import { resolve } from "node:path";

if (!parentPort) throw new Error("kernel.worker.rust.node: no parentPort");

const require = createRequire(import.meta.url);
const mod = require(resolve(import.meta.dirname, "../../rust-kernel/pkg-node/statekernel.js"));

parentPort.on("message", (/** @type {{ type?: string, sab?: SharedArrayBuffer }} */ data) => {
  if (data.type !== "init") return;
  if (!data.sab) throw new Error("kernel.worker.rust.node: init message carried no SAB");

  mod.boot(data.sab);
  // Blocks this worker thread forever (or until HDR.SHUTDOWN), like the JS
  // kernel's runLoop blocks its worker.
  mod.run_loop();
});
