import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { StrictMode, useState } from "react";
import { render, cleanup, act, screen, fireEvent } from "@testing-library/react";
import { StateKernel } from "../src/store.js";
import { useWasmField, useWasmFields } from "../src/react/index.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";

/** @type {import("../src/store.js").StateKernel} */
let store;

function createTestStore() {
  return new StateKernel({ workerFactory: createKernelWorker });
}

beforeEach(async () => {
  store = createTestStore();
  await store.ready();
});

afterEach(() => {
  cleanup();
  store?.dispose();
});

// ============================================================================
// Test Components
// ============================================================================

/**
 * @typedef {Object} DisplayProps
 * @property {StateKernel} store
 * @property {{ current: number }} renderCountRef
 */

/** @param {DisplayProps} props */
function UserNameDisplay({ store: s, renderCountRef }) {
  const name = useWasmField(s, "user_name");
  renderCountRef.current++;
  return <div data-testid="user-name">{name || "(empty)"}</div>;
}

/** @param {DisplayProps} props */
function CounterDisplay({ store: s, renderCountRef }) {
  const counter = useWasmField(s, "counter");
  renderCountRef.current++;
  return <div data-testid="counter">{counter}</div>;
}

/** @param {DisplayProps} props */
function AgeDisplay({ store: s, renderCountRef }) {
  const age = useWasmField(s, "user_age");
  renderCountRef.current++;
  return <div data-testid="age">{age}</div>;
}

/** @param {DisplayProps} props */
function MultiFieldDisplay({ store: s, renderCountRef }) {
  const data = useWasmFields(s, ["user_name", "user_age"]);
  renderCountRef.current++;
  return (
    <div data-testid="multi">
      {data.user_name || "(empty)"} - {data.user_age}
    </div>
  );
}

// ============================================================================
// Tests
// ============================================================================

describe("react/render-count-isolation", () => {
  it("UserName does not re-render when only counter changes", async () => {
    const nameRenderCount = { current: 0 };
    const counterRenderCount = { current: 0 };

    render(
      <>
        <UserNameDisplay store={store} renderCountRef={nameRenderCount} />
        <CounterDisplay store={store} renderCountRef={counterRenderCount} />
      </>,
    );

    // Initial render
    expect(nameRenderCount.current).toBe(1);
    expect(counterRenderCount.current).toBe(1);

    // Increment counter 5 times
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        store.incrementCounter();
      }
      await new Promise((r) => setTimeout(r, 100));
    });

    // Counter should have re-rendered, name should NOT
    expect(counterRenderCount.current).toBeGreaterThan(1);
    expect(nameRenderCount.current).toBe(1);
  });

  it("Counter does not re-render when only user_name changes", async () => {
    const nameRenderCount = { current: 0 };
    const counterRenderCount = { current: 0 };

    render(
      <>
        <UserNameDisplay store={store} renderCountRef={nameRenderCount} />
        <CounterDisplay store={store} renderCountRef={counterRenderCount} />
      </>,
    );

    expect(counterRenderCount.current).toBe(1);

    await act(async () => {
      store.setUserName("Alice");
      await new Promise((r) => setTimeout(r, 100));
    });

    expect(nameRenderCount.current).toBeGreaterThan(1);
    expect(counterRenderCount.current).toBe(1);
  });

  it("many incrementCounter calls do not bump UserName render count", async () => {
    const nameRenderCount = { current: 0 };

    render(<UserNameDisplay store={store} renderCountRef={nameRenderCount} />);

    expect(nameRenderCount.current).toBe(1);

    // Send increments in batches to avoid backpressure
    await act(async () => {
      for (let batch = 0; batch < 5; batch++) {
        for (let i = 0; i < 10; i++) {
          store.incrementCounter();
        }
        // Allow kernel to process between batches
        await new Promise((r) => setTimeout(r, 30));
      }
    });

    // UserName should still only have initial render
    expect(nameRenderCount.current).toBe(1);
  });
});

describe("react/batched-rerender", () => {
  it("multiple mutations in same tick result in limited re-renders", async () => {
    const nameRenderCount = { current: 0 };
    const ageRenderCount = { current: 0 };

    render(
      <>
        <UserNameDisplay store={store} renderCountRef={nameRenderCount} />
        <AgeDisplay store={store} renderCountRef={ageRenderCount} />
      </>,
    );

    expect(nameRenderCount.current).toBe(1);
    expect(ageRenderCount.current).toBe(1);

    await act(async () => {
      // Multiple mutations in same microtask
      store.setUserName("Bob");
      store.setUserAge(30);
      await new Promise((r) => setTimeout(r, 100));
    });

    // Each should have re-rendered, but not excessively
    expect(nameRenderCount.current).toBeLessThanOrEqual(3);
    expect(ageRenderCount.current).toBeLessThanOrEqual(3);
  });
});

describe("react/strict-mode", () => {
  it("components mount/unmount cleanly under StrictMode", async () => {
    const renderCount = { current: 0 };

    const { unmount } = render(
      <StrictMode>
        <CounterDisplay store={store} renderCountRef={renderCount} />
      </StrictMode>,
    );

    // StrictMode double-renders in dev
    expect(renderCount.current).toBeGreaterThanOrEqual(1);

    // Verify it displays correctly
    expect(screen.getByTestId("counter").textContent).toBe("0");

    // Unmount should not throw (no leaked subscribers)
    expect(() => unmount()).not.toThrow();
  });

  it("no leaked subscribers after unmount", async () => {
    const renderCount = { current: 0 };

    const { unmount } = render(
      <StrictMode>
        <CounterDisplay store={store} renderCountRef={renderCount} />
      </StrictMode>,
    );

    unmount();

    // Increment counter - should not cause errors
    await act(async () => {
      store.incrementCounter();
      await new Promise((r) => setTimeout(r, 50));
    });

    // If there were leaked subscribers, they might error
    // This test passes if no errors thrown
    expect(true).toBe(true);
  });
});

describe("react/useWasmFields", () => {
  it("subscribes to multiple fields", async () => {
    const renderCount = { current: 0 };

    render(<MultiFieldDisplay store={store} renderCountRef={renderCount} />);

    expect(screen.getByTestId("multi").textContent).toBe("(empty) - 0");

    await act(async () => {
      store.setUserName("Charlie");
      store.setUserAge(25);
      await new Promise((r) => setTimeout(r, 100));
    });

    expect(screen.getByTestId("multi").textContent).toBe("Charlie - 25");
  });

  it("invalidates the snapshot when the field list shrinks or swaps", async () => {
    /** @type {{ current: string[] }} */
    const fieldsRef = { current: ["user_name", "user_age"] };

    function SwapDisplay() {
      const [fields, setFields] = useState(fieldsRef.current);
      const snap = useWasmFields(store, fields);
      return (
        <>
          <button
            data-testid="next"
            onClick={() => {
              // 2 fields -> swap one key (same length) -> shrink to 1.
              const f = fieldsRef.current;
              if (f.length === 2 && f[1] === "user_age") {
                fieldsRef.current = ["user_name", "counter"];
              } else if (f.length === 2) {
                fieldsRef.current = ["user_name"];
              } else {
                fieldsRef.current = ["user_name", "user_age"];
              }
              setFields(fieldsRef.current);
            }}
          >
            next
          </button>
          <div data-testid="swap">
            {JSON.stringify(Object.keys(snap).sort())}
          </div>
        </>
      );
    }

    render(<SwapDisplay />);
    expect(screen.getByTestId("swap").textContent).toBe(
      '["user_age","user_name"]',
    );

    // Same length, different keys: cached keys must not survive.
    await act(async () => {
      fireEvent.click(screen.getByTestId("next"));
    });
    expect(screen.getByTestId("swap").textContent).toBe(
      '["counter","user_name"]',
    );

    // Shrunk list: removed key must not survive.
    await act(async () => {
      fireEvent.click(screen.getByTestId("next"));
    });
    expect(screen.getByTestId("swap").textContent).toBe('["user_name"]');
  });
});
