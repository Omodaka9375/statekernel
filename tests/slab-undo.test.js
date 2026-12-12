import { describe, it, expect, afterEach } from "vitest";
import { StateKernel } from "../src/store.js";
import { createKernelWorker } from "./fixtures/workerAdapter.js";

/** @type {import("../src/store.js").StateKernel} */
let store;

function createTestStore() {
  return new StateKernel({ workerFactory: createKernelWorker });
}

afterEach(() => {
  store?.dispose();
});

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

// ============================================================================
// Slab allocator
// ============================================================================

describe("slab/basic", () => {
  it("read of empty slab field returns empty string", async () => {
    store = createTestStore();
    await store.ready();
    expect(store.read("user_bio")).toBe("");
  });

  it("setUserBio writes variable-length string", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserBio("Hello, world!");
    await tick();
    expect(store.read("user_bio")).toBe("Hello, world!");
  });

  it("setUserBio can replace existing value", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserBio("first");
    await tick();
    store.setUserBio("second longer value");
    await tick();
    expect(store.read("user_bio")).toBe("second longer value");
  });

  it("setUserBio can store empty string (frees block)", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserBio("something");
    await tick();
    store.setUserBio("");
    await tick();
    expect(store.read("user_bio")).toBe("");
  });

  it("subscribers to user_bio fire on change", async () => {
    store = createTestStore();
    await store.ready();
    let calls = 0;
    store.subscribe("user_bio", () => calls++);
    store.setUserBio("a");
    await tick();
    store.setUserBio("ab");
    await tick();
    expect(calls).toBe(2);
  });

  it("subscribers to other fields don't fire on bio change", async () => {
    store = createTestStore();
    await store.ready();
    let counterCalls = 0;
    store.subscribe("counter", () => counterCalls++);
    store.setUserBio("hello");
    await tick();
    expect(counterCalls).toBe(0);
  });
});

describe("slab/multi-slot", () => {
  it("writes string >112 bytes via multi-slot command", async () => {
    store = createTestStore();
    await store.ready();
    const longStr = "A".repeat(200);
    store.setUserBio(longStr);
    await tick(100);
    expect(store.read("user_bio")).toBe(longStr);
  });

  it("writes string >236 bytes (3 slots)", async () => {
    store = createTestStore();
    await store.ready();
    const longStr = "B".repeat(300);
    store.setUserBio(longStr);
    await tick(100);
    expect(store.read("user_bio")).toBe(longStr);
  });

  it("can replace multi-slot string with short one", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserBio("C".repeat(200));
    await tick(100);
    store.setUserBio("short");
    await tick();
    expect(store.read("user_bio")).toBe("short");
  });
});

describe("slab/stress", () => {
  it("100 sequential alloc/free cycles work correctly", async () => {
    store = createTestStore();
    await store.ready();

    for (let i = 0; i < 100; i++) {
      const value = `iteration-${i}`;
      store.setUserBio(value);
      // Yield occasionally to let kernel process
      if (i % 20 === 0) await tick(20);
    }
    await tick(100);

    expect(store.read("user_bio")).toBe("iteration-99");
  });

  it("variable sizes across size classes", async () => {
    store = createTestStore();
    await store.ready();

    const sizes = [1, 8, 15, 16, 17, 31, 32, 63, 64, 100];
    for (const size of sizes) {
      const value = "x".repeat(size);
      store.setUserBio(value);
      await tick(30);
      expect(store.read("user_bio")).toBe(value);
    }
  });
});

// ============================================================================
// Undo / Redo
// ============================================================================

describe("undo/u32 fields", () => {
  it("canUndo is false initially", async () => {
    store = createTestStore();
    await store.ready();
    expect(store.canUndo()).toBe(false);
  });

  it("undo reverses a counter increment", async () => {
    store = createTestStore();
    await store.ready();
    store.incrementCounter();
    await tick();
    expect(store.read("counter")).toBe(1);
    expect(store.canUndo()).toBe(true);

    store.undo();
    await tick();
    expect(store.read("counter")).toBe(0);
  });

  it("undo reverses a setUserAge", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserAge(25);
    await tick();
    expect(store.read("user_age")).toBe(25);

    store.undo();
    await tick();
    expect(store.read("user_age")).toBe(0);
  });

  it("multiple undos walk back through history", async () => {
    store = createTestStore();
    await store.ready();
    store.incrementCounter();
    store.incrementCounter();
    store.incrementCounter();
    await tick();
    expect(store.read("counter")).toBe(3);

    store.undo();
    await tick();
    expect(store.read("counter")).toBe(2);

    store.undo();
    await tick();
    expect(store.read("counter")).toBe(1);

    store.undo();
    await tick();
    expect(store.read("counter")).toBe(0);
  });
});

describe("undo/string fields", () => {
  it("undo reverses setUserName", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserName("Alice");
    await tick();
    expect(store.read("user_name")).toBe("Alice");

    store.undo();
    await tick();
    expect(store.read("user_name")).toBe("");
  });

  it("undo two name changes returns to original", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserName("Alice");
    await tick();
    store.setUserName("Bob");
    await tick();

    store.undo(); // back to Alice
    await tick();
    expect(store.read("user_name")).toBe("Alice");

    store.undo(); // back to empty
    await tick();
    expect(store.read("user_name")).toBe("");
  });
});

describe("undo/slab fields", () => {
  it("undo reverses setUserBio", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserBio("My biography");
    await tick();

    store.undo();
    await tick();
    expect(store.read("user_bio")).toBe("");
  });

  it("undo restores previous slab value", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserBio("first");
    await tick();
    store.setUserBio("second");
    await tick();

    store.undo();
    await tick();
    expect(store.read("user_bio")).toBe("first");
  });
});

describe("undo/side-effects", () => {
  it("undo of setUserAge restores permissions", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserAge(25); // ADULT
    await tick();
    expect(/** @type {number} */ (store.read("permissions")) & 1).toBe(1); // PERM.ADULT

    store.undo();
    await tick();
    expect(/** @type {number} */ (store.read("permissions")) & 1).toBe(0);
  });
});

describe("redo/u32 fields", () => {
  it("redo restores counter after undo", async () => {
    store = createTestStore();
    await store.ready();
    store.incrementCounter();
    await tick();
    expect(store.read("counter")).toBe(1);

    store.undo();
    await tick();
    expect(store.read("counter")).toBe(0);

    store.redo();
    await tick();
    expect(store.read("counter")).toBe(1);
  });

  it("redo restores age after undo", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserAge(42);
    await tick();

    store.undo();
    await tick();
    expect(store.read("user_age")).toBe(0);

    store.redo();
    await tick();
    expect(store.read("user_age")).toBe(42);
  });

  it("multiple undo then redo walks forward", async () => {
    store = createTestStore();
    await store.ready();
    store.incrementCounter();
    store.incrementCounter();
    store.incrementCounter();
    await tick();

    store.undo();
    store.undo();
    await tick();
    expect(store.read("counter")).toBe(1);

    store.redo();
    await tick();
    expect(store.read("counter")).toBe(2);

    store.redo();
    await tick();
    expect(store.read("counter")).toBe(3);
  });
});

describe("redo/string fields", () => {
  it("redo restores name after undo", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserName("Alice");
    await tick();

    store.undo();
    await tick();
    expect(store.read("user_name")).toBe("");

    store.redo();
    await tick();
    expect(store.read("user_name")).toBe("Alice");
  });
});

describe("redo/slab fields", () => {
  it("redo restores bio after undo", async () => {
    store = createTestStore();
    await store.ready();
    store.setUserBio("My bio");
    await tick();

    store.undo();
    await tick();
    expect(store.read("user_bio")).toBe("");

    store.redo();
    await tick();
    expect(store.read("user_bio")).toBe("My bio");
  });
});

describe("redo/truncation", () => {
  it("new mutation after undo truncates redo history", async () => {
    store = createTestStore();
    await store.ready();
    store.incrementCounter();
    store.incrementCounter();
    await tick();

    store.undo();
    await tick();
    expect(store.read("counter")).toBe(1);

    // New mutation truncates redo
    store.setUserAge(10);
    await tick();

    expect(store.canRedo()).toBe(false);
  });
});

describe("undo/disabled", () => {
  it("undo recording is skipped when undo:false", async () => {
    store = new StateKernel({
      workerFactory: createKernelWorker,
      undo: false,
    });
    await store.ready();

    store.incrementCounter();
    store.incrementCounter();
    store.incrementCounter();
    await tick();

    expect(store.read("counter")).toBe(3);
    expect(store.canUndo()).toBe(false); // no records written
  });

  it("mutations still apply when undo disabled", async () => {
    store = new StateKernel({
      workerFactory: createKernelWorker,
      undo: false,
    });
    await store.ready();

    store.setUserName("Test");
    store.setUserAge(42);
    await tick();

    expect(store.read("user_name")).toBe("Test");
    expect(store.read("user_age")).toBe(42);
  });
});

describe("undo/coalesce", () => {
  it("consecutive same-field writes produce one undo record", async () => {
    store = new StateKernel({
      workerFactory: createKernelWorker,
      coalesceUndo: true,
    });
    await store.ready();

    store.incrementCounter();
    store.incrementCounter();
    store.incrementCounter();
    await tick();
    expect(store.read("counter")).toBe(3);

    // One undo restores all the way to 0 (coalesced)
    store.undo();
    await tick();
    expect(store.read("counter")).toBe(0);
    expect(store.canUndo()).toBe(false);
  });

  it("interleaved fields are NOT coalesced", async () => {
    store = new StateKernel({
      workerFactory: createKernelWorker,
      coalesceUndo: true,
    });
    await store.ready();

    store.incrementCounter(); // counter: 0->1
    store.setUserAge(25); // age: 0->25
    store.incrementCounter(); // counter: 1->2 (NOT coalesced)
    await tick();

    store.undo();
    await tick();
    expect(store.read("counter")).toBe(1); // last counter undone

    store.undo();
    await tick();
    expect(store.read("user_age")).toBe(0); // age undone

    store.undo();
    await tick();
    expect(store.read("counter")).toBe(0); // first counter undone
  });
});
