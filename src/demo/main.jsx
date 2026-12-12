import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { StateKernel } from "../store.js";
import { App } from "./App.jsx";
import { mountDevtools } from "../devtools/index.js";

// Create global store instance
const store = new StateKernel();

// Wait for kernel ready before rendering
store.ready().then(() => {
  const el = document.getElementById("root");
  if (!el) throw new Error('demo: missing mount node "#root"');
  const root = createRoot(el);
  root.render(
    <StrictMode>
      <App store={store} />
    </StrictMode>,
  );

  // Mount devtools panel (toggle with Ctrl+Shift+S)
  mountDevtools(store);
}).catch((err) => {
  // Kernel boot failure must not surface as an unhandled rejection with a
  // blank page.
  document.body.textContent = `Failed to start the demo: ${err instanceof Error ? err.message : String(err)}`;
  console.error(err);
});
