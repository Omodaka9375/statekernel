# Slab Allocator

StateKernel's slab allocator manages a fixed-size region of the SAB for variable-length data (strings, lists, etc.) without involving the JavaScript garbage collector. The same allocator is reused, as a second instance, for the undo spill arena.

## Memory Layout

```
[ Header | CMD ring | LOG ring | Reserved | State | Dyn registry | Dyn data
| Undo log | SLAB HEAP 256 KiB | SPILL ARENA 128 KiB | Slack 60 KiB ]
```

| Region        | Offset  |    Size | Heap start | Heap end |
| ------------- | ------: | ------: | ---------: | -------: |
| Slab heap     |   69632 |  262144 |      69680 |   331776 |
| Undo spill    |  331776 |  131072 |     331824 |   462848 |

## Allocator Design

**Power-of-2 size classes** — 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384 bytes (11 classes), each with its own intrusive free-list.

**Header (48 bytes at the region base):**

- `[0..4]` — bump pointer (next free byte)
- `[4..48]` — 11 × free-list heads, one per size class

**Allocation path:**

1. Round the requested length up to the nearest size class (`slabBlockSize`)
2. If that class's free-list is non-empty, pop the head and return it
3. Otherwise bump the pointer and return

**Free path:**

1. Derive the size class from the **block size actually allocated**
2. Write the current free-list head into the freed block's first 4 bytes
3. Update the free-list head to point at the freed block

O(1) for both alloc and free, no coalescing. Internal fragmentation is bounded at
~50% worst-case (typical 20–30%).

### The free contract (C8)

`slabFree(offset, blockSize)` takes the **block size that was allocated**, not the
payload length. Because `count <= capacity` for lists, and a payload is always
`<=` its size class, passing a payload length instead pushes a large block onto a
smaller class's free list — later small allocations then receive oversized blocks
and the remainder leaks permanently.

Alloc and free must both derive the class from the same number. Audit this at
every call site (`slabReallocWrite`, `slabFreeFieldsForReset`, `listPush`,
`listClear`, and the undo slab paths) before changing either.

## Multi-slot writes

A single command slot carries 112 payload bytes. Larger payloads go through
`SLAB_MULTI_WRITE`, which spreads bytes over `CONTINUATION` slots:

```
first slot:  112 B  (16 B header + payload)
each extra:  124 B  (4 B opcode + payload)
```

One atomic batch caps at `CMD_BATCH_MAX_SLOTS` = 128 slots, so the largest payload
expressible in one batch is **15,860 bytes** (`CMD_BATCH_MAX_PAYLOAD`). Larger
writes need a chunked, multi-batch protocol — not currently implemented.

A batch is published with a **single** `Atomics.store` to `CMD_HEAD` after every
slot is filled, so the kernel can never observe a batch header whose
continuations aren't yet visible.

## Slab-Typed Fields

A field declared with `type: 'slab'` stores an 8-byte pointer (`u32 offset + u32 length`)
in the fixed state region, pointing into the slab heap.

```js
user_bio: { offset: STATE_OFFSET + 80, type: "slab", size: 8 }
```

List fields store 12 bytes: `u32 slabOffset + u32 count + u32 capacity`. Lists
grow copy-on-write: `listPush` past capacity allocates the next class up, copies
the existing elements, appends, and frees the old block immediately — after first
copying the old contents into the spill arena so the growth stays undoable.

## Client API

```js
store.setUserBio("Hello world!"); // alloc + write (auto multi-slot above 112 B)
store.read("user_bio"); // dereference + decode UTF-8
store.subscribe("user_bio", cb); // fires when the pointer or length changes
store.listPush("scores", 42);
store.setSlabField("user_bio", "value"); // generic slab-field write
```

## Limits

| Limit                    | Value    | Source                     |
| ------------------------ | -------: | -------------------------- |
| Single-slot payload      |  112 B   | `CMD_FIRST_PAYLOAD`        |
| Per-batch payload        | 15,860 B | `CMD_BATCH_MAX_PAYLOAD`    |
| Per-block max            | 16 KiB   | largest size class         |
| Total slab               | 256 KiB  | `SLAB_SIZE`                |
| Total spill arena        | 128 KiB  | `SPILL_SIZE`               |
| List max length          | 256      | `FIELDS.scores.maxLen`     |
| Allocator overhead       | 48 B/region | header                  |

## Future Improvements

- Chunked multi-batch writes for payloads > 15,860 B
- Coalescing pass for high fragmentation
- A dedicated >16 KiB "huge" class with explicit length tracking
