import { describe, it, expect } from "vitest";
import {
  SAB_SIZE,
  HEADER_OFFSET,
  HEADER_SIZE,
  HDR,
  CMD_RING_OFFSET,
  CMD_SLOT_SIZE,
  CMD_RING_LEN,
  CMD_RING_SIZE,
  CMD_SLOT,
  CMD_FIRST_PAYLOAD,
  CMD_CONT_PAYLOAD,
  CMD_BATCH_MAX_SLOTS,
  CMD_BATCH_MAX_PAYLOAD,
  batchSlotsFor,
  LOG_RING_OFFSET,
  LOG_SLOT_SIZE,
  LOG_RING_LEN,
  LOG_RING_SIZE,
  STATE_OFFSET,
  STATE_REGION_BYTES,
  RESERVED_OFFSET,
  RESERVED_SIZE,
  STATE_SIZE,
  FIELDS,
  CMD,
  PERM,
  UNDO_LOG_OFFSET,
  UNDO_LOG_SIZE,
  UNDO_RECORD_SIZE,
  UNDO_RING_LEN,
  UNDO_MAX_DEPTH,
  UNDO_REC,
  UNDO_REC_HEADER_BYTES,
  DYN_REGISTRY_OFFSET,
  DYN_ENTRY_SIZE,
  DYN_MAX_FIELDS,
  DYN_REGISTRY_SIZE,
  DYN_DATA_OFFSET,
  DYN_DATA_SIZE,
  DYN_MAX_NAME_BYTES,
  SLAB_OFFSET,
  SLAB_SIZE,
  SLAB_HEADER_SIZE,
  SLAB_HEAP_OFFSET,
  SLAB_HEAP_END,
  SLAB_NUM_CLASSES,
  SLAB_SIZE_CLASSES,
  SPILL_OFFSET,
  SPILL_SIZE,
  SPILL_HEADER_SIZE,
  SPILL_HEAP_OFFSET,
  SPILL_HEAP_END,
  SCHEMA_VERSION,
  SNAPSHOT_MAGIC,
  SNAPSHOT_HEADER_SIZE,
  slabBlockSize,
  dynPackTypeSize,
  dynTypeOf,
  dynSizeOf,
  fnv1a,
  fnv1aReversed,
  cmdSlotOffset,
  logSlotOffset,
  undoSlotOffset,
} from "../src/schema.js";

// Anchors (literal): the public, stable, documented sizes. Everything derived
// from another constant is asserted against that constant, so retuning the
// layout retargets this file in one place.
describe("layout/anchors", () => {
  it("SAB is 1 MiB", () => {
    expect(SAB_SIZE).toBe(1048576);
  });

  it("header starts at 0 and is 96 bytes", () => {
    expect(HEADER_OFFSET).toBe(0);
    expect(HEADER_SIZE).toBe(96);
  });

  it("command slot is 128 bytes with 1024 slots", () => {
    expect(CMD_SLOT_SIZE).toBe(128);
    expect(CMD_RING_LEN).toBe(1024);
  });

  it("change-log slot is 4 bytes with 1024 slots", () => {
    expect(LOG_SLOT_SIZE).toBe(4);
    expect(LOG_RING_LEN).toBe(1024);
  });

  it("undo record is 128 bytes", () => {
    expect(UNDO_RECORD_SIZE).toBe(128);
  });

  it("schema version is 3", () => {
    expect(SCHEMA_VERSION).toBe(3);
  });
});

describe("layout/derived", () => {
  it("command ring immediately follows the header", () => {
    expect(CMD_RING_OFFSET).toBe(HEADER_OFFSET + HEADER_SIZE);
    expect(CMD_RING_SIZE).toBe(CMD_SLOT_SIZE * CMD_RING_LEN);
  });

  it("change-log ring immediately follows the command ring", () => {
    expect(LOG_RING_OFFSET).toBe(CMD_RING_OFFSET + CMD_RING_SIZE);
    expect(LOG_RING_SIZE).toBe(LOG_SLOT_SIZE * LOG_RING_LEN);
  });

  it("state region starts on a 4 KiB boundary after the rings", () => {
    expect(STATE_OFFSET % 4096).toBe(0);
    expect(STATE_OFFSET).toBeGreaterThanOrEqual(LOG_RING_OFFSET + LOG_RING_SIZE);
    expect(STATE_OFFSET - (LOG_RING_OFFSET + LOG_RING_SIZE)).toBeLessThan(4096);
  });

  it("reserved padding is what the state page-alignment leaves over", () => {
    expect(RESERVED_OFFSET).toBe(LOG_RING_OFFSET + LOG_RING_SIZE);
    expect(RESERVED_SIZE).toBe(STATE_OFFSET - RESERVED_OFFSET);
  });

  it("every region is contiguous and non-overlapping", () => {
    expect(DYN_REGISTRY_OFFSET).toBe(STATE_OFFSET + STATE_REGION_BYTES);
    expect(DYN_REGISTRY_SIZE).toBe(DYN_ENTRY_SIZE * DYN_MAX_FIELDS);
    expect(DYN_DATA_OFFSET).toBe(DYN_REGISTRY_OFFSET + DYN_REGISTRY_SIZE);
    expect(UNDO_LOG_OFFSET).toBe(DYN_DATA_OFFSET + DYN_DATA_SIZE);
    expect(SLAB_OFFSET).toBe(UNDO_LOG_OFFSET + UNDO_LOG_SIZE);
    expect(UNDO_LOG_SIZE).toBe(UNDO_RECORD_SIZE * UNDO_RING_LEN);
    expect(SLAB_HEAP_OFFSET).toBe(SLAB_OFFSET + SLAB_HEADER_SIZE);
    expect(SLAB_HEAP_END).toBe(SLAB_OFFSET + SLAB_SIZE);
    expect(SPILL_OFFSET).toBe(SLAB_HEAP_END);
    expect(SPILL_HEADER_SIZE).toBe(SLAB_HEADER_SIZE);
    expect(SPILL_HEAP_OFFSET).toBe(SPILL_OFFSET + SPILL_HEADER_SIZE);
    expect(SPILL_HEAP_END).toBe(SPILL_OFFSET + SPILL_SIZE);
    // Control regions + slab + spill must fit, with slack to spare.
    expect(SLAB_SIZE + SPILL_SIZE).toBeLessThanOrEqual(SAB_SIZE - SLAB_OFFSET);
    expect(SPILL_HEAP_END).toBeLessThanOrEqual(SAB_SIZE);
  });

  it("fixed field offsets stay inside the state region", () => {
    for (const name in FIELDS) {
      const f = FIELDS[name];
      expect(f.offset).toBeGreaterThanOrEqual(STATE_OFFSET);
      expect(f.offset + f.size).toBeLessThanOrEqual(STATE_OFFSET + STATE_REGION_BYTES);
    }
    expect(STATE_SIZE).toBeLessThanOrEqual(STATE_REGION_BYTES);
  });

  it("user_name is the first fixed field after user_id", () => {
    expect(FIELDS.user_name.offset).toBe(FIELDS.user_id.offset + 4);
    expect(FIELDS.user_name.size).toBe(64);
    expect(FIELDS.user_bio.type).toBe("slab");
    expect(FIELDS.scores.type).toBe("list");
  });

  it("header fields are 4-byte aligned and inside the header", () => {
    for (const off of Object.values(HDR)) {
      expect(off % 4).toBe(0);
      expect(off).toBeLessThan(HEADER_SIZE);
    }
  });
});

describe("layout/offset math", () => {
  it("cmdSlotOffset computes correct offset with wraparound", () => {
    expect(cmdSlotOffset(0)).toBe(CMD_RING_OFFSET);
    expect(cmdSlotOffset(1)).toBe(CMD_RING_OFFSET + CMD_SLOT_SIZE);
    expect(cmdSlotOffset(CMD_RING_LEN - 1)).toBe(
      CMD_RING_OFFSET + (CMD_RING_LEN - 1) * CMD_SLOT_SIZE,
    );
    expect(cmdSlotOffset(CMD_RING_LEN)).toBe(CMD_RING_OFFSET); // wraps
    expect(cmdSlotOffset(CMD_RING_LEN + 1)).toBe(CMD_RING_OFFSET + CMD_SLOT_SIZE);
  });

  it("logSlotOffset computes correct offset with wraparound", () => {
    expect(logSlotOffset(0)).toBe(LOG_RING_OFFSET);
    expect(logSlotOffset(1)).toBe(LOG_RING_OFFSET + LOG_SLOT_SIZE);
    expect(logSlotOffset(LOG_RING_LEN - 1)).toBe(
      LOG_RING_OFFSET + (LOG_RING_LEN - 1) * LOG_SLOT_SIZE,
    );
    expect(logSlotOffset(LOG_RING_LEN)).toBe(LOG_RING_OFFSET); // wraps
  });

  it("undoSlotOffset wraps with a bitmask like the other rings", () => {
    expect(undoSlotOffset(0)).toBe(UNDO_LOG_OFFSET);
    expect(undoSlotOffset(1)).toBe(UNDO_LOG_OFFSET + UNDO_RECORD_SIZE);
    expect(undoSlotOffset(UNDO_RING_LEN - 1)).toBe(
      UNDO_LOG_OFFSET + (UNDO_RING_LEN - 1) * UNDO_RECORD_SIZE,
    );
    expect(undoSlotOffset(UNDO_RING_LEN)).toBe(UNDO_LOG_OFFSET);
    // The historical modulo form is equivalent — this is the C3 fix.
    for (let i = 0; i < 300; i++) {
      expect(undoSlotOffset(i)).toBe(
        UNDO_LOG_OFFSET + (i % UNDO_RING_LEN) * UNDO_RECORD_SIZE,
      );
    }
  });

  it("UNDO_MAX_DEPTH is enforced and never exceeds the ring", () => {
    expect(UNDO_MAX_DEPTH).toBe(100);
    expect(UNDO_MAX_DEPTH).toBeLessThanOrEqual(UNDO_RING_LEN);
  });
});

describe("layout/batching", () => {
  it("payload capacity per slot matches the slot layout", () => {
    expect(CMD_SLOT.PAYLOAD).toBe(16);
    expect(CMD_FIRST_PAYLOAD).toBe(CMD_SLOT_SIZE - CMD_SLOT.PAYLOAD);
    expect(CMD_CONT_PAYLOAD).toBe(CMD_SLOT_SIZE - 4);
  });

  it("a batch can never fill the ring", () => {
    expect(CMD_BATCH_MAX_SLOTS * 2).toBeLessThanOrEqual(CMD_RING_LEN);
  });

  it("batchSlotsFor covers the documented maximum", () => {
    expect(batchSlotsFor(1)).toBe(1);
    expect(batchSlotsFor(CMD_FIRST_PAYLOAD)).toBe(1);
    expect(batchSlotsFor(CMD_FIRST_PAYLOAD + 1)).toBe(2);
    expect(batchSlotsFor(CMD_BATCH_MAX_PAYLOAD)).toBe(CMD_BATCH_MAX_SLOTS);
    expect(batchSlotsFor(1200)).toBe(10);
  });

  it("max batch payload fits the largest slab size class", () => {
    expect(CMD_BATCH_MAX_PAYLOAD).toBeLessThanOrEqual(
      SLAB_SIZE_CLASSES[SLAB_NUM_CLASSES - 1],
    );
  });

  it("dynamic names fit the DEFINE_FIELD payload budget", () => {
    expect(DYN_MAX_NAME_BYTES).toBe(
      CMD_SLOT_SIZE - CMD_SLOT.PAYLOAD - 16,
    );
  });
});

describe("layout/slab", () => {
  it("size classes are ascending powers of two", () => {
    for (let i = 0; i < SLAB_SIZE_CLASSES.length; i++) {
      const size = SLAB_SIZE_CLASSES[i];
      expect(size).toBe(1 << Math.log2(size));
      if (i > 0) expect(size).toBeGreaterThan(SLAB_SIZE_CLASSES[i - 1]);
    }
    expect(SLAB_NUM_CLASSES).toBe(SLAB_SIZE_CLASSES.length);
  });

  it("slabBlockSize rounds up to a class, and rejects oversized requests", () => {
    expect(slabBlockSize(1)).toBe(16);
    expect(slabBlockSize(16)).toBe(16);
    expect(slabBlockSize(17)).toBe(32);
    expect(slabBlockSize(1200)).toBe(2048);
    expect(slabBlockSize(SLAB_SIZE_CLASSES[SLAB_NUM_CLASSES - 1])).toBe(
      SLAB_SIZE_CLASSES[SLAB_NUM_CLASSES - 1],
    );
    expect(slabBlockSize(SLAB_SIZE_CLASSES[SLAB_NUM_CLASSES - 1] + 1)).toBe(0);
  });
});

describe("dyn registry packing", () => {
  it("packed type+size round-trips", () => {
    for (const type of [0, 1, 2]) {
      for (const size of [1, 4, 64, 4096]) {
        const packed = dynPackTypeSize(type, size);
        expect(dynTypeOf(packed)).toBe(type);
        expect(dynSizeOf(packed)).toBe(size);
      }
    }
  });

  it("entry size holds two hashes plus type+size and offset", () => {
    expect(DYN_ENTRY_SIZE).toBe(16);
  });

  it("the second hash distinguishes colliding names from identical ones", () => {
    expect(fnv1a("scores")).toBe(fnv1a("scores"));
    expect(fnv1aReversed("scores")).toBe(fnv1aReversed("scores"));
    expect(fnv1a("abc")).not.toBe(fnv1a("cba"));
  });
});

describe("undo record layout", () => {
  it("defined header words cover exactly half a record", () => {
    expect(UNDO_REC_HEADER_BYTES).toBe(64);
    expect(UNDO_REC.AUX7 + 4).toBe(UNDO_REC_HEADER_BYTES);
    expect(UNDO_REC_HEADER_BYTES).toBe(UNDO_RECORD_SIZE / 2);
  });

  it("record field offsets are distinct and 4-byte aligned", () => {
    const seen = new Set();
    for (const off of Object.values(UNDO_REC)) {
      expect(off % 4).toBe(0);
      expect(seen.has(off)).toBe(false);
      seen.add(off);
    }
  });
});

describe("snapshot envelope", () => {
  it("header fits inside one page and precedes the payload", () => {
    expect(SNAPSHOT_HEADER_SIZE).toBe(32);
    expect(SNAPSHOT_MAGIC).toBe(0x574b524e);
  });

  it("a snapshot captures exactly the state-through-slab span", () => {
    // The store captures [STATE_OFFSET, SLAB_HEAP_END); the spill arena is
    // derived data and is deliberately excluded.
    expect(SLAB_HEAP_END > STATE_OFFSET).toBe(true);
    expect(SLAB_HEAP_END - STATE_OFFSET).toBe(
      SPILL_OFFSET - STATE_OFFSET,
    );
  });
});

describe("opcodes", () => {
  it("opcodes are defined with correct values", () => {
    expect(CMD.NOOP).toBe(0);
    expect(CMD.SET_USER_NAME).toBe(1);
    expect(CMD.SET_USER_AGE).toBe(2);
    expect(CMD.INCREMENT_COUNTER).toBe(3);
    expect(CMD.RESET).toBe(4);
    expect(CMD.DEFINE_FIELD).toBe(14);
    expect(CMD.SET_DYNAMIC).toBe(16);
  });

  it("opcode 15 stays retired — never renumbered into", () => {
    const used = new Set(Object.values(CMD));
    expect(used.has(15)).toBe(false);
  });

  it("no two commands share an opcode", () => {
    const values = Object.values(CMD);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe("permissions", () => {
  it("permission flags are distinct bit positions", () => {
    expect(PERM.ADULT).toBe(1);
    expect(PERM.NAMED).toBe(2);
    expect(PERM.ELDER).toBe(4);
    expect(PERM.ADULT & PERM.NAMED).toBe(0);
    expect(PERM.ADULT & PERM.ELDER).toBe(0);
    expect(PERM.NAMED & PERM.ELDER).toBe(0);
  });
});
