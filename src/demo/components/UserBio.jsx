import { useRef } from "react";
import { useWasmField } from "../../react/index.js";
import { FIELDS } from "../../schema.js";
import { cardStyle } from "./cardStyle.js";

/**
 * @param {{ store: import('../../store.js').StateKernel }} props
 */
export function UserBio({ store }) {
  const renderCount = useRef(0);
  renderCount.current++;

  const bio = /** @type {string} */ (useWasmField(store, "user_bio"));

  /** @param {import("react").ChangeEvent<HTMLTextAreaElement>} e */
  const handleChange = (e) => {
    try {
      store.setUserBio(e.target.value);
    } catch (err) {
      // Length cap from command-slot payload
      console.warn(err instanceof Error ? err.message : err);
    }
  };

  return (
    <div className="card" style={cardStyle("#38bdf8")}>
      <div className="render-badge" data-testid="user-bio-rc">
        renders: <span>{renderCount.current}</span>
      </div>
      <div className="card-header">
        <span className="card-label">user_bio (slab)</span>
        <span className="card-offset">
          @0x{FIELDS.user_bio.offset.toString(16).toUpperCase()}
        </span>
      </div>
      <div className="card-body">
        <textarea
          className="input-field"
          rows={3}
          value={bio}
          onChange={handleChange}
          placeholder="Variable-length biography..."
          maxLength={112}
          style={{ resize: "vertical", minHeight: "60px" }}
        />
        <div className="memory-indicator">
          slab heap · dynamic allocation · {new TextEncoder().encode(bio).length} bytes
        </div>
      </div>
    </div>
  );
}
