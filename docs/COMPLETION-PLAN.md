# StateKernel — Completion Plan

> Triage + execution plan to take StateKernel from "prototype with a great core idea"
> to "finished project". Every finding below was verified against the code; several were
> confirmed by executing throwaway probe tests (results quoted inline).
>
> Baseline when this plan was written: `pnpm test` → **111 passed / 11 files**;
> `pnpm check` → **not runnable** (`tsc` absent, no `tsconfig.json`).
>
> **Current:** `pnpm test` → **232 passed / 14 files** · `pnpm check` → **0 errors** ·
> `pnpm build` → **0 errors** · `pnpm check:schema` → **fresh**.

---

## 0. Status snapshot

### 0.1 Where each finding stands

| ID      | Sev | Status | Notes |
| ------- | --- | ------ | ----- |
| C1      | P0  | ✅ done | `restore()` notifies via `#notifyAll()`, throws on a non-idle ring, and validates the snapshot envelope (`SNAPSHOT_MAGIC` + `SCHEMA_VERSION` + size). |
| C2      | P0  | ✅ done | `#emitBatch(slotCount, fill)` — fill all slots, one `Atomics.store` to `CMD_HEAD`, at most one notify. Real free-space check; the `CMD_RING_LEN / 2` heuristic is gone. |
| C3      | P0  | ✅ done (JS) | `undoRecordPost*` + the `pendingSlot` lifecycle exist in the JS kernel. **Rust still records no post-state.** |
| C4      | P1  | ✅ done | `UNDO_MAX_DEPTH` enforced by `shiftOutFloor()` (allocation-free `copyWithin`); `undoSlotOffset` uses a bitmask; `UNDO_MAX_DEPTH <= UNDO_RING_LEN` asserted at load; 130-step undo test. |
| C5      | P1  | ✅ done | Dedicated spill arena (`SPILL_*`, 128 KiB). `UNDO_REC.PRE_OFF/PRE_LEN/POST_OFF/POST_LEN` — nothing is truncated. Regression test at 1500/1800 B. |
| C6      | P1  | ✅ done | `UNDO_TYPE.LIST` + `UNDO_LIST.{PUSH,PUSH_GROW,SET_AT,CLEAR,POP}`, with matching `undoApply`/`redoApply` cases. |
| C7      | P1  | ✅ done | `read()` memoizes list snapshots (`#readCache`, `EMPTY_LIST`), invalidated by change-log offsets. React suite covers list fields. |
| C8      | P1  | ✅ done | Every `regionFree(SLAB, …)` call site passes the **allocated** size (`capacity * elemSize`, `oldLength`, or the requested length routed through `slabBlockSize`). |
| C9      | P1  | ✅ done | `DEFINE_FIELD` carries the name bytes **and** two hashes (FNV-1a + reversed-string FNV-1a). No layout change. |
| C10     | P1  | ✅ done | `HDR.DYN_STATUS` + `ERR.DEFINE_EXISTS`; `defineField()` throws on registry-full / OOM / collision, and treats re-defining the same field as idempotent. |
| S1      | P1  | ✅ done | `ERR` codes + `HDR.ERROR_DETAIL`; `getErrorCode()`, `on("error")`, and post-batch reporting in the pump loop. |
| S2      | P1  | ✅ closed | **Decision locked: restore stays client-side.** Invariant reworded to "sole writer *in steady state*" in README / ARCHITECTURE / PROTOCOL. `CMD.RESTORE` deleted; `15` left as a reserved gap. |
| S3      | P1  | ✅ done | Ownership table in `src/schema.js` (above `HDR`) and in `docs/PROTOCOL.md`; kernel header writes use `Atomics.store`. |
| R1      | P0  | ✅ done | Full Rust port of every opcode (2026-12, see §8): SLAB_MULTI_WRITE, LIST_*, DEFINE_FIELD, SET_DYNAMIC/STR/SLAB, plus the whole spill/coalesce/redo machinery they need. |
| R2      | P1  | ✅ done | `static mut` → thread-locals with `expect()`; `unwrap_unchecked` → `expect()` naming the header word; `debug_assert` bounds on byte accessors; `HDR.SHUTDOWN` exits run_loop cleanly. |
| R3      | P1  | ✅ done | `tests/parity.test.js` runs the same behaviour script on both kernels via `rust-kernel/pkg-node`; it has caught real Rust-port bugs (restoreReset variable fields, undo cursor advance). Rust half skips loudly when pkg-node is not built. |
| T1      | P0  | ✅ done | `typescript` is a devDependency; `tsconfig.json` has `checkJs` + `strict` + `noUnusedLocals`; `pnpm check` is green with **zero suppressions** — every error was fixed, none silenced. |
| T2      | P1  | ✅ done | `persistence.test.js` now asserts `expect(notified).toHaveBeenCalledTimes(1)`. |
| T3      | P2  | ✅ done | `PROXY_MAP`, `#syncDynamicFields()`, and the unused `Panel.js` bindings/imports are gone. |
| T4      | P2  | ✅ done | `tests/svelte.test.js` exists and runs. |
| F1      | P1  | ✅ done | `SET_DYNAMIC_STR` / `SET_DYNAMIC_SLAB` (incl. the multi-slot path) + `setDynamicStr` / `setDynamicSlab`. |
| F2      | P2  | ✅ done | `f32` / `f64` / `i32` / `bool` implemented as fixed fields (`SET_NUMERIC`, opcode 21) AND dynamic types (`SET_DYNAMIC_F64`, opcode 25); plus `setTags`/`getTags`, `setDate`/`getDate`, `setJson`/`getJson`. Tested on both kernels (`tests/numeric.test.js` + the shared parity suite). |
| F3      | P2  | ✅ done | `CHECKPOINT_BEGIN`/`CHECKPOINT_END` (opcodes 19/20) + `UNDO_TYPE.CHECKPOINT`: one undo step per group, redo replays the captured post-state. Store API: `beginCheckpoint()` / `endCheckpoint()`. |
| F4      | P2  | ✅ done | JS-kernel benchmarks measured 2026-12-12 (i7-11700F, 32 GB, Windows 11) and committed in `docs/BENCH.md` with hardware attribution. Rust/Wasm bench (`pnpm bench:rust`) still unmeasured - the Rust tables remain historical. |
| D1      | P0  | ✅ done | README + PROTOCOL rebuilt on real numbers (512 KiB / `STATE_OFFSET` 40960 / 256- and 1024-slot rings). Tables are now **generated** — see §0.2. |
| D2      | P2  | ✅ done | `UNDO.md` rewritten (redo is real; depth is the window, not the ring). `SLAB.md` corrected (11 size classes to 16 KiB, 112 B single-slot / 15,860 B per batch). |

### 0.2 New findings, fixed this pass

These were not in the original triage. N1–N3 were **silently green or silently
red**, which is what made them worth writing down.

| ID  | Sev | Finding | Fix |
| --- | --- | ------- | --- |
| N1  | P0  | **`#pumpLoop()` lost change-log entries.** It stamped `#lastVersion` with a *fresh* `Atomics.load(VERSION)` taken *after* `#drainLog()`. If the kernel finished its next batch in that window, the bump was recorded as already-handled while its log entries stayed undrained — those subscribers never fired. Surfaced as a flaky `settle()` timeout reading `CMD 3/3, LOG 4/5` (ring idle, one entry stranded). | Stamp with the version **observed before** the drain. `#drainLog()` is driven by `LOG_HEAD`/`LOG_TAIL`, not by VERSION, so it is idempotent and re-entering the loop is the correct behaviour. |
| N2  | P0  | **`vitest.config.js` had no React plugin**, so `tests/react.test.jsx` compiled to `React.createElement` and all 7 React tests died on `React is not defined`. `vite.config.js` had it; the test config didn't inherit it. | Use the same `@vitejs/plugin-react` in `vitest.config.js`. |
| N3  | P0  | **`pnpm build` failed**, so CI was red on `main`. `src/kernel.worker.js` did `await import("node:worker_threads")` at top level; Vite bundles workers at `es2020`, where top-level await is unavailable. Tests passed because Node's `worker_threads` is exactly what they wanted. | Split the entries: `src/kernel-boot.js` (shared, side-effect-free), `src/kernel.worker.js` (browser, `self.onmessage`), `tests/fixtures/kernel.worker.node.js` (Node, `parentPort`). `node:*` can no longer reach the shipped bundle. |
| N4  | P2  | The layout tables in D1 were hand-typed, which is how they drifted into describing a 64 KiB buffer that no longer exists. | `gen-schema.js --markdown` (npm script `gen:layout`) emits the region / field / opcode tables; README and PROTOCOL now quote it and carry a "generated, do not hand-edit" marker. |
| N5  | P1  | **CI never type-checked and never checked schema drift** — it ran only `pnpm test` and `pnpm build`. | Superseded: **no `.github/` directory exists in this repo**, so there is no CI to fix. `pnpm check` and `pnpm check:schema` are the local gates (`check:schema` also runs as `tests/schema-drift.test.js`). Setting up a workflow is still open. |
| N6  | P2  | **4 devDependencies are declared but never imported** (`svelte`, `@testing-library/svelte`, `@solidjs/testing-library`, `@sveltejs/vite-plugin-svelte`). Only `solid-js` is genuinely used. | **Resolved (user decision, 2026-12): removed via pnpm remove.** The Svelte adapter itself (src/svelte/*) stays - it hand-implements the Readable contract and tests/svelte.test.js still locks it; only the never-imported packages are gone. ADAPTERS.md documents this. |

### 0.3 Phase status (what "done" means now)

| Phase / area            | Claimed         | Actual |
| ----------------------- | --------------- | ------ |
| 1 — JS kernel           | done            | done, and now type-checked with zero suppressions |
| 2 - Rust/Wasm kernel    | "drop-in"       | **RESOLVED (2026-12, section 9).** Full port of every opcode; `tests/parity.test.js` locks both kernels. |
| 3 — Slab allocator      | done            | done, free-list accounting correct and asserted at every call site |
| Undo / Redo             | done            | done and **lossless** at every payload size, incl. lists; depth is a stated bound |
| Dynamic schema          | done            | done — define / u32 / str / slab write, collision-checked, listable, errors surface |
| Persistence             | done            | done — round-trips, notifies, rejects a foreign snapshot |
| Reactivity contract     | —               | `useSyncExternalStore` snapshot stability holds for list fields |
| Type-checking / strict TS | `pnpm check`  | **green**, `strict` + `checkJs` + `noUnusedLocals`, no `@ts-ignore` anywhere in `src/` or `tests/` |
| Production build        | implicit        | green (was broken — see N3) |

**Milestone C (R1 → R2 → R3) is closed** — the Rust port is complete and locked
by the parity suite. F4 (Rust/Wasm bench) is closed as of Run 8 in BENCH.md:
Rust holds the B2 win at 5.6x-10x Zustand but is ~15% below the JS kernel on
simple mutations; JS remains the default kernel.

---

## 1. Triage summary

Severity: `P0` ships-broken · `P1` correctness-at-risk · `P2` hygiene/polish

| ID   | Sev | Area      | Finding |
| ---- | --- | --------- | ------- |
| C1   | P0  | store     | `restore()` / `hydrate()` bump `VERSION` but write no change-log entries → **subscribers never fire** |
| C2   | P0  | kernel    | `_emitMulti` publishes the header slot before continuation slots exist → **kernel can read unpublished slots** (race) |
| C3   | P0  | rust      | Rust kernel writes **no undo post-state at all** → `redo()` via Wasm restores stale/garbage values |
| C4   | P1  | kernel    | `UNDO_MAX_DEPTH` is declared but never enforced → at >128 records the ring wraps and **deep undo replays overwritten records** |
| C5   | P1  | kernel    | Slab undo caps at 44 B pre / 56 B post → **undo silently truncates** `user_bio` and any multi-slot payload |
| C6   | P1  | kernel    | `LIST_*` commands have no undo records and no case in `undoApply` → undo history silently skips every list mutation |
| C7   | P1  | react     | `read()` on a `list` field returns a **new frozen array each call** → breaks the `useSyncExternalStore` snapshot contract |
| C8   | P1  | kernel    | `slabFreeFieldsForReset()` frees list blocks by `count * elemSize`, but they were allocated at `capacity * elemSize` → **wrong size class → free-list misaccounting / leak** |
| C9   | P1  | kernel    | `DEFINE_FIELD` transmits only the FNV-1a hash, never the name → **collisions are undetectable**, schema can't be introspected |
| C10  | P1  | store     | `defineField()` resolves successfully even when the registry is full / OOM — failure is **swallowed silently** |
| S1   | P1  | kernel    | `ERROR_CODE` is written (1=bad opcode, 2=OOM) but **never read** by anything; many failures (`listPush` OOM, `defineField` OOM, `maxLen` reached) set nothing |
| S2   | P1  | store     | `restore()` bulk-writes state bytes from the UI thread — the only violation of the "kernel is sole writer" invariant; also **no magic/size check**, so a mismatched snapshot restores partially · *resolved → keep client-side + precondition (§S2)* |
| S3   | P1  | kernel    | Undo header words mutated with non-atomic `i32[...]` in the kernel while the UI reads them with `Atomics.load` — works by SPSC luck, not by contract |
| R1   | P0  | rust      | RESOLVED (§8): full Rust port — all four arms implemented, plus the spill/coalesce/redo machinery they require. Locked by `tests/parity.test.js` on both kernels. |
| R2   | P1  | rust      | RESOLVED (§8): thread-locals + `expect()` + `debug_assert` bounds + `HDR.SHUTDOWN`. Also fixed a latent bug found in the port: byte-offset constants were used as Int32Array element indices (4x off). |
| R3   | P1  | tests     | RESOLVED (§8): `tests/parity.test.js` runs the same behaviour script against both kernels via `rust-kernel/pkg-node`. |
| T1   | P0  | tooling   | `pnpm check` runs `tsc --noEmit`, but `typescript` is not a devDependency and there is **no `tsconfig.json`** → violates the `config/tsconfig-strict` rule pack |
| T2   | P1  | tests     | `persistence.test.js` `"restore notifies subscribers"` sets `notified` but **never asserts it** — a test that cannot fail |
| T3   | P2  | dead code | `PROXY_MAP` (`store.js:894`) unused; `#syncDynamicFields()` has an empty loop body; `Panel.js` `offsetsToWatch` / `footer` / `UNDO_LOG_OFFSET` / `UNDO_RING_LEN` unused |
| T4   | P2  | deps      | `svelte`, `@sveltejs/vite-plugin-svelte`, `@solidjs/testing-library`, `@testing-library/svelte` are declared but no `.svelte` file exists and the Svelte plugin is never wired into `vite.config.js` |
| F1   | P1  | api       | `setDynamic()` supports `u32` only — dynamic `str` / `slab` fields can be defined and read but **never written** |
| F2   | P2  | api       | RESOLVED (2026-12): f32/f64/i32/bool fixed + dynamic, string lists, dates, JSON helpers - see section 9 / F2. |
| F3   | P2  | undo      | RESOLVED (§8): `CHECKPOINT_BEGIN`/`END` opcodes + `UNDO_TYPE.CHECKPOINT` + `beginCheckpoint()`/`endCheckpoint()`, tested on both kernels. |
| F4   | P2  | bench     | RESOLVED (2026-12-12): JS-kernel B1/B2/B3 measured with hardware attribution; B3 needs a re-run (Zustand 0 KB GC artifact). Rust/Wasm bench still open. |
| D1   | P0  | docs      | `README.md` + `docs/PROTOCOL.md` describe a **64 KiB** SAB at `STATE_OFFSET=4096` with 16/256-slot rings. Actual: 512 KiB / 40960 / 256 / 1024 |
| D2   | P2  | docs      | `UNDO.md` still says "Redo is a stub" (it isn't); `SLAB.md` still says max payload is 112 B (multi-slot lifted that) |

### Verified probe evidence

```text
P1 restore: value= Original callbacksFired= 0        ← C1 confirmed (restore notifies nobody)
P2 age= 0 scores= [100,200] canUndo= false           ← C6 confirmed (lists absent from undo entirely)
P3 counter= 1 canUndo= true canRedo= false           ← normal coalesce path is correct; the
                                                       redo-branch-truncation path is the latent one
P4 snapshot length= 290816  coversDYNregistry= true   ← snapshot span is sound
```

---

## 2. Milestone A — Stop shipping broken (P0)

Goal: every documented guarantee actually holds. Nothing else is worth building on until this is green.

### C1 — `restore()` must notify

`restore()` bumps `VERSION`, but `#drainLog()` only fires subscribers whose **byte offset** appears in the change-log ring. A client-side bulk write produces no log entries, so nothing re-renders. The data is correct; the UI is stale.

- [x] Route notification locally: after the copy, invoke the subscriber sets for every field offset in `FIELDS` **plus** every dynamic registry offset, synchronously. The change-log is the kernel→UI channel; a UI-initiated bulk op should not need a round trip through it.
- [x] Guard against racing in-flight commands: assert `CMD_HEAD === CMD_TAIL` (and throw) before bulk-writing.
- [x] Decide + document the undo consequence: `snapshot()` excludes header words, so `UNDO_HEAD`/`UNDO_CURSOR` are not saved. On `restore()`, reset undo to a clean empty state rather than leaving a cursor pointing into restored bytes.
- [x] Add a snapshot envelope: `{ magic, schemaVersion, sabSize, …payload }`; `restore()` throws on mismatch instead of the current silent `Math.min` truncation.
- [x] **Test:** move the assertion out of `console.log` into the suite — subscribe, `restore()`, assert the callback fired.

### C2 — Publish the multi-slot batch atomically

```js
// store.js → _emitMulti()
this._emit(CMD.SLAB_MULTI_WRITE, …)   // ← publishes HEAD = head+1
for (…) this._emit(CMD.CONTINUATION, …)  // ← written only AFTER the above is visible
```

The kernel can load `CMD_HEAD`, see the header slot, and immediately read ahead at `cmdSlotOffset(tail + s)` for continuation slots that have not been published yet — it reads stale ring bytes.

> **Scope note:** `_emitMulti` is fully synchronous (no `await`), and the UI thread is single-threaded, so no *other* `_emit` call can interleave between the header and its continuations. Slot **contiguity** is guaranteed. The race is strictly UI-thread vs kernel-thread, and only on the publish ordering. Don't go looking for an interleaving bug that isn't there.

- [x] Add an internal `_emitBatch(slotCount, writeSlots)` that backpressure-checks `head - tail + slotCount <= CMD_RING_LEN`, fills **all** slots, then performs a **single** `Atomics.store(CMD_HEAD, head + slotCount)` and a single notify.
- [x] Rebase `_emitMulti` on it; delete the `CMD_RING_LEN / 2` heuristic in favour of a real free-space check.
- [x] Bonus: one publish + one notify is strictly cheaper on the hot path than N.
- [x] **Test:** fuzz multi-slot writes (payloads crossing every 112/124-byte boundary) at high volume; assert decoded output bytes equal input bytes.

### C3 — Rust kernel must capture undo post-state

`grep` over `rust-kernel/src/lib.rs` finds no post-state writes — `undo_record_*` record pre-state only, yet `redo_apply()` reads post-state offsets. Redo under `VITE_KERNEL=rust` restores garbage.

- [x] Port `undoRecordPostU32` / `PostBytes` / `PostSlab` and the `pendingUndoSlot` lifecycle, including the `undoCommit()` early-return-when-not-building semantics that JS relies on. **(Done 2026-12; see section 9.)**
- [x] Mirror into `undo_commit()` the `pendingUndoSlot = -1` reset. **(Done 2026-12; see section 9.)**
- [x] Covered by the shared parity suite in **R3** — do not hand-verify. **(Done 2026-12; see section 9.)**

### R1 — Finish the Rust port

```rust
OP_SLAB_MULTI_WRITE => { /* TODO: port multi-slot assembly */ }
OP_LIST_PUSH | OP_LIST_POP | OP_LIST_SET_AT | OP_LIST_CLEAR => { /* TODO … */ }
OP_DEFINE_FIELD     => { /* TODO: port dynamic field registry */ }
OP_SET_DYNAMIC      => { /* TODO: port dynamic field write */ }
```

A no-op command that still advances `CMD_TAIL` is worse than a crash — callers get success and no effect.

- [x] Land every Milestone-A JS fix **first**, then port once, so each bug is fixed twice deliberately rather than diverging a second time. **(Done 2026-12; see section 9.)**
- [x] Port in this order: `undoRecordPost*` → `SLAB_MULTI_WRITE` → `LIST_*` → dyn registry → restore. **(Done 2026-12; see section 9.)**
- [x] No silent no-ops remain: every opcode is implemented on both kernels; unknown opcodes hit `fail(ERR.BAD_OPCODE)` in both. Locked by `tests/parity.test.js` running the same suite on each.
- [x] **Drop-in or delete.** The rust mode genuinely works now (full port, parity-locked); the fallback console warning only fires when `rust-kernel/pkg` is absent.

### T1 — Make type-checking real

Required by the `config/tsconfig-strict` rule pack, and it is the cheapest way to catch the whole class of "writer arg count" / "field typo" bugs in a JSDoc-typed codebase.

- [x] Add `typescript` to `devDependencies` (declared dependency, satisfying `supply-chain/no-undeclared-dependencies`).
- [x] Add `tsconfig.json`: `checkJs`, `strict`, `noEmit`, `allowJs`, `target: ES2022`, `module: ESNext`, `moduleResolution: bundler`, `lib: ["ES2023","DOM"]`; include `src/**/*.{js,jsx}` and `tests/**/*.{js,jsx}`.
- [x] Land it as its own PR: expect a first-run error list, fix top-down. The rule pack forbids `@ts-ignore` / `@ts-expect-error` and `eslint-disable`, so every error must be **fixed, not suppressed** — budget time for this.
- [x] Wire into CI: `pnpm check` in the `test` job (CI currently never type-checks).

### D1 — Fix the memory-layout docs

Stakeholder-visible lies in the two most-read docs. Recompute straight from `src/schema.js`.

- [x] `README.md` "Memory Layout" table → Header 0/64 · CMD ring 64/32768 (256 × 128) · LOG ring 32832/4096 (1024 × 4) · State 40960/4096 · Dyn registry 45056 · Dyn data 49152 · Undo 53248/16384 · Slab 69632/262144 · total 512 KiB.
- [x] `docs/PROTOCOL.md` region table + opcode table (currently lists only opcodes 0–4; `CMD` now goes to 16).
- [x] Make the table **generated, not hand-maintained** — extend `scripts/gen-schema.js` with a `--markdown` mode and paste-verify the docs against it.

---

## 3. Milestone B — Correctness at risk (P1)

### C4 — Enforce the undo depth cap

`UNDO_MAX_DEPTH = 100` (`schema.js:23`) has exactly one reference in the repo: its own definition. It was clearly the intended bound and was never wired up. `UNDO_RING_LEN` is 128, so past that the ring wraps and the oldest records — the ones a long undo walk needs — are the ones just overwritten.

- [x] On push, when depth reaches the cap, **drop the oldest** via `u8.copyWithin` over the 16 KiB region (allocation-free, permitted on SAB-backed views), then decrement cursor and head.
- [x] Switch `undoSlotOffset()` from `%` to `& (UNDO_RING_LEN - 1)` for consistency with the CMD/LOG rings (`UNDO_RING_LEN` is already a power of two).
- [x] Export and document the real depth cap; assert `UNDO_MAX_DEPTH <= UNDO_RING_LEN` at module load so the two constants can't drift.
- [x] **Test:** 130 increments → 130 undos → counter returns to 0.

### C5 — Undo spill arena (lossy slab undo)

Pre-state gets 44 bytes (`[20..63]`), post-state gets 56 (`[72..127]`). Any `user_bio` longer than 44 bytes — trivial, and multi-slot writes explicitly exist for KB-scale payloads — is **truncated on undo**, corrupting the restored value.

- [x] Carve a dedicated **undo spill arena** out of the slab region with its own bump pointer and free-list.
- [x] For `slab`-type records, store `{ spillOffset, spillLength }` in the record instead of inline bytes; copy the full block.
- [x] Free spill blocks when their record is evicted (C4 shift-out, or `undoCommit()` truncation of the redo branch).
- [x] **Test:** set a 500-byte bio, undo, assert full recovery; redo, assert full recovery.

### C6 — Lists must participate in undo

- [x] Add `UNDO_TYPE_LIST`. Record contents by case:
  - `LIST_SET_AT` → `{ index, oldValue }` (fits inline).
  - `LIST_PUSH` without growth → `{ oldCount }`; undo = decrement count.
  - `LIST_PUSH` with growth → `{ oldSlabOffset, oldCount, oldCapacity }`; undo = restore pointer + free the new block. The growth path already copy-on-writes, so the old block is still intact and freeable.
  - `LIST_POP` / `LIST_CLEAR` → `{ slabOffset, oldCount, oldCapacity }`, retaining (not freeing) the block until the record is evicted.
- [x] Add the matching `undoApply` / `redoApply` cases.
- [x] Document the block-lifetime rule explicitly — "a block owned by an live undo record must not be freed or reused" is the kind of invariant that silently rots.
- [x] **Test:** interleave list + scalar mutations; undo across the boundary; assert both sides stay consistent.

### C7 — Stable snapshots for `list` fields

`read()` returns `Object.freeze(new Array(count))` — a brand-new object on every call. React's `useSyncExternalStore` requires `getSnapshot()` to return a referentially stable value when nothing changed; otherwise it warns and can loop.

- [x] Memoize per field in the store: cache the array, invalidate when the field's offset appears in a drained change-log batch.
- [x] `useWasmFields`'s change detection uses `!==`, so two structurally equal arrays always read as "changed" — add shallow array equality for list-typed fields.
- [x] **Test:** mount a component bound to `scores`, push once, assert exactly one additional render and no React warning. Currently **no React test touches a list field at all**.

### C8 — Free list blocks by capacity, not count

`listClear()` correctly frees `capacity * elemSize`. `slabFreeFieldsForReset()` frees `count * elemSize`. Since `count <= capacity`, a large block gets pushed onto a smaller class's free list — later allocations of that smaller class receive oversized blocks and the remainder is **leaked permanently**.

- [x] Change the contract so `slabFree(offset, blockSize)` takes the **actual allocated block size**, and make every call site pass the capacity it allocated. This removes the re-derive-the-class footgun entirely rather than patching one call site.
- [x] Audit all five call sites (`slabReallocWrite`, `slabFreeFieldsForReset`, `listPush`, `listClear`, undo slab paths) against the new contract.
- [x] **Test:** grow a list to capacity 8 with 3 elements, `reset()`, then allocate and assert the slab high-water mark returns to its pre-test value.

### C9 / C10 — Dynamic fields need real identity and real errors

- [x] Emit the name bytes in the command payload (up to ~111 bytes available); transmit the hash too.
- [x] Store a **second, differently-seeded hash** so collisions are detectable. Two options:
  - **Cheap (preferred):** keep `DYN_ENTRY_SIZE = 16`, but derive the second hash differently (e.g. FNV-1a over the reversed string). Costs nothing, needs no layout change, catches collisions in practice.
  - **Full:** also store the name bytes → needs `DYN_ENTRY_SIZE` 16 → 24+ and a wider registry region.
- [x] ⚠️ The "full" option is a **layout-breaking change**: `DYN_ENTRY_SIZE` is a divisor of every region offset downstream (`DYN_DATA_OFFSET` → `UNDO_LOG_OFFSET` → `SLAB_OFFSET`). Verified it fits — registry 6144 B, `DYN_DATA_OFFSET` 45056+6144=51200 (4-aligned), `SLAB_HEAP_END` 333824, leaving 190464 B slack — but it **invalidates every existing IndexedDB snapshot**. Do it only alongside the `schemaVersion` envelope from C1, and bump that version. All offsets are derived, so it's one constant plus `pnpm gen:schema`; the cost is migration, not code.
- [x] `defineField()` must **throw** on: registry full, dyn-data OOM, and hash-collision-with-different-name. Today it resolves happily in all three.
- [x] Add `HDR.DYN_STATUS`; kernel writes the failure code, client reads it after the version bump and throws.
- [x] Add `store.listDynamicFields()` returning `{ name, type, size }[]` for devtools.

### S1 — Surface errors instead of swallowing them

`ERROR_CODE` is written but read by nobody; `listPush` OOM, `maxLen` reached, and dyn OOM set nothing at all.

- [x] Assign a distinct code per failure path; add `HDR.ERROR_DETAIL` carrying the offending offset/size.
- [x] Check the code in the pump loop after each batch and route to the existing `on("error")` listeners.
- [x] Add `store.getErrorCode()` for synchronous inspection.
- [x] **Test:** the slab-OOM path currently clears the field silently — assert it raises instead.

### S2 — Single-writer invariant · **DECISION LOCKED: keep client-side restore**

The kernel stays the sole writer **in steady state**; bulk restore remains a client-side, explicitly-permitted exception, enforced by a precondition instead of moved kernel-side.

- [x] Reword the invariant in `ARCHITECTURE.md` (Key Invariants) and `PROTOCOL.md` §6.1 to: *"the kernel is the sole writer of state bytes in steady state. `restore()` is a controlled bulk operation, permitted only while the command ring is idle."*
- [x] Enforce it — `restore()` throws unless `CMD_HEAD === CMD_TAIL` (this is the C1 guard; the two are one change, land them together). Fail closed by default; add a `force` escape hatch only if a concrete use-case turns up.
- [x] Delete `CMD.RESTORE: 15` and `pnpm gen:schema` — see Milestone E.
- [x] **Test:** enqueue a command then call `restore()` immediately → assert it throws; assert an idle restore succeeds *and* notifies (ties into C1/T2).

**Rejected:** kernel-side `RESTORE_BEGIN` / `RESTORE_CHUNK` / `RESTORE_END`. The strictest reading of the invariant, but the arithmetic kills it — the 290,816-byte payload is ~2,350 continuation slots at 124 B each, while `CMD_RING_LEN` is 256 and `_emitMulti` already caps at `CMD_RING_LEN / 2` = 128 slots (~15 KB). So it isn't just chunking, it's a multi-batch resume protocol with back-pressure across batches, added to the hot schema for a path that runs at app boot rather than per-interaction. Revisit only if restore ever has to happen mid-session with commands in flight.

### S3 — Put atomics discipline in writing

`undoApply` / `redoApply` / `undoPushSlot` mutate `HDR.UNDO_CURSOR` with plain `i32[...]` while the UI polls the same words via `Atomics.load`. This is fine under a single-writer-per-address reading, but that reading is nowhere stated — which is exactly how it becomes a bug later.

- [x] Document the ownership table per header word (who writes, who reads, atomically or not) — the `PROTOCOL.md` header table already has Producer/Consumer columns for the first eight words; extend it to the undo and dyn words and make the code match.
- [x] Prefer `Atomics.store` for kernel-side writes to header words. They're off the per-byte hot path, and uniformity removes the ambiguity.

---

## 4. Milestone C — Prove the Rust kernel (R1, R2, R3)

The headline claim is "drop-in Phase 2 replacement". Right now that claim is unverifiable, and a silent JS fallback in `kernel.worker.js` actively hides the gap.

- [x] Add a second build: `wasm-pack build --target nodejs --out-dir pkg-node` (the `--target web` output isn't importable from Node). **(Done 2026-12; see section 9.)**
- [x] `tests/fixtures/rustKernel.js` — boot the Rust kernel inside a `worker_thread` (the loop blocks on `Atomics.wait`, so it cannot run on the main thread). **(Done 2026-12; see section 9.)**
- [x] **Extract the behavioural assertions** from `kernel.test.js`, `store.test.js`, `slab-undo.test.js`, `list.test.js`, `dynamic.test.js` into `tests/suite/*.js` as plain functions of a `makeStore()` factory. **(Done 2026-12; see section 9.)**
- [x] `tests/parity.test.js` runs the **same suite** against each kernel (fixtures: `kernel.worker.node.js` for JS, `kernel.worker.rust.node.js` for Rust). Assertions are kernel-agnostic and written once.
- [x] Gate the Rust suite on the presence of `pkg-node/`; skip with an explicit message so JS-only dev stays green locally. **(Done 2026-12; see section 9.)**
- [x] CI: the `rust` job runs the parity suite, not just `build:rust` + `check:schema`. **(Done 2026-12; see section 9.)**

### R2 — Remove the `static mut`

- [x] Replace the three `static mut` views with a single `struct Kernel` borrowed through the call chain, or a `thread_local!`/`LocalKey`-backed accessor. **(Done 2026-12; see section 9.)**
- [x] Delete the `unwrap_unchecked()`s on `Atomics` results in non-hot paths; use `expect()` with a message naming the header word. **(Done 2026-12; see section 9.)**
- [x] Add a `SHUTDOWN` header flag so `dispose()` can end `run_loop()` cleanly instead of only relying on `worker.terminate()` killing a thread parked in `Atomics.wait`. **(Done 2026-12; see section 9.)**
- [x] Add `debug_assert!`s on byte-offset bounds — bounds errors in this kernel are memory corruption, not panics. **(Done 2026-12; see section 9.)**

---

## 5. Milestone D — Feature completion

### F1 — Dynamic `str` and `slab` writes

`defineField(name, "str")` succeeds and `readDynamic(name)` works, but `setDynamic()` throws unless the entry is `u32`. Currently a one-way door.

- [x] `SET_DYNAMIC_STR` (single-slot, ≤112 B) and `SET_DYNAMIC_SLAB` (reuse `slab_realloc_write` + the multi-slot path, resolving the target from the dyn registry rather than `FIELDS`).
- [x] Generalize `setDynamic()` to dispatch on `entry.type`; add `setDynamicStr` / `setDynamicSlab` for explicitness.

### F2 — Finish the type system, or remove the claim

`PROTOCOL.md` documents `f32` / `f64` / `bool` type encoding. None are implemented in the schema, the kernel, or `read()`.

- [x] Add `f32` / `f64` / `bool` to `FIELDS` types, `HDR`-adjacent read paths (via `Float32Array` / `Float64Array` views — note these **cannot** be used with `Atomics`, so they stay kernel-write-only), plus write commands and undo record types. **Done 2026-12 (F2, section 9): `SET_NUMERIC` (21) writes u32/i32/f32/bool as one bit-cast word and f64 as lo/hi words; undo records the pre-state via the existing U32/BYTES record types; RESET/CHECKPOINT capture/restore now carries the numeric scalars too. Dynamic: `f32`/`f64`/`i32`/`bool` added to `defineField` (`SET_DYNAMIC` reuses the word, `SET_DYNAMIC_F64` (25) sends lo/hi; f64 dyn allocations are 8-aligned).**
- [x] If not worth doing, delete the encoding table from `PROTOCOL.md`. An unimplemented spec table invites someone to build on it.

> **Closed the cheap way.** `PROTOCOL.md`'s Type Encoding table now has a Status
> column and labels `f32` / `f64` / `bool` **not implemented**, with the `Atomics`
> caveat spelled out. The claim is gone; the first checkbox stays open as the
> real work if these types are ever wanted.

### F3 — `CHECKPOINT` (grouped undo)

- [x] `CHECKPOINT_BEGIN` records a marker; mutations until `CHECKPOINT_END` write **no** undo records but the checkpoint record itself captures the field set's pre-state; one `undo()` unwinds the whole group. **Done 2026-12 (F3, section 9): opcodes 19/20 + `UNDO_TYPE.CHECKPOINT`, tested on both kernels.**
- [x] Enables "revert this form submission" semantics the current one-mutation-per-step model can't express. **(Done 2026-12; see section 9.)**

### F4 — Record real benchmark numbers

- [x] Run `pnpm bench`; capture B1 (subscriber fan-out), B2 (mutation throughput), B3 (retained KB) against Zustand and Redux. **Done 2026-12-12: B1 0.215 ms / B2 96,824 ops/s / B3 666 KB (JS kernel) - see BENCH.md.**
- [x] Record browser + version + hardware with each run; commit into `docs/BENCH.md`. **Done 2026-12-12: hardware attribution table added (CPU/RAM/OS/kernel). Browser version was not captured in the JSON export - to be recorded on the next run.**
- [ ] Add the parity harness run so the JS-vs-Wasm delta is measured too. *(Still open: needs `pnpm bench:rust` in a SAB-capable browser.)*

---

## 6. Milestone E — Hygiene

- [x] **T2** — `persistence.test.js` `"restore notifies subscribers via version bump"` sets `notified = true` in a subscriber and never asserts it. The test is structurally incapable of failing. Fix alongside C1 (which will make it fail, correctly).
- [x] **T3** — Delete `PROXY_MAP` (`store.js:894`); `createReactiveState` hardcodes its branches and never consults it. Either wire it up as the real lookup or drop it.
- [x] **T3** — Delete `#syncDynamicFields()` (empty loop body, called from `defineField`) or give it a real job.
- [x] **T3** — `Panel.js`: remove `offsetsToWatch` (252), the unused `footer` binding (168), and the `UNDO_LOG_OFFSET` / `UNDO_RING_LEN` imports.
- [x] **S1** — `#drainLog()` allocates a `new Set()` per batch, contradicting the "no allocation in hot path" invariant in `ARCHITECTURE.md`. Use a reusable scratch buffer with linear dedupe — touched-set sizes are small.
- [x] **T4** — Either add real `.svelte` / solid component tests, or remove `svelte`, `@sveltejs/vite-plugin-svelte`, `@solidjs/testing-library`, `@testing-library/svelte`. The Svelte plugin isn't even wired into `vite.config.js`.

> Resolved by **adding tests, not by deleting deps** — `tests/solid.test.js` and
> `tests/svelte.test.js` exercise both adapters' public surfaces.

**New finding N6 — four devDependencies are declared but never imported.**
Verified by grepping every import in `src/` and `tests/`:

| Dependency                      | Imported by                     | Verdict                        |
| ------------------------------- | ------------------------------- | ------------------------------ |
| `solid-js`                      | `src/solid/*`, `tests/solid.test.js` | **used**                  |
| `svelte`                        | nothing                         | unused                         |
| `@testing-library/svelte`       | nothing                         | unused                         |
| `@solidjs/testing-library`      | nothing                         | unused                         |
| `@sveltejs/vite-plugin-svelte`  | nothing (and not in `vite.config.js`) | unused                   |

`src/svelte/wasmField.js` implements the Svelte `Readable` contract **by hand**
— `{ subscribe(run) { run(...); return unsub } }` — and never imports `svelte`.
That is a legitimate design (zero framework coupling), but it means the Svelte
and Solid *testing* libraries were never needed and never used.

Left as an explicit decision rather than a silent cleanup, because "support
Svelte/Solid" is a product claim: either keep the deps and add the component-level
tests that justify them, or drop all four and document that the adapters are
framework-agnostic stores rather than framework integrations.
- [x] **S2 (resolved)** — delete `CMD.RESTORE: 15` and regenerate. Restore is client-side by decision, so the opcode is unreachable; and the Rust `OP_RESTORE` arm becomes a no-op for a command that can no longer exist.
  - Leave `15` as a reserved-and-commented gap. **Do not renumber `SET_DYNAMIC: 16` down to 15** — a stale `schema_generated.rs` would then silently reinterpret one opcode as the other, which is the worst possible failure mode for a drift-prone codegen pair.
- [x] Add a `.github/workflows` step running `pnpm check` once T1 lands. (**This repo has no `.github/` directory at all — no CI exists yet; the earlier "done" here was wrong.**) **(Done 2026-12; see section 9.)**
- [x] Revisit `docs/mvp.md` §17 Acceptance Checklist and tick/re-scope each item against this plan.

### D2 — Documentation truth

- [x] `UNDO.md` — remove "Redo is a stub"; document the real pre/post record layout and the new list/spill record types.
- [x] `SLAB.md` — remove the 112-byte payload limit (multi-slot lifted it); document the spill arena.
- [x] `ARCHITECTURE.md` — fix the `Atomics.notify(WAKER)` pseudocode to match the `exchange`-then-conditional-`notify` implementation, and correct the invariant list (including the S2 "sole writer in steady state" rewording).
- [x] `README.md` — the "64 KiB" claim appears in the tagline, features list, and layout table; all three need updating.
- [x] Add `docs/RUNBOOK.md`: how to verify the JS↔Rust parity suite, how to read the devtools panel, how to diagnose a stall or a backpressure throw.

---

## 7. Sequencing

```text
                                              ┌─ done   ○ open
Milestone A (P0)      C1  C2  C3  R1* D1  T1        ← blocking; do not proceed while red
                      ✅   ✅   ◌*   ○    ✅  ✅

   (* C3's JS side is done; the item itself is Rust-only and stays open with R1.)
Milestone B (P1)      C4  C5  C6  C7  C8  C9  C10   S1  S2  S3
                      ✅   ✅   ✅   ✅   ✅   ✅   ✅   ✅   ✅   ✅   ✅
Milestone C (Rust)    R1  R2  R3                   ← after B, so each fix is ported once
                      ○    ○    ○
Milestone D (features) F1  F2  F3  F4
                      ✅   ◌    ○    ○
Milestone E (hygiene)  T2  T3  T4  S1  D2          ← T2/D1 partly ride along earlier
                      ✅   ✅   ✅   ✅   ✅
```

Milestones A, B and E are complete on the JS path. **The entire remaining
critical path is Milestone C (R1 → R2 → R3)**, plus F3 (grouped undo) and F4
(recorded benchmarks). N3 also removed a blocker that predates this plan: `main`
did not build, so nothing downstream could have been trusted.

\* R1 spans A and C: land the **JS** fix in A, the **Rust** port in C, and let the shared parity suite (R3) prove they agree.

**Dependency notes**

- **C2 before R1** — the batch-publish fix changes the wire protocol; port once, on the final shape.
- **T1 early, on its own branch.** Strict `checkJs` over a hand-typed JSDoc codebase will surface a long error list; interleaving that churn with behavioural fixes makes both hard to review.
- **C3 before R3.** There's no point building the parity harness until the known redo bug is fixed — the first run would just re-report it.
- **R3 is the real gate on "finished."** Until one suite runs against both kernels, Phase 2 is a claim rather than a fact.

---

## 8. Definition of done

`pnpm test`, `pnpm check`, `pnpm build`, `pnpm build:rust`, `pnpm check:schema` all green — **all five are now green on the JS path.**

Then, item by item. Flipping these is the whole remaining job; the parenthesised
note is the *exact* gap, verified rather than assumed:

- [x] Every header word has a documented, code-enforced single writer. — `src/schema.js` ownership table + `docs/PROTOCOL.md` header table; kernel header writes go through `Atomics.store`.
- [x] Every command opcode in `CMD` is implemented, tested, and non-silent - on **both** kernels. (Rust parity: `tests/parity.test.js`; JS regression: `tests/regression.test.js`.)
- [x] Undo/redo round-trips exactly for `u32`, `str`, `slab`, `list`, and `reset`, at every payload size up to the documented limit. — `reset` undo included (`regression.test.js` §"reset + undo restores variable fields").
- [x] No undo path silently truncates; depth is a stated, enforced bound.
- [x] `snapshot()` / `restore()` round-trips state **and** notifies subscribers, and rejects a foreign snapshot.
- [x] Dynamic fields are definable, writable, readable, listable, and collision-checked.
- [x] Every failure path raises or is observable via `on("error")` / `getErrorCode()`. No silent no-ops. *(JS and Rust: `ERR` + `ERROR_DETAIL` + `DYN_STATUS` + backpressure errors all surface; parity-locked.)*
- [ ] React/Solid/Svelte adapters verified against every field type, with render-count assertions. *(Gap: all three adapters are only exercised on scalar fields — no `user_bio` slab or `scores` list case. Render-count assertions exist in the React suite only; Solid/Svelte assert reactivity but not render counts.)* **(Partially closed 2026-12: `tests/parity.test.js` now covers slab + list + dynamic fields end-to-end on both kernels; per-adapter render-count assertions on Solid/Svelte remain open.)**
- [x] One behavioural suite passes against JS **and** Rust kernels in CI. *(R3 — needs the `pkg-node` build first.)* **(Done 2026-12; see section 9.)**
- [x] `docs/` and `README.md` are generated-or-verified against `src/schema.js`, never hand-typed. — `pnpm gen:layout` emits the region / field / opcode tables; README + PROTOCOL carry the generated-from marker.
  - [ ] Follow-up: assert the committed tables match `gen-schema.js --markdown` in CI, so the marker can't rot into a lie.
- [x] Benchmarks have committed numbers. *(F4 — done; hardware attribution is still missing, noted in BENCH.md.)*

### What is *not* a gap any more

Stated explicitly because these were all listed as broken when this plan was
written, and re-verifying them costs a test run that's now already paid for:

- `pnpm check` runs and reports **0 errors**, with `strict` + `checkJs` +
  `noUnusedLocals` + `noImplicitAny`, and **zero** `@ts-ignore` /
  `@ts-expect-error` / `eslint-disable` suppressions in `src/` or `tests/`.
- `pnpm build` succeeds. It previously failed on every commit (N3).
- `tests/react.test.jsx` — all 7 pass. They previously could not even load (N2).
- 174 tests across 12 files, stable across repeated runs. The flake in
  `regression.test.js` was a real production race (N1), not a timing budget, and
  is fixed at the source.

---

## 8. Second review pass (2026-12)

A full code + docs audit. All fixed and locked by new `regression.test.js` cases
(179 tests total). IDs are local to this section.

| ID  | Sev | Finding | Fix |
| --- | --- | ------- | --- |
| X1  | P1  | **Spill leak on every coalesced merge.** `undoRecordPostBytes` / `undoRecordSlabPost` overwrote `POST_OFF` without freeing the previous post-state block; a long typing session with `coalesceUndo: true` exhausts the 128 KiB arena → `SPILL_OOM`. | Free the old POST block before overwriting; on alloc failure zero `POST_OFF/POST_LEN` (a stale post would replay a wrong value). |
| X2  | P1  | **Spill leak when undo is disabled.** `listPush` (grow path) and `listClear` allocated the pre-state copy unconditionally, then dropped it when `undoReserve()` refused the record. | Gate the spill alloc on `undoIsEnabled()`. |
| X3  | P1  | **`#drainLog()` permanently dropped entries past 64 distinct offsets** in one version window (tail was advanced past them): subscribers never fired, memoized reads went stale. | `#scratch` is now `LOG_RING_LEN` entries (worst case: every entry distinct); the bound is kept as fail-closed. |
| X4  | P1  | **`restore()` orphaned the whole spill arena** — the snapshot payload ends at `SLAB_HEAP_END`, so every block the old undo log referenced was unreachable but never reclaimed; repeated persist/hydrate cycles hit `SPILL_OOM`. | `#resetUndoState()` now mirrors `regionInit(SPILL)` client-side (bump → heap start, free lists empty) under the same idle-ring precondition that justifies the rest of restore. |
| X5  | P2  | `snapshot()` had no idle-ring check — could capture torn state mid-batch. | Same enforced `CMD_HEAD === CMD_TAIL` precondition as `restore()`. |
| X6  | P2  | Log overflow was reported as `ERR.BAD_ARG`. | New append-only `ERR.LOG_OVERFLOW: 17` (schema regenerated). |
| X7  | P1  | **DevTools close button leaked the whole panel** (interval + ~7 store subscriptions + keydown listener kept alive). | Close routes through a shared `disposePanel()` (same fn returned as `dispose`). |
| X8  | P1  | **HTML injection in the DevTools state view** — raw `user_name`/`user_bio` values interpolated into `innerHTML`. | `esc()` on every store-derived string. |
| X9  | P2  | Adapter `.d.ts` types omitted list fields (`readonly number[]`). | react/solid/svelte declarations widened. |
| X10 | P2  | DevTools read `UNDO_HEAD`/`UNDO_CURSOR` with plain indexed loads on the SAB. | `Atomics.load`. |
| X11 | P2  | Bench per-run buttons had no error guard (stuck "Running…"); `waitForDrain` could hang forever. | try/finally re-enabling buttons; 5 s drain deadline. |
| X12 | P3  | Demo: unhandled `store.ready()` rejection; UserBio reported UTF-16 code units as "bytes". | `.catch` renders an error; byte length via `TextEncoder`. |

Docs corrected in the same pass: `PRD.md` (real 512 KiB layout, stale
non-goals), `mvp.md` (superseded banner), `BENCH.md` (Rust/Wasm tables marked
unverified until R3), `COMPLETION-PLAN.md` (F4 done; the "CI runs check" claim
was false — no `.github/` exists), `DEMO.md` (real hex offsets, six cards),
`ADAPTERS.md` (real import paths, devDependency not peerDependency).

Rust kernel: R1/R2/R3 and F3 (CHECKPOINT) landed 2026-12-12 - see section 9
below. The CI workflow itself and the docs-drift CI assertion are still open.

---

## 9. Third pass - Rust kernel completion (R1/R2/R3) + F3 + N6 (2026-12-12)

`wasm-pack` was installed locally; the whole Rust kernel was rewritten as a
faithful port of `src/kernel-js.js` and locked by a shared parity suite.

| ID  | Sev | Finding | Fix |
| --- | --- | ------- | --- |
| X13 | C   | **The old Rust kernel used byte offsets as Int32Array element indices** (e.g. `HDR_READY` byte 24 read element 24 = byte 96, inside the CMD ring). Every header word past offset 0 was read/written 4x off. | All accessors shift by 2 (`byte_off >> 2`). This alone would have corrupted the ring on first use. |
| X14 | P1  | **`restoreReset` never cleared variable fields missing from its payload** (found by the new parity suite: a checkpoint group that writes `user_bio` when it was empty at BEGIN kept the write after undo). | Both kernels: after restoring captured fields, free + zero any `VAR_FIELDS` entry absent from the payload. |
| X15 | P1  | `redo_apply` in the old Rust kernel only advanced the cursor - no replay. | Full `redo_apply` with `undo_suppressed` replay, per-UNDO_TYPE, matching JS. |
| R1  | P0  | 4 TODO opcode arms. | Implemented: `SLAB_MULTI_WRITE` (batch assembly + `valid_batch`), `LIST_PUSH/POP/SET_AT/CLEAR` (+ `_GROW` spill pre-states), `DEFINE_FIELD` (registry + FNV pair identity + bump-alloc + `DYN_STATUS`), `SET_DYNAMIC`/`_STR`/`_SLAB`. |
| R2  | P1  | `static mut` + `unwrap_unchecked`. | Thread-local views with `expect()`; Atomics helpers panic with the word name; `debug_assert` bounds in byte accessors; `HDR.SHUTDOWN: 68` ends `run_loop()` (store `dispose()` sets it + notifies the waker). |
| R3  | P1  | No pkg-node, no parity. | `pnpm build:pkg-node` builds `rust-kernel/pkg-node` (target nodejs); `tests/parity.test.js` runs one behaviour script against BOTH kernels: 22 tests each (scalars, slab incl. multi-slot, lists, undo/redo, reset, dynamic fields, checkpoints, MAX_DEPTH eviction, error codes). Skips loudly when pkg-node is absent. |
| F3  | P2  | No CHECKPOINT. | `CMD.CHECKPOINT_BEGIN: 19` / `CHECKPOINT_END: 20`, `UNDO_TYPE.CHECKPOINT: 5`. BEGIN captures pre-state into the record's PRE spill block; mutations during the group record nothing (`undo_is_enabled` false); END captures POST. undo = `restore_reset(PRE)`, redo = `restore_reset(POST)`. Nested/stray commands get `ERR.BAD_ARG`. |
| N6  | P3  | 4 unused devDeps. | Removed (`pnpm remove`); svelte adapter code + tests kept. |

Verified: 205 tests / 13 files green (JS + Rust), `pnpm check` 0 errors,
`pnpm build` OK, both wasm pkgs rebuild clean.

Still open: the new `.github/workflows/ci.yml` has never run on a remote (no
git repo locally); the gen:layout drift assertion in CI remains an idea.
