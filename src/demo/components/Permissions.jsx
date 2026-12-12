import { useRef } from "react";
import { useWasmField } from "../../react/index.js";
import { FIELDS, PERM } from "../../schema.js";
import { cardStyle } from "./cardStyle.js";

/**
 * @param {{ store: import('../../store.js').StateKernel }} props
 */
export function Permissions({ store }) {
  const renderCount = useRef(0);
  renderCount.current++;

  const permissions = /** @type {number} */ (useWasmField(store, "permissions"));

  const isAdult = (permissions & PERM.ADULT) !== 0;
  const isNamed = (permissions & PERM.NAMED) !== 0;
  const isElder = (permissions & PERM.ELDER) !== 0;

  return (
    <div className="card" style={cardStyle("#34d399")}>
      <div className="render-badge" data-testid="permissions-rc">
        renders: <span>{renderCount.current}</span>
      </div>
      <div className="card-header">
        <span className="card-label">permissions (derived)</span>
        <span className="card-offset">
          @0x{FIELDS.permissions.offset.toString(16).toUpperCase()}
        </span>
      </div>
      <div className="card-body">
        <div className="permission-grid">
          <div className={`permission-flag adult ${isAdult ? "active" : ""}`}>
            ADULT
            <br />
            <small>age ≥ 18</small>
          </div>
          <div className={`permission-flag named ${isNamed ? "active" : ""}`}>
            NAMED
            <br />
            <small>has name</small>
          </div>
          <div className={`permission-flag elder ${isElder ? "active" : ""}`}>
            ELDER
            <br />
            <small>age ≥ 65</small>
          </div>
        </div>
        <div className="hex-badge">
          bitmask: 0b{permissions.toString(2).padStart(8, "0")}
        </div>
        <div className="memory-indicator">kernel-managed · auto-recomputed</div>
      </div>
    </div>
  );
}
