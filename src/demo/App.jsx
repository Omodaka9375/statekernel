import { UserName } from "./components/UserName.jsx";
import { UserAge } from "./components/UserAge.jsx";
import { Counter } from "./components/Counter.jsx";
import { Permissions } from "./components/Permissions.jsx";
import { UserBio } from "./components/UserBio.jsx";
import { UndoControls } from "./components/UndoControls.jsx";
import { SAB_SIZE } from "../schema.js";

/**
 * @param {{ store: import('../store.js').StateKernel }} props
 */
export function App({ store }) {
  return (
    <>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap');

        :root {
          --bg: #0e1014;
          --surface: #15181e;
          --surface-2: #1a1e26;
          --border: #262b35;
          --border-strong: #333a47;
          --text: #e7e9ee;
          --muted: #8b93a3;
          --accent: #7c8cf8;
          --accent-soft: rgba(124, 140, 248, 0.12);
          --green: #34d399;
          --amber: #fbbf24;
          --violet: #a78bfa;
          --red: #f87171;
          --radius: 10px;
          --font-ui: 'Inter', -apple-system, 'Segoe UI', Roboto, sans-serif;
          --font-mono: 'JetBrains Mono', ui-monospace, 'Cascadia Mono', monospace;
        }

        * {
          box-sizing: border-box;
          margin: 0;
          padding: 0;
        }

        body {
          font-family: var(--font-ui);
          background: var(--bg);
          color: var(--text);
          min-height: 100vh;
          line-height: 1.55;
          -webkit-font-smoothing: antialiased;
        }

        .app {
          max-width: 960px;
          margin: 0 auto;
          padding: 2.5rem 2rem 3rem;
        }

        .header {
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
          gap: 1rem;
          padding-bottom: 1.25rem;
          margin-bottom: 1.75rem;
          border-bottom: 1px solid var(--border);
        }

        .header h1 {
          font-size: 1.35rem;
          font-weight: 650;
          letter-spacing: -0.01em;
          color: var(--text);
        }

        .header .subtitle {
          font-size: 0.8rem;
          color: var(--muted);
          margin-top: 0.2rem;
          letter-spacing: 0;
        }

        .header-meta {
          font-family: var(--font-mono);
          font-size: 0.7rem;
          color: var(--muted);
          white-space: nowrap;
        }

        .grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
          gap: 1.25rem;
        }

        .card {
          background: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          position: relative;
          overflow: hidden;
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
        }

        .card::before {
          content: '';
          position: absolute;
          top: 0;
          left: 0;
          right: 0;
          height: 2px;
          background: var(--card-accent, var(--accent));
          opacity: 0.55;
        }

        .card-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 1rem 1.1rem 0.6rem;
        }

        .card-label {
          font-family: var(--font-mono);
          font-size: 0.75rem;
          font-weight: 500;
          color: var(--text);
        }

        .card-offset {
          font-family: var(--font-mono);
          font-size: 0.65rem;
          color: var(--muted);
        }

        .card-body {
          padding: 0.25rem 1.1rem 1.1rem;
        }

        .render-badge {
          position: absolute;
          top: 0.65rem;
          right: 1.1rem;
          font-family: var(--font-mono);
          font-size: 0.62rem;
          padding: 0.1rem 0.45rem;
          background: var(--surface-2);
          border: 1px solid var(--border);
          border-radius: 999px;
          color: var(--muted);
        }

        .render-badge span {
          color: var(--amber);
          font-weight: 500;
        }

        .input-field {
          width: 100%;
          padding: 0.6rem 0.75rem;
          font-family: var(--font-ui);
          font-size: 0.9rem;
          background: var(--surface-2);
          border: 1px solid var(--border);
          border-radius: 8px;
          color: var(--text);
          outline: none;
          transition: border-color 0.15s, box-shadow 0.15s;
        }

        .input-field:focus {
          border-color: var(--accent);
          box-shadow: 0 0 0 3px var(--accent-soft);
        }

        .input-field::placeholder {
          color: var(--muted);
          opacity: 0.6;
        }

        .value-display {
          font-family: var(--font-mono);
          font-size: 2.25rem;
          font-weight: 500;
          font-variant-numeric: tabular-nums;
          color: var(--text);
          margin: 0.25rem 0 0.5rem;
        }

        .btn {
          padding: 0.55rem 1.1rem;
          font-family: var(--font-ui);
          font-size: 0.82rem;
          font-weight: 500;
          letter-spacing: 0;
          background: var(--surface-2);
          border: 1px solid var(--border-strong);
          border-radius: 8px;
          color: var(--text);
          cursor: pointer;
          transition: background 0.15s, border-color 0.15s;
        }

        .btn:hover:not(:disabled) {
          background: #232834;
          border-color: #3d4657;
        }

        .btn:active:not(:disabled) {
          transform: scale(0.98);
        }

        .btn:disabled {
          opacity: 0.35;
          cursor: default;
        }

        .btn-primary {
          background: var(--accent);
          border-color: var(--accent);
          color: #0e1014;
        }

        .btn-primary:hover:not(:disabled) {
          background: #8d9bfa;
          border-color: #8d9bfa;
        }

        .btn-danger {
          color: var(--red);
          border-color: color-mix(in srgb, var(--red) 35%, var(--border));
        }

        .btn-danger:hover:not(:disabled) {
          background: color-mix(in srgb, var(--red) 10%, var(--surface-2));
          border-color: color-mix(in srgb, var(--red) 55%, var(--border));
        }

        .permission-grid {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 0.5rem;
        }

        .permission-flag {
          padding: 0.6rem 0.5rem;
          text-align: center;
          font-size: 0.7rem;
          font-weight: 500;
          border-radius: 8px;
          background: var(--surface-2);
          border: 1px solid var(--border);
          color: var(--muted);
          transition: all 0.2s;
        }

        .permission-flag small {
          display: block;
          font-size: 0.6rem;
          font-weight: 400;
          margin-top: 0.15rem;
          opacity: 0.75;
        }

        .permission-flag.active {
          background: color-mix(in srgb, var(--flag-color, var(--green)) 14%, var(--surface-2));
          border-color: var(--flag-color, var(--green));
          color: var(--flag-color, var(--green));
        }

        .permission-flag.adult { --flag-color: var(--green); }
        .permission-flag.named { --flag-color: var(--amber); }
        .permission-flag.elder { --flag-color: var(--violet); }

        .hex-badge {
          display: inline-block;
          font-family: var(--font-mono);
          font-size: 0.7rem;
          padding: 0.2rem 0.5rem;
          background: var(--surface-2);
          border: 1px solid var(--border);
          border-radius: 6px;
          color: var(--muted);
          margin-top: 0.5rem;
        }

        .memory-indicator {
          display: flex;
          align-items: center;
          gap: 0.45rem;
          font-size: 0.68rem;
          color: var(--muted);
          margin-top: 0.75rem;
        }

        .memory-indicator::before {
          content: '';
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: var(--green);
          flex-shrink: 0;
        }

        .footer {
          margin-top: 3rem;
          padding-top: 1.25rem;
          border-top: 1px solid var(--border);
          font-family: var(--font-mono);
          font-size: 0.68rem;
          color: var(--muted);
          display: flex;
          justify-content: space-between;
        }

        .undo-bar {
          display: flex;
          align-items: center;
          gap: 0.5rem;
          margin-bottom: 1.5rem;
          padding: 0.65rem 0.75rem;
          background: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius);
        }
      `}</style>

      <div className="app">
        <header className="header">
          <div>
            <h1>StateKernel</h1>
            <div className="subtitle">
              Offset-keyed state in linear memory. Zero GC, zero-copy reads.
            </div>
          </div>
          <div className="header-meta">
            SAB {SAB_SIZE / 1024} KiB &middot; kernel:{" "}
            {import.meta.env?.VITE_KERNEL === "rust"
              ? "Rust/Wasm"
              : "JS worker"}
          </div>
        </header>

        <UndoControls store={store} />

        <div className="grid">
          <UserName store={store} />
          <UserAge store={store} />
          <Counter store={store} />
          <Permissions store={store} />
          <UserBio store={store} />
        </div>

        <footer className="footer">
          <span>
            StateKernel demo &middot; every mutation is a command over the ring
            buffer
          </span>
          <span>Linear memory active</span>
        </footer>
      </div>
    </>
  );
}
