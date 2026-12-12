import { useRef } from "react";
import { useWasmField } from "../../react/index.js";
import { FIELDS } from "../../schema.js";
import { cardStyle } from "./cardStyle.js";

/**
 * @param {{ store: import('../../store.js').StateKernel }} props
 */
export function UserName({ store }) {
  const renderCount = useRef(0);
  renderCount.current++;

  const name = /** @type {string} */ (useWasmField(store, "user_name"));

  /** @param {import("react").ChangeEvent<HTMLInputElement>} e */
  const handleChange = (e) => {
    store.setUserName(e.target.value);
  };

  return (
    <div className="card" style={cardStyle("#fbbf24")}>
      <div className="render-badge" data-testid="user-name-rc">
        renders: <span>{renderCount.current}</span>
      </div>
      <div className="card-header">
        <span className="card-label">user_name</span>
        <span className="card-offset">
          @0x{FIELDS.user_name.offset.toString(16).toUpperCase()}
        </span>
      </div>
      <div className="card-body">
        <input
          type="text"
          className="input-field"
          value={name}
          onChange={handleChange}
          placeholder="Enter name..."
          maxLength={63}
        />
        <div className="memory-indicator">str[64] · null-padded UTF-8</div>
      </div>
    </div>
  );
}
