import { useEffect, useState } from "react";

/**
 * @param {{ store: import('../../store.js').StateKernel }} props
 */
export function UndoControls({ store }) {
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  useEffect(() => {
    // Poll undo state every 100ms (cheap atomic reads)
    const tick = () => {
      setCanUndo(store.canUndo());
      setCanRedo(store.canRedo());
    };
    tick();
    const id = setInterval(tick, 100);
    return () => clearInterval(id);
  }, [store]);

  return (
    <div className="undo-bar">
      <button className="btn" onClick={() => store.undo()} disabled={!canUndo}>
        Undo
      </button>
      <button className="btn" onClick={() => store.redo()} disabled={!canRedo}>
        Redo
      </button>
      <button className="btn btn-danger" onClick={() => store.reset()} style={{ marginLeft: "auto" }}>
        Reset
      </button>
    </div>
  );
}
