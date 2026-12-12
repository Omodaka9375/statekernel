# Undo / Redo

StateKernel records a bounded reverse-op log for every mutation, enabling time-travel-style undo without ad-hoc state snapshots. Undo is **lossless**: no payload size causes truncation.

## Memory Layout

Two regions cooperate:

| Region                | Offset  |    Size | Role                                                              |
| --------------------- | ------: | ------: | ----------------------------------------------------------------- |
| `UNDO_LOG`            |   53248 |   16384 | Ring of 128 × 128 B **records** (metadata + inline small payloads) |
| `UNDO spill arena`    |  331776 |  131072 | Size-classed heap holding **full** pre/post payloads               |

The spill arena is why undo is lossless. A record never stores a truncated
payload: variable-length state is copied to the arena and referenced by
`PRE_OFF`/`PRE_LEN`. Spill blocks are freed when their record is evicted or when
its redo branch is truncated.

## Record Format (128 bytes)

```
[0]     u32  OPCODE     the opcode that caused this record
[4]     u32  FIELD      byte offset of the affected field
[8]     u32  TYPE       0=u32, 1=bytes, 2=slab, 3=reset, 4=list
[12]    u32  KIND       per-TYPE discriminator (see UNDO_LIST)
[16]    u32  PRE_OFF    spill offset of the pre-state payload (0 = none)
[20]    u32  PRE_LEN    byte length of the pre-state payload
[24]    u32  POST_OFF   spill offset of the post-state payload (0 = none)
[28]    u32  POST_LEN   byte length of the post-state payload
[32..64)    AUX0..AUX7  fixed-size scalars, meaning per TYPE/KIND
```

**Rule:** fixed-size scalars live in AUX words; anything variable-length goes to
the spill arena and is referenced by `PRE_*`/`POST_*`. Words `[0..64)` are the
defined header and are zero-filled on push.

## Header Fields

| Field          | Meaning                                                                        |
| -------------- | ------------------------------------------------------------------------------ |
| `UNDO_HEAD`    | Furthest point in history (truncated on new mutation)                          |
| `UNDO_CURSOR`  | Current cursor position (== HEAD when nothing is undone)                        |
| `UNDO_FLOOR`   | Index of the OLDEST retained record. Below FLOOR, a record must never be replayed |
| `UNDO_ENABLED` | 0 = skip recording (perf), 1 = record. Written once by the UI before boot       |
| `UNDO_COALESCE`| 1 = merge into the previous record when it targeted the same field + opcode     |

## Behavior

- **Before every mutation:** the kernel reserves a record at `UNDO_CURSOR`, captures the pre-state, then writes the post-state into the same record and advances cursor + head.
- **Coalescing:** consecutive mutations to the same field with the same opcode merge into one record, so a drag-slider doesn't produce 200 undo steps.
- **On UNDO:** cursor steps back one record and the pre-state is restored.
- **On REDO:** cursor advances one record and the post-state is restored. Post-state capture is real, not a stub — `POST_OFF`/`POST_LEN` and inline AUX scalars are populated on every recorded mutation.
- **On new mutation after undo:** `UNDO_HEAD` is reset to `UNDO_CURSOR`, truncating the redo branch and freeing its spill blocks.

## Depth is a stated, enforced bound

`UNDO_RING_LEN` is 128 physical slots. `UNDO_MAX_DEPTH` (100) is the **retained
history window**, and it is enforced: on push, when the window is full the
oldest record is shifted out via a single allocation-free `u8.copyWithin` over
the region, and `UNDO_CURSOR`/`UNDO_HEAD` step down by one while `UNDO_FLOOR`
stays put.

Shifting every physical slot (not just the live window) is deliberate — the
window can straddle the ring's wrap point, and a uniform shift is a relabeling
that is correct regardless.

`schema.js` asserts `UNDO_MAX_DEPTH <= UNDO_RING_LEN` at module load, so the two
constants cannot drift. `store.getUndoDepth()` returns `{ retained, max }`.

## Lists participate in undo

`UNDO_TYPE_LIST` with `UNDO_LIST` kinds:

| Kind         | Captured                                                | Undo                                            |
| ------------ | ------------------------------------------------------- | ----------------------------------------------- |
| `PUSH`       | `AUX0 = oldCount`                                       | decrement count                                 |
| `PUSH_GROW`  | old contents (pre payload) + `AUX0 = oldCount`, `AUX1 = oldCapacity` | reallocate the old class, copy back, free the grown block |
| `SET_AT`     | `AUX0 = index`, `AUX1 = oldValue`                        | write the old value back                        |
| `POP`        | `AUX0 = oldCount`                                       | restore count (the bytes were never cleared)    |
| `CLEAR`      | old contents (pre payload) + `AUX0 = count`, `AUX1 = capacity` | reallocate, copy back, restore count/capacity |

**Block-lifetime rule: an undo record never owns a caller's block.** Before any
operation that frees or overwrites a block, the kernel copies what it needs into
the spill arena and records `PRE_OFF`/`PRE_LEN`; the caller's block is then freed
immediately. `PUSH_GROW` and `CLEAR` both follow that order — spill copy first,
free second — so record eviction and block lifetime stay independent, and no
block can be freed twice or reused while still referenced.

`CLEAR` goes further: if the spill allocation fails it **refuses to clear** and
reports `SPILL_OOM`, rather than destroying data it cannot make undoable.

## Client API

```js
store.undo();                // emit UNDO
store.redo();                // emit REDO
store.canUndo();             // UNDO_CURSOR > UNDO_FLOOR
store.canRedo();             // UNDO_CURSOR < UNDO_HEAD
store.getUndoDepth();        // { retained, max }
```

## Side Effects

Derived fields (e.g. `permissions`) are recalculated during undo apply, so
`permissions` stays consistent with the restored `user_age` / `user_name`.

## Checkpoints (grouped undo)

`store.beginCheckpoint()` / `store.endCheckpoint()` (F3): mutations between the
two record **no** undo entries; the first `undo()` afterwards unwinds the whole
group as one step, and `redo()` replays the post-state captured at END.

- Kernel-side: `CHECKPOINT_BEGIN` (19) captures the pre-state into the record's
  PRE spill block (same payload format as RESET); `CHECKPOINT_END` (20) captures
  the POST block. `UNDO_TYPE.CHECKPOINT: 5`.
- Nesting a BEGIN, or an END with no open group, is rejected (`ERR.BAD_ARG`).
- With undo disabled, the group still executes but records nothing.
- Dynamic fields are NOT captured (same scope as RESET).

### RESET / CHECKPOINT payload v2 (schema version 3)

The scalar pre-state section now carries the fixed numeric fields in addition to
the original scalars, in this byte order:

```text
[0]  user_id    u32
[4]  user_age   u32
[8]  counter    u32
[12] user_name  64 bytes
[76] balance    u32 (f32 bits)
[80] delta      u32 (i32 bits)
[84] active     u32 (0/1)
[88] price      lo + hi words
[96] last_seen  lo + hi words
[104] n          entry count, then the variable-field table (bio, scores, tags)
```

Restore re-writes each word and logs a change for every restored offset, so
React/Solid/Svelte subscribers see exactly one batch per undo/redo.

## Limitations (current)

- **Depth is a window, not a full history.** `UNDO_MAX_DEPTH + 1` and older are unreachable by design — the floor, not the ring, is the boundary.
- **`reset()`** is recorded (`UNDO_TYPE_RESET`) but re-derives rather than replaying per-field pre-state.

## Tests

`tests/slab-undo.test.js`, `tests/regression.test.js` and
`tests/parity.test.js` (both kernels) cover:

- u32 / str / slab / list undo and redo round-trips
- side-effect re-application (`permissions` follows `age`)
- undo of payloads far larger than the old 112-byte inline window
- 130-deep undo past `UNDO_MAX_DEPTH` with no replay of evicted records
- interleaved list + scalar mutations across the undo boundary
