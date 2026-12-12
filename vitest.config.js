import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const solidClient = fileURLToPath(
  new URL("./node_modules/solid-js/dist/solid.js", import.meta.url),
);
const solidStore = fileURLToPath(
  new URL("./node_modules/solid-js/store/dist/store.js", import.meta.url),
);

export default defineConfig({
  // Same JSX transform as vite.config.js — without it, .jsx test files compile
  // to React.createElement and blow up with "React is not defined".
  plugins: [react()],
  resolve: {
    alias: [
      // solid-js resolves to its SERVER build under Node (createEffect is a
      // no-op there). Alias to the client build so the Solid adapter tests
      // exercise real signals without needing vite-plugin-solid. Regex form so
      // "solid-js/store" is not swallowed by the "solid-js" prefix match.
      {
        find: /^solid-js\/store$/,
        replacement: solidStore,
      },
      {
        find: /^solid-js$/,
        replacement: solidClient,
      },
    ],
  },
  test: {
    environment: "happy-dom",
    globals: false,
    poolOptions: { threads: { singleThread: true } },
    server: {
      deps: { inline: ["react"] },
    },
  },
});
