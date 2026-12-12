import { useRef } from "react";
import { useWasmField } from "../../react/index.js";
import { FIELDS } from "../../schema.js";
import { cardStyle } from "./cardStyle.js";

/**
 * @param {{ store: import('../../store.js').StateKernel }} props
 */
export function Counter({ store }) {
  const renderCount = useRef(0);
  renderCount.current++;

  const counter = /** @type {number} */ (useWasmField(store, "counter"));

  const handleIncrement = () => {
    store.incrementCounter();
  };

  return (
    <div className="card" style={cardStyle("#7c8cf8")}>
      <div className="render-badge" data-testid="counter-rc">
        renders: <span>{renderCount.current}</span>
      </div>
      <div className="card-header">
        <span className="card-label">counter</span>
        <span className="card-offset">
          @0x{FIELDS.counter.offset.toString(16).toUpperCase()}
        </span>
      </div>
      <div className="card-body">
        <div className="value-display">{counter}</div>
        <div className="hex-badge">
          0x{counter.toString(16).toUpperCase().padStart(8, "0")}
        </div>
        <div style={{ marginTop: "1rem" }}>
          <button className="btn btn-primary" onClick={handleIncrement}>
            Increment
          </button>
        </div>
        <div className="memory-indicator">u32 · isolated from other fields</div>
      </div>
    </div>
  );
}
