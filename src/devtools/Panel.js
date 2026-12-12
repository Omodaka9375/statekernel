/**
 * StateKernel DevTools Panel
 * In-page debugging UI - vanilla JS, mounted in shadow DOM to avoid style leakage.
 *
 * Usage:
 *   import { mountDevtools } from './src/devtools/index.js';
 *   mountDevtools(store);
 *
 * Toggle: Ctrl+Shift+S
 */

import {
  HDR,
  FIELDS,
  CMD_RING_LEN,
  LOG_RING_LEN,
  SLAB_OFFSET,
  SLAB_HEAP_OFFSET,
  SLAB_HEAP_END,
  SLAB_HDR_BUMP,
  SAB_SIZE,
} from "../schema.js";

const STYLES = `
  @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap');

  :host {
    all: initial;
    position: fixed;
    bottom: 0;
    right: 0;
    width: 380px;
    max-height: 70vh;
    z-index: 999999;
    font-family: 'Inter', -apple-system, 'Segoe UI', Roboto, sans-serif;
    font-size: 12px;
    line-height: 1.5;
    color: #e7e9ee;
  }
  .panel {
    background: #15181e;
    color: #e7e9ee;
    border: 1px solid #262b35;
    border-bottom: none;
    border-right: none;
    border-radius: 10px 0 0 0;
    box-shadow: -8px -4px 24px rgba(0, 0, 0, 0.45);
    display: flex;
    flex-direction: column;
    max-height: 70vh;
    overflow: hidden;
  }
  .header {
    background: #1a1e26;
    padding: 0.55rem 0.85rem;
    border-bottom: 1px solid #262b35;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .title {
    font-family: 'JetBrains Mono', ui-monospace, monospace;
    color: #e7e9ee;
    letter-spacing: 0;
    font-weight: 600;
    font-size: 11px;
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .title::before {
    content: '';
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #34d399;
    flex-shrink: 0;
  }
  .close {
    background: transparent;
    border: 1px solid #333a47;
    border-radius: 6px;
    color: #8b93a3;
    cursor: pointer;
    padding: 2px 8px;
    font-family: inherit;
    font-size: 11px;
    transition: color 0.15s, border-color 0.15s, background 0.15s;
  }
  .close:hover {
    color: #f87171;
    border-color: #4a3438;
    background: rgba(248, 113, 113, 0.08);
  }
  .body {
    padding: 0.65rem 0.85rem;
    overflow-y: auto;
    flex: 1;
    scrollbar-width: thin;
    scrollbar-color: #333a47 transparent;
  }
  .body::-webkit-scrollbar {
    width: 6px;
  }
  .body::-webkit-scrollbar-track {
    background: transparent;
  }
  .body::-webkit-scrollbar-thumb {
    background: #333a47;
    border-radius: 999px;
  }
  .body::-webkit-scrollbar-thumb:hover {
    background: #3d4657;
  }
  .body::-webkit-scrollbar-corner {
    background: transparent;
  }
  .section {
    margin-bottom: 1rem;
  }
  .section:last-child {
    margin-bottom: 0;
  }
  .section-title {
    font-family: 'JetBrains Mono', ui-monospace, monospace;
    color: #8b93a3;
    text-transform: none;
    font-size: 10px;
    font-weight: 500;
    letter-spacing: 0.02em;
    margin-bottom: 0.4rem;
    padding-bottom: 0.25rem;
    border-bottom: 1px solid #262b35;
  }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 0.75rem;
    padding: 2px 0;
    color: #8b93a3;
  }
  .row .key { color: #8b93a3; }
  .row .val {
    color: #e7e9ee;
    font-family: 'JetBrains Mono', ui-monospace, monospace;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .row .val.hex { color: #fbbf24; }
  .row .val.warn { color: #fbbf24; }
  .row .val.hot { color: #f87171; }
  .bar {
    width: 100%;
    height: 6px;
    background: #1a1e26;
    border: 1px solid #262b35;
    border-radius: 999px;
    position: relative;
    overflow: hidden;
    margin: 3px 0;
  }
  .bar-fill {
    height: 100%;
    background: #7c8cf8;
    border-radius: 999px;
    transition: width 0.2s;
  }
  .region-label {
    font-size: 10px;
    color: #8b93a3;
    margin-top: 4px;
  }
  .footer {
    background: #1a1e26;
    padding: 0.35rem 0.85rem;
    font-size: 10px;
    color: #5c6371;
    border-top: 1px solid #262b35;
  }
`;

/**
 * @param {import('../store.js').StateKernel} store
 */
export function createDevtoolsPanel(store) {
  // Get SAB view
  const sab = store._sab;
  const i32 = new Int32Array(sab);
  const u32 = new Uint32Array(sab);

  // Create host element with shadow DOM
  const host = document.createElement("div");
  host.id = "statekernel-devtools";
  const shadow = host.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <style>${STYLES}</style>
    <div class="panel">
      <div class="header">
        <span class="title">StateKernel DevTools</span>
        <button class="close" title="Close (Ctrl+Shift+S to reopen)">×</button>
      </div>
      <div class="body">
        <div class="section" id="state-section"></div>
        <div class="section" id="memory-section"></div>
        <div class="section" id="rings-section"></div>
        <div class="section" id="subs-section"></div>
      </div>
      <div class="footer" id="footer">Ctrl+Shift+S to toggle</div>
    </div>
  `;

  // These ids come from the innerHTML literal above. A missing one means that
  // template drifted, which is a bug - fail loudly once instead of silently
  // rendering nothing.
  const need = (
    /** @type {string} */ id,
  ) => {
    const el = shadow.getElementById(id);
    if (!el) throw new Error(`DevTools panel: missing #${id} in its own template`);
    return el;
  };
  const stateSection = need("state-section");
  const memorySection = need("memory-section");
  const ringsSection = need("rings-section");
  const subsSection = need("subs-section");

  // Escape store-provided strings before interpolating them into innerHTML:
  // user_name/user_bio are arbitrary user input and a raw value would be an
  // HTML injection vector inside the panel.
  function esc(/** @type {string} */ s) {
    return s.replace(
      /[&<>"']/g,
      (c) => /** @type {Record<string, string>} */ ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  }

  function disposePanel() {
    clearInterval(intervalId);
    for (const u of unsubs) u();
    window.removeEventListener("keydown", onKeyDown);
    host.remove();
  }

  shadow.querySelector(".close")?.addEventListener("click", disposePanel);

  let visible = true;
  function toggle() {
    visible = !visible;
    host.style.display = visible ? "" : "none";
  }

  function update() {
    if (!visible) return;

    // State view
    const stateLines = ['<div class="section-title">State Fields</div>'];
    for (const [name, def] of Object.entries(FIELDS)) {
      let valStr;
      try {
        const v = store.read(name);
        valStr =
          typeof v === "string"
            ? `"${v.slice(0, 24)}${v.length > 24 ? "…" : ""}"`
            : v.toString();
      } catch {
        valStr = "?";
      }
      const hexOff = `0x${def.offset.toString(16).toUpperCase()}`;
      stateLines.push(
        `<div class="row"><span class="key">${name} <span class="val hex">@${hexOff}</span></span><span class="val">${esc(valStr)}</span></div>`,
      );
    }
    stateSection.innerHTML = stateLines.join("");

    // Memory regions
    const cmdHead = Atomics.load(i32, HDR.CMD_HEAD >> 2);
    const cmdTail = Atomics.load(i32, HDR.CMD_TAIL >> 2);
    const cmdFill = ((cmdHead - cmdTail) / CMD_RING_LEN) * 100;
    const logHead = Atomics.load(i32, HDR.LOG_HEAD >> 2);
    const logTail = Atomics.load(i32, HDR.LOG_TAIL >> 2);
    const logFill = ((logHead - logTail) / LOG_RING_LEN) * 100;
    const slabBump = u32[(SLAB_OFFSET + SLAB_HDR_BUMP) >> 2];
    const slabUsed = Math.max(0, slabBump - SLAB_HEAP_OFFSET);
    const slabCap = SLAB_HEAP_END - SLAB_HEAP_OFFSET;
    const slabFill = (slabUsed / slabCap) * 100;
    const undoHead = Atomics.load(i32, HDR.UNDO_HEAD >> 2);
    const undoCursor = Atomics.load(i32, HDR.UNDO_CURSOR >> 2);

    memorySection.innerHTML = `
      <div class="section-title">Memory Regions</div>
      <div class="region-label">SAB total: ${(SAB_SIZE / 1024).toFixed(0)} KiB</div>
      <div class="region-label">Slab: ${slabUsed} / ${slabCap} bytes (${slabFill.toFixed(1)}%)</div>
      <div class="bar"><div class="bar-fill" style="width: ${slabFill.toFixed(1)}%"></div></div>
    `;

    ringsSection.innerHTML = `
      <div class="section-title">Ring Buffers</div>
      <div class="row"><span class="key">CMD ring</span><span class="val">${cmdHead - cmdTail} / ${CMD_RING_LEN}</span></div>
      <div class="bar"><div class="bar-fill" style="width: ${cmdFill.toFixed(1)}%"></div></div>
      <div class="row"><span class="key">LOG ring</span><span class="val">${logHead - logTail} / ${LOG_RING_LEN}</span></div>
      <div class="bar"><div class="bar-fill" style="width: ${logFill.toFixed(1)}%"></div></div>
      <div class="row"><span class="key">UNDO depth</span><span class="val">${undoCursor} (head ${undoHead})</span></div>
    `;

    // Stats + Subscribers
    const stats = store.getStats();
    const subCounts = store.getSubscriberCounts();
    let subHtml = '<div class="section-title">Subscribers</div>';
    for (const [name, count] of Object.entries(subCounts)) {
      const cls = count === 0 ? 'warn' : count > 100 ? 'hot' : '';
      subHtml += `<div class="row"><span class="key">${name}</span><span class="val ${cls}">${count}</span></div>`;
    }

    subsSection.innerHTML = `
      <div class="section-title">Stats</div>
      <div class="row"><span class="key">commands sent</span><span class="val">${stats.commandsSent}</span></div>
      <div class="row"><span class="key">events delivered</span><span class="val">${stats.eventsDelivered}</span></div>
      <div class="row"><span class="key">version</span><span class="val">${stats.lastVersion}</span></div>
      ${subHtml}
    `;
  }

  // Update on every version bump
  /** @type {Array<() => void>} */
  const unsubs = [];
  for (const name of Object.keys(FIELDS)) {
    unsubs.push(store.subscribe(name, update));
  }

  // Also refresh on a 30Hz timer for ring buffer + slab metrics
  const intervalId = setInterval(update, 1000 / 30);

  // Initial render
  update();

  // Keyboard shortcut
  /** @param {KeyboardEvent} e */
  function onKeyDown(e) {
    if (e.ctrlKey && e.shiftKey && e.key === "S") {
      e.preventDefault();
      toggle();
    }
  }
  window.addEventListener("keydown", onKeyDown);

  return {
    host,
    update,
    toggle,
    dispose: disposePanel,
  };
}
