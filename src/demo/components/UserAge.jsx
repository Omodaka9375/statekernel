import { useRef } from "react";
import { useWasmField } from "../../react/index.js";
import { FIELDS } from "../../schema.js";
import { cardStyle } from "./cardStyle.js";

/**
 * @param {{ store: import('../../store.js').StateKernel }} props
 */
export function UserAge({ store }) {
  const renderCount = useRef(0);
  renderCount.current++;

  const age = /** @type {number} */ (useWasmField(store, "user_age"));

  /** @param {import("react").ChangeEvent<HTMLInputElement>} e */
  const handleChange = (e) => {
    const val = parseInt(e.target.value, 10);
    if (!isNaN(val) && val >= 0 && val <= 255) {
      store.setUserAge(val);
    } else if (e.target.value === "") {
      store.setUserAge(0);
    }
  };

  return (
    <div className="card" style={cardStyle("#a78bfa")}>
      <div className="render-badge" data-testid="user-age-rc">
        renders: <span>{renderCount.current}</span>
      </div>
      <div className="card-header">
        <span className="card-label">user_age</span>
        <span className="card-offset">
          @0x{FIELDS.user_age.offset.toString(16).toUpperCase()}
        </span>
      </div>
      <div className="card-body">
        <input
          type="number"
          className="input-field"
          value={age}
          onChange={handleChange}
          min={0}
          max={255}
          placeholder="0"
        />
        <div className="memory-indicator">
          u32 · triggers permissions recalc
        </div>
      </div>
    </div>
  );
}
