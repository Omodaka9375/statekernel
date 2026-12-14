import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `--mode rust` (pnpm bench:rust) boots the Rust/Wasm kernel in the worker;
// the default (pnpm bench) boots the JS kernel. kernel-boot.js reads
// import.meta.env.VITE_KERNEL, which is inlined at build/serve time, so it
// must be defined here — there is no .env file doing it.
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  root: "src/bench",
  define: {
    "import.meta.env.VITE_KERNEL": JSON.stringify(mode === "rust" ? "rust" : "js"),
  },
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    port: 5174,
  },
  worker: { format: "es" },
}));
