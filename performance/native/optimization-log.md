# Native COTTAS reader: implementation and optimization log

## Status

* **Phase:** 0–4 implemented and committed; Gate A measured (see below). Phase 5 in progress.
* **Last CI run:** none yet. Pushing to `ecrum19/comunica-feature-cottas` is refused from the sandbox
  (the Claude GitHub App is not installed for that repository), so the PR and its CI wait on that.
* **In flight:** federation suite on WatDiv-10, both backends, cold and warm
  (`performance/native/runs/federation-baseline.jsonl`).
* **Next:** fill in the federation baseline; profile the slowest templates; evaluate a merge
  (leapfrog) strategy for joins inside the executor, as suggested for WatDiv C3.

## Gate A (Phase 3)

`micro.js` on WatDiv-10, medians of 30 warm runs, both backends in this sandbox.

| Operation | DuckDB here | Plan target | Native |
| --- | ---: | ---: | ---: |
| `openCottasDocument` | 34–85 ms | ≤ 20 ms | 8.3 ms |
| `countPattern`, bound subject, warm | 2.02 ms | ≤ 0.10 ms | 0.092 ms |
| `searchBindings`, bound subject, limit 100, warm | 5.76 ms | ≤ 0.50 ms | 0.618 ms |
| `searchBindings(?s, likes, ?o)`, limit 100, warm | 8.12 ms | ≤ 1.00 ms | 0.144 ms |
| full scan into RDF bindings, one call / paged | 6,317 / 16,012 ms | ≤ 2,866 ms | 2,184 / 1,342 ms |

Four of five targets are met. The bound-subject page misses its target by 1.24×, inside the 2× the
plan tolerates before stopping: each iteration asks for a different user, so its 60 terms are new
and go through the N3 parser. That is the first optimization to try.

## Deviations from the plan

Each with the evidence that led to it.

1. **Decoded values stay strings, but repeated values are stored once (D5).** The plan's
   `{ values: string[], ids: Int32Array }` is kept. Measured on WatDiv-10, keeping values as UTF-8 byte
   ranges instead would save about 40% of the decoding time (strings add 60% to decoding) and little
   memory, at the cost of encoding every lookup key; since warm queries pay neither, strings won. Pages
   without a dictionary are deduplicated on consecutive equal values, one byte comparison per row, which
   removes nearly all duplicates of a sorted column.
2. **Statistics without column orders are used.** DuckDB writes no `column_orders` in the footer, so
   following the letter of the Parquet specification would discard every statistic of every COTTAS file.
   `min_value`/`max_value` were introduced together with byte-order semantics for strings; the deprecated
   signed `min`/`max` fields are never read, and a column whose listed order is not the type order keeps
   no statistics.
3. **No check that row groups do not overlap when opening (D4).** Row groups are searched independently,
   and statistics only rule a group out, so the order between groups never affects a result. Sortedness
   is checked per row group and per component, the first time a search relies on it, and a failed check
   marks that row group, not the whole index, unsorted.
4. **Fixtures with several row groups use 2048-row groups.** DuckDB never writes row groups smaller than
   its vector size of 2048 rows: `ROW_GROUP_SIZE 3` silently produces one group. Fixtures that need runs
   crossing row groups hold a few thousand rows instead.
5. **Gate A against DuckDB measured here.** This sandbox runs DuckDB 1.1–2.6× slower than the plan's Mac
   (see `baseline.md`), so the targets are read relative to it.
6. **Engine tests run on both backends in every run**, through `describe.each` and the actor's
   `openDocument`, rather than behind a `COTTAS_BACKEND` variable that CI would have to set. The harness
   (`run-query.js`) does read `COTTAS_BACKEND`.
7. **Filter joins evaluate the pattern once and test each solution against hash sets of the rows.** The
   plan's alternative, one evaluation per row with deduplication by scan position, cannot tell apart
   identical matches found through different index files. One evaluation is what DuckDB's `EXISTS` does
   too, and filter joins never showed up in the WatDiv federation counts (`openFilterJoin` = 0).
8. **`countJoin` estimates by extrapolation.** Beyond the budget, the count of the batches that were
   fully counted is scaled by the share of the first pattern's rows they cover. This reuses the work
   already done and needs no independence assumption. A first version scaled by all rows scanned so far,
   including a batch not yet counted, and underestimated by half (13.5 k for 27 k); fixed and tested.
9. **Bound join rows lead lookups like constants.** In DuckDB a block of values is scattered over the file,
   so constants are preferred. Natively each row's terms become exact keys of a binary search, as good as
   a constant, so the longest bound prefix wins whatever bound it.
10. **The term cache has two generations instead of a strict LRU (D6).** A hit then costs one `Map` lookup
    and no re-insertion; the bound is the same.
11. **The DuckDB backend had a bug, fixed.** The differential test found that a graph variable in a
    pushed-down or bound join under union default graph semantics made the DuckDB decoder parse `NULL` and
    fail. DuckDB's own `searchBindings` binds such a variable to the default graph, which an existing test
    pins down, so the join decoder now does the same. A test covering it runs on both backends.
12. **The `index` metadata holds `spog`, not `spo`.** Both forms are accepted.
13. **Files beyond the plan's layout:** `native/TermCache.ts` (D6) and `CottasUtil.ts`, which holds what
    both backends share so that the DuckDB module can be loaded lazily.
14. **DuckDB is already loaded lazily** (a Phase 6 item), with a dynamic import in `openCottasDocument`:
    the native backend never pays the 80–130 ms of loading DuckDB.

## Attempts

None yet; the loop starts once Gate B has passed.

| # | Hypothesis | Change | Local effect | CI effect | Kept |
| --- | --- | --- | --- | --- | --- |
