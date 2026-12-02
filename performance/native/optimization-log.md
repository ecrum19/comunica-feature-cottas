# Native COTTAS reader: implementation and optimization log

## Status

* **Phases 0–6 done.** DuckDB is an optional peer dependency. The optimization loop converged after
  attempt 19; attempts 20 and 21 came out of the merge join prototype and were measured the same way.
* **Gate B:** passes on the WatDiv-10 federation suite, cold and warm, on every layout, and on the
  WatDiv-100 memory bound; fails the WatDiv-100 per-template bound for one template, L5, with the
  default 512 MB cache, and passes it with 1024 MB (see the CI benchmarks section).
* **CI:** test jobs green on Linux; macOS jobs are cancelled without starting, which skips the
  performance jobs. Creating the pull request and re-running jobs through the API are refused
  (HTTP 403), so all DuckDB comparisons were run locally.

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

With the final code, all five are met: open 8.0 ms, count 0.050 ms, bound-subject page 0.283 ms,
`likes` page 0.254 ms, full scan 1,901 ms in one call and 1,158 ms paged. A bound join of 256 rows
takes 1.5 ms (DuckDB here: 19.4 ms).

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

## Federation baseline (Phase 5, WatDiv-10)

`run-federation.sh`, one query process at a time, first instance of each template. All 100
template × layout digests agree between DuckDB and native, cold and warm.

| Layout | DuckDB cold | native cold | DuckDB warm | native warm |
| --- | ---: | ---: | ---: | ---: |
| single | 5.28 s | 6.96 s | 2.90 s | 0.62 s |
| pred2 | 5.51 s | 12.2 s | 2.83 s | 5.77 s |
| subj2 | 13.1 s | 12.7 s | 5.75 s | 3.79 s |
| subj4 | 13.1 s | 16.8 s | 6.78 s | 6.21 s |
| subj2+nt | 63.5 s | 64.9 s | 4.33 s | 1.69 s |

Native is 4.7× faster warm on one file, but slower cold, and slower on `pred2` warm. Cold, a query
decodes whole column chunks of 122,880 rows and made a string of every value; `pred2` sends one filter
join whose pattern native evaluated unconstrained (deviation 7), 3.75 s against 0.37 s for F4.

## Federation after attempt 11 (commit 5e791e1)

Same suite and machine as the baseline, both backends in one session. All 100 template × layout digests
agree. No template is slower than `1.25 × DuckDB + 20 ms` warm.

| Layout | DuckDB cold | native cold | DuckDB warm | native warm |
| --- | ---: | ---: | ---: | ---: |
| single | 4.68 s | 3.83 s | 2.50 s | 0.25 s |
| pred2 | 5.10 s | 4.20 s | 2.40 s | 0.50 s |
| subj2 | 9.63 s | 5.79 s | 5.00 s | 1.35 s |
| subj4 | 10.83 s | 7.32 s | 6.39 s | 2.18 s |
| subj2+nt | 61.17 s | 56.19 s | 4.04 s | 1.45 s |

`subj2+nt` is dominated by Comunica loading the N-Triples part into its own store, about 2.5 s per query
with either backend, which varies by ±10% between runs.

## CI benchmarks, run locally (final code)

The CI's jbr configurations, run here one after the other for `master` (DuckDB) and this branch
(native), on the same prepared files, with the default 512 MB cache. Totals are what the CI reports
(psbr: the mean time of each query template, summed); medians and the slowest template are over the
mean time of each query instance. Every query instance returns the same results on both (WatDiv:
result hashes; BSBM: result counts).

| Benchmark | DuckDB total | native total | DuckDB median | native median | DuckDB slowest | native slowest | native peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| WatDiv-10 | 2,565 ms | 279 ms | 77.2 ms | 4.0 ms | C3 708 ms | C3 201 ms | 0.42 GB |
| WatDiv-100 | 9,373 ms | 3,710 ms | 134 ms | 12.2 ms | C3 5,993 ms | C3 3,132 ms | 1.05 GB |
| BSBM-1k | 3,099 ms | 56 ms | 207 ms | 5.1 ms | Q8 973 ms | Q5 15 ms | 0.40 GB |
| BSBM-10k | 4,895 ms | 382 ms | 280 ms | 13.5 ms | Q8 1,774 ms | Q1 112 ms | 1.04 GB |

**Gate B on WatDiv-100:** peak RSS 1.05 GB, below `cacheSize + 1 GB` = 1.5 GB. One template is slower
than 1.5 × DuckDB: L5, 252 against 112 ms. It starts cold in every jbr round, because C3, run before
it, passes over 658 MB of chunks and flushes the 512 MB cache (attempts 16 and 17 tried to avoid that
and were rejected). S2, L2 and S4, which failed for the same reason, no longer do since attempt 20.
With `cacheSize` 1024, measured before attempt 20 but not made the default since that is the plan's
open question 10.4, no WatDiv-100 template is slower than 1.25 × DuckDB + 20 ms, the total is 1,672 ms
and the peak RSS 1.79 GB, below 2 GB; BSBM-10k takes 135 ms.

## Joins in the source against single patterns (`joinPushDown`)

The final code with the default `joinPushDown: true`, where a basic graph pattern reaches the source
whole and the native backend plans and joins it, against `joinPushDown: false`, where only single
patterns reach it and Comunica plans and joins them with its own actors. Same session, default 512 MB
cache; DuckDB is `master`. Totals sum the mean time of each query template, computed alike for all
three from the jbr output. Every query returns the same results in all three.

| Benchmark | DuckDB | joins in the source | single patterns |
| --- | ---: | ---: | ---: |
| WatDiv-10 | 2,571 ms (median 77.2, C3 708) | 326 ms (4.0, C3 240) | 898 ms (6.8, C3 730) |
| WatDiv-100 | 9,368 ms (134, C3 5,993) | 5,145 ms (11.0, C3 3,176) | 35,136 ms (26.3, C3 33,130) |
| BSBM-1k | 3,104 ms (207, Q8 972) | 58 ms (4.6, Q5 13) | 88 ms (7.8, Q5 16) |
| BSBM-10k | 4,901 ms (280, Q8 1,773) | 379 ms (12.9, Q1 120) | 390 ms (17.7, Q5 125) |

Federation suite, WatDiv-10, native in both modes:

| Layout | DuckDB cold / warm | joins in the source, cold / warm | single patterns, cold / warm |
| --- | ---: | ---: | ---: |
| single | 4.74 / 2.48 s | 3.56 / 0.23 s | 4.52 / 0.68 s |
| pred2 | 5.28 / 2.59 s | 4.45 / 0.46 s | 5.09 / 0.69 s |
| subj2 | 10.17 / 5.14 s | 5.83 / 1.47 s | 6.25 / 1.03 s |
| subj4 | 11.43 / 6.40 s | 7.76 / 1.98 s | 6.76 / 1.31 s |
| subj2+nt | 66.03 / 4.41 s | 56.36 / 1.40 s | 59.40 / 1.38 s |

Joining in the source wins on every CI benchmark, most on large stars (C3). Single patterns win warm
on subject partitions, mainly F5 (`subj4`: 595 against 49 ms) and S1 (102 against 51 ms), where a
pattern matches every partition and Comunica plans across them better than one join pushed into each.

## Merge joins in Comunica over the stored order (prototype, not merged)

Comunica's merge join only takes streams in its `termOrder` (`compareTerms`: term type, then value).
COTTAS files are sorted on their stored N-Triples strings, which is another order: the closing `>`
of an IRI puts `<wsdbm:User100>`, `<wsdbm:User10>`, `<wsdbm:User1>` in that order in WatDiv's `spog`.
A prototype, kept on a local branch (`prototype/stored-order-merge-join`, commit 377ee62), lets the
source declare a pattern's order in stored strings and seek within it. A merge join actor then compares
keys by those strings, with Comunica's `MergeJoinIterator` and cost model. Measured with
`joinPushDown: false`:

* Where it applies, intersecting two sorted runs (`?v0 nationality Country1 . ?v0 type Role2`), warm:
  5 ms on WatDiv-10 and 29–42 ms on WatDiv-100. Comunica's other joins take 7–11 and 590–630 ms, the
  join in the source 3 ms and 1.1–1.2 s. The planner only chooses it once
  `multi-smallest-filter-bindings` is removed.
* It never applies on the CI benchmarks: Comunica plans every WatDiv template and BSBM query with
  filter bindings, bind joins or its multi-way index nested-loop join first, and stars such as C3 cannot
  be merged, as `?s p ?o` comes from `posg` sorted by object first. Totals without and with the actor:
  WatDiv-10 898 / 964 ms, BSBM-1k 88 / 90 ms, BSBM-10k 390 / 454 ms; results equal DuckDB's.
* A first version lost a result on BSBM-10k Q3. `multi-smallest-filter-bindings` replaces a stream by
  an unsorted union of filtered streams but keeps its metadata, order included, so it must not be
  trusted. This would affect Comunica's own merge join too, for any source that accepts filter bindings
  and declares `termOrder`.

**Letting Comunica's planner choose it** (local branch `prototype/merge-planner-2`, commit 9742263, on
top of attempt 21). Comunica's costs never favoured a merge, because they misjudge what each join
costs here: a binding pushed by `multi-smallest-filter-bindings` costs 20–22 µs to look up, a row read
by a merge 1.6–3 µs, and each merge 5–8 ms to set up. The prototype therefore:

* charges `multi-smallest-filter-bindings` 6 more iterations per binding of its smallest entry;
* charges both merge actors 2,000 iterations for their setup;
* adds an n-ary merge over the stored order, for three or more entries of which at least two share
  their first variable in stored order, the rest joined by the mediator;
* counts a pattern with pushed values in the index that decodes less (this became attempt 21, kept).

Shapes the merge is meant for, `joinPushDown: false`, warm, two runs each, with today's actors and
with the planner, next to the join in the source (the default):

| Shape | results | today | planner | planner's plan | in the source |
| --- | ---: | ---: | ---: | --- | ---: |
| WatDiv-100, small × large run | 536 | 47–51 ms | 32–38 ms | bind joins | 19–23 ms |
| WatDiv-100, large × large run | 9,641 | 409–420 ms | 150–155 ms | merge | 121–140 ms |
| WatDiv-100, large × large run, second | 8,702 | 359–384 ms | 159–239 ms | merge | 144–152 ms |
| WatDiv-100, three runs | 238 | 62–83 ms | 77–108 ms | n-ary merge | 23–33 ms |
| WatDiv-100, two runs and a free pattern | 3,840 | 1,645–1,698 ms | 1,405–1,458 ms | n-ary merge, bind joins | 1,268–1,317 ms |
| BSBM-10k, small × large run | 36 | 5 ms | 4–5 ms | bind joins | 3 ms |
| BSBM-10k, large × large run | 10,000 | 215–217 ms | 32 ms | merge | 72–89 ms |
| BSBM-10k, three runs | 6 | 6 ms | 3 ms | index nested loop | 3 ms |

CI benchmarks with jbr, same session, with single patterns (`joinPushDown: false`), totals (medians).
jbr's endpoint builds the engine from the JSON config when it starts, so each variant is a config:
today's actors, today's with only the cost of `multi-smallest-filter-bindings` corrected, the merge
actors only, and all of the planner. A first comparison swapped the compiled engine instead, which the
endpoint never loads, so both of its sides ran the planner; it is discarded. Every result equals
DuckDB's.

| Benchmark | today | filter-bindings cost only | merges only | planner |
| --- | ---: | ---: | ---: | ---: |
| WatDiv-10 | 950 ms (7.7) | 467 ms (6.5) | 928 ms (8.2) | 471 ms (6.5) |
| WatDiv-100 | 35,981 ms (27.3) | | | 36,949 ms (26.5) |
| BSBM-1k | 94 ms (8.3) | 82 ms (7.5) | 93 ms (8.0) | 92 ms (8.8) |
| BSBM-10k | 445 ms (19.4) | 431 ms (16.4) | 462 ms (18.7) | 459 ms (17.0) |

* **The merge actors do nothing on the CI benchmarks:** with merges only, every total stays within
  noise of today's. They win on the shapes above, which these queries do not contain.
* **The cost correction halves WatDiv-10:** C3 761 → 296 ms, as Comunica then joins part of the star
  with its index nested-loop join instead of pushing bindings. WatDiv-100's C3 (34–35 s) does not
  gain, and on WatDiv-100 only S2 (237 → 182 ms), C2 (260 → 332 ms) and F3 (24 → 30 ms) move by more
  than 20%.
* **Federation, single patterns** (sequential runs): warm 6.1 → 4.9 s with the planner, mostly C3 on
  `single` (648 → 211 ms) and `pred2` (581 → 229 ms); cold 79.9 s in both.
* **With the default `joinPushDown: true`** the planner changes nothing beyond noise: WatDiv-10 257 →
  265 ms, BSBM-1k 54 → 58, BSBM-10k 346 → 341, WatDiv-100 3,509 → 3,908 (C3 2.8 → 3.1 s, which uses no
  Comunica join; no other template over 20%); federation warm 5.7 → 5.8 s, cold 83.8 → 82.3 s.

Not merged: the merge actors add a package for no gain on the benchmarks, and the cost correction only
matters with `joinPushDown: false`. Both belong in Comunica rather than in this source, if anywhere.

## Attempts

Warm times are medians of five runs in one process (`WARM=1`), on WatDiv-10 unless said otherwise.
CI numbers follow once a pull request run exists.

| # | Hypothesis | Change | Local effect | Kept |
| --- | --- | --- | --- | --- |
| 1 | Filter joins evaluated unconstrained explain `pred2` F4 (3.75 s) | Rows grouped as DuckDB groups its `VALUES`; each group evaluated once with its variables constrained to every spelling the rows give them; solutions mapped back to rows through a hash index; filter joins over several groups keep, per solution, the most copies any group found (equal to `EXISTS` semantics) | Bound joins: one evaluation per group instead of one per distinct row. Federation rerun pending | yes |
| 2 | N3 parsing dominates new terms (Gate A miss: 0.62 ms for a bound-subject page) | Hand-written parse of simple terms (absolute IRIs, unescaped literals, plain blank nodes), N3 for the rest; equal to N3 on 44 edge cases and 5,000 random values, errors included | pending micro re-run | yes |
| 3 | Cold queries are dominated by making a string of every decoded value (profile of cold L1: page decoding ~130 ms, GC 121 ms) | Values stay UTF-8 byte ranges; a string is made on first use and cached in the chunk; sortedness and duplicate checks compare bytes; strings made later count towards the cache budget | pending federation rerun | yes |
| 4 | Warm C3 is dominated by index lookups: `searchValue` 22%, `tryRanges` 10% of the profile, about 2 µs per lookup | Run index on the leading column of a sorted row group (value → run of rows, built once per chunk); binary search over row groups when their statistics are ordered; second-chance eviction instead of re-inserting on every cache hit | C3 warm 477 → 291 ms | yes |
| 5 | Comparing long IRIs unit by unit costs 143 ns | Native string comparison whenever either string has no code point from U+D800 (exact, since the two orders only differ between such units): 33–40 ns per comparison; plus a memo of leading-column runs per index, as a star looks the same subject up once per pattern | C3 warm 291 → 283 ms (174 ms in the next run) | yes |
| 6 | Comunica's own joins over single patterns (merge join, index nested loop) could beat the in-source join (suggested by the user) | `joinPushDown` parameter; synchronous pattern lookups (`queryBindingsSynchronous`) for Comunica's index nested-loop join | Push-down off: total 740 ms against 262 ms on, C3 517 against 174 ms; with Comunica's index nested loop forced, C3 2,505 ms. Comunica's merge join needs `termOrder` in its own term order, which COTTAS byte order is not | push-down stays the default; the parameter and synchronous lookups are kept for federation |
| 7 | A cold query spends as much on copying and allocating as on decoding (profile of cold L1: page concatenation, `Array.from` of 122,880 slots, `for...of` over typed arrays) | Decompress straight into a buffer of the known size; string slots as an empty `new Array(n)`; indexed loops in value decoding, the term cache, pushed rows and hash joins | Federation cold, native: single 6.40 → 5.06 s, pred2 7.34 → 5.65 s (DuckDB 4.64 and 5.22 s in the second run). Still 8–9% slower cold than DuckDB on those two layouts | yes |
| 8 | Checking whole row groups for sortedness is now the largest cold cost (cold S2 profile: `isSortedLevel` 162 ms of 461 ms; the third component of each file costs 47–114 ms over all row groups) | The leading component is still checked per row group; every later component only within the run of rows a search narrows into, each sorted run remembered by one bit at its first row | Cold, single file, three runs each: S2 461 → 224–258 ms, L2 368 → 255–294, S4 348 → 226–266, L5 280 → 209–228 (DuckDB 202, 169, 216, 162). Federation, cold, native against DuckDB: single 4.70 / 4.89 s, pred2 5.55 / 5.15 s, subj2 7.84 / 10.22 s, subj4 9.33 / 11.65 s, subj2+nt 68.2 / 63.9 s; warm unchanged; all digests equal. The subj2+nt gap is Comunica's N-Triples store, 1.67 against 1.40 s of profile between two runs, not this code | yes |
| 9 | What remains of cold decoding is allocation and bit unpacking (cold S2 on pred2, 281 ms: GC 63 ms, `indexRuns` 28, `unpackBits` 18) | Data pages decode in place into the chunk's row ids, with no array per page and no copy; dictionary indices of up to 24 bits are read from the three or four bytes holding them (2.9 against 9.5 ns per value); the leading column's runs are indexed only after 1,024 binary searches on its bytes | Cold, three runs each: pred2 S2 254 → 197–226 ms, F1 243 → 199–256, C3 893 → 648–768; single S2 250 → 200–232, L5 215 → 179–216. Warm C3, six interleaved runs of each: median 203 against 204 ms | yes |
| 10 | Building a cache key per chunk lookup is expensive (cold F4 on pred2: `peekChunk` 28 ms self, the key holds the file's path and is hashed anew each time) | Cache keys made once per row group and column | Interleaved, six rounds each: warm C3 median 180 → 159 ms; cold F4 on pred2 393 → 384 ms | yes |
| 11 | `Array.from({ length })` in the term cache costs more than the lookups it prepares for (the same pattern cost 4 ms per chunk in attempt 7) | Term arrays filled by pushing | Interleaved, eight rounds each: warm C3 median 171 → 157 ms | yes |
| 12 | BSBM-10k Q1 averages 503 ms in jbr against 157 ms for DuckDB, yet takes 5 ms warm: cold lookups of a second component load whole column chunks of every row group the leading run spans (cold Q1: 727 ms, 385 ms of it decompressing 28 chunks) | Before loading a chunk for a later component, the row group's statistics for that component must allow one of its keys, as DuckDB prunes on every column; a loaded chunk is searched without the check | Cold Q1: 727 → 329 ms (DuckDB 302 ms), 123 ms decompressing. Local jbr BSBM-10k, native: Q1 504 → 104 ms, Q5 123 → 114, Q7 75 → 51 (DuckDB 157, 359, 1,211). Warm C3 on WatDiv-10, eight interleaved rounds: median 158 → 148 ms | yes |
| 13 | BSBM-10k thrashes the 512 MB cache (a replay of its 375 logged queries in one process: 16.2 s, against 6.1 s with 4 GB), possibly because strings are counted at two bytes per character where V8 stores ASCII in one | ASCII strings counted at one byte per character | Replay at 512 MB: 16.4 s, unchanged. Counting chunk loads instead: the log touches 644 MB of distinct decoded chunks, so it cannot fit in 512 MB; at 640 MB and more it takes 6.0–7.3 s with a peak RSS of 0.9 GB. No load is avoidable: one page per chunk means a lookup decodes the whole chunk | no; the default cache size is the plan's open question 10.4 |
| 14 | Every join the engine opens is first counted, so joins within the 50,000 counting budget are evaluated twice (warm C3 on WatDiv-10: a budget of 1,000 instead takes 14% off) | `openCountedJoin`: the join is evaluated ahead, its solutions kept, until it ends (exact count) or exceeds the budget (estimate from its progress, as before); the cursor returns the kept solutions and continues the same evaluation. The DuckDB backend keeps `countJoin` and `openJoin` | Warm C3 on WatDiv-10, six interleaved rounds: median 152 → 141 ms | yes |
| 15 | WatDiv-100 C3 takes 27.8 s in jbr against 6.0 s for DuckDB, because the star's first step comes from `posg` grouped by age, so every batch of lookups sweeps all `spog` row groups holding users; at 512 MB they do not fit, and the query decodes 43 GB of chunks for 658 MB of data (4 GB cache: 1.2–1.4 s) | The first step's solutions are sorted, up to 262,144 at a time, by the value the second step looks up first, so the lookups of the star sweep the index once | C3 on WatDiv-100 in one process, three runs at 512 MB: 40.8 / 19.0 / 18.7 s → 3.5 / 2.5 / 2.7 s, chunk loads 10,685 → 562. Warm C3 on WatDiv-10, six interleaved rounds: median 150 → 139 ms. jbr with attempt 14, totals: WatDiv-100 30,187 → 4,719 ms (DuckDB 9,368; C3 27.8 → 3.0 s), BSBM-10k 346 → 329, WatDiv-10 293 → 290, BSBM-1k 55 → 56 ms; peak RSS at most 1.11 GB | yes |
| 16 | WatDiv-100 S2, L2, L5 and S4 stay 1.6–5.4× slower than DuckDB in jbr: they run cold every round, and their index lookups reach nearly every `spog` row group (S2 looks up 550 users and decodes 235 chunks; DuckDB hash-joins the `posg` runs of the same predicates, about 10 chunks) | A later step is read into a hash table by its constants when that is estimated cheaper: lookups cost 1.5 µs per solution of the first step plus decoding the uncached chunks of the row groups that many solutions would reach if spread evenly, a hash table 0.8 µs per row of its run plus its uncached chunks | Cold, alone: S2 1,508 → 336 ms, L2 1,236 → 161, L5 621 → 160, S4 324 → 255. But jbr totals: WatDiv-100 4,719 → 4,880 ms (median 12.8 → 63.7), WatDiv-10 290 → 304, BSBM-10k 329 → 523; peak RSS 1.90 GB, over the 1.5 GB limit. The even-spread estimate hashes runs of up to a million rows for queries whose lookups would have stayed in a few row groups | no |
| 17 | Those four templates start cold because C3, run between them in every jbr round, passes over 658 MB and flushes the 512 MB cache. Rerun with a 1 GB cache (measurement only): WatDiv-100 total 1,672 ms, no template slower than 1.25 × DuckDB + 20 ms, peak RSS 1.79 GB; BSBM-10k 135 ms | Scan resistance, as databases give a large sequential scan a ring of buffers: chunks loaded by a join whose sorted first step has 16,384 solutions or more are evicted before any other, and become ordinary when a lookup outside such a join uses them | WatDiv-100 total 4,719 → 7,582 ms: C3 3.0 → 5.9 s, as its own pipeline now evicts the chunks it still needs, while S2 743 → 663, L2 396 → 365 ms barely move: the other templates do not fit in 512 MB together either | no; the default cache size is the plan's open question 10.4 |
| 18 | Row ids take 4 bytes per row although most chunks have fewer than 65,536 distinct values; narrower arrays could let the WatDiv-100 working set fit in 512 MB | Estimated before implementing, by decoding every chunk: ids are 394 of 2,442 MB on WatDiv-100 and 128 of 1,672 MB on BSBM-10k; narrowing them saves 7% and 3%. Value bytes dominate (1,770 and 1,449 MB), mostly the unsorted subject columns of `posg` and `ospg`, which hold one value per row | Not implemented: too little memory saved for polymorphic id arrays on every lookup | no |
| 19 | Building bindings through `slots.map` with a closure per solution costs measurable time on large results | Indexed loops in `toBindings` | Warm C3 on WatDiv-10, eight interleaved rounds: median 157 → 159 ms | no |
| 20 | The prototype merge join beat everything on a two-pattern join (`?v0 nationality Country1 . ?v0 type Role2`, WatDiv-100: 29–42 ms against 1.1–1.2 s in the source), because the source looked `?v0 type Role2` up subject by subject in `spog`, over every row group, where all indexes are bound as far and `posg` holds the subjects of `Role2` in one run | A tied step gets a second variant in the index its constants lead, if they fix all but its last bound component; per batch, the executor takes the variant with fewer uncached bytes to decode, estimated from the row groups of up to 64 of the batch's values and from the column sizes in the footer, and keeps the planner's index when both are cached. Two simpler rules were rejected first: always the constants' index (BSBM-10k 379 → 594 ms: `?offer dc:publisher ?vendor` then searched the run of all publishers), and only when constants fix all but one component (BSBM-10k +11% in three interleaved rounds: the products' `spog` chunks were cached by the star's other steps, the `posg` run was not) | The two-pattern join, warm: 1,132–1,189 → 18–31 ms in the source. jbr, same session: WatDiv-100 5,145 → 3,864 ms (S2 793 → 157, L2 412 → 8, S4 165 → 10), WatDiv-10 326 → 287, BSBM-1k 58 → 62, BSBM-10k 379 → 388; interleaved rounds on BSBM-10k (three each: medians 374 → 346) and BSBM-1k (six each: 56.8 → 56.1) show no regression. Federation, native, same session: cold 78.0 → 78.4 s over the 5 layouts, warm 5.5 → 5.9 s (`subj4` 1.98 → 2.14 s); digests equal | yes |
| 21 | Planning counts a pattern with pushed values in its planned index, so it decodes the scattered row groups that attempt 20 avoids for the lookups; once decoded, they count as cached and the executor keeps that index. With `joinPushDown: false`, `?v0 nationality Country1 . ?v0 type Role2` on WatDiv-100 takes 542–655 ms warm | A pattern is counted in its planned index when every chunk the count needs is cached, and otherwise in whichever of that index and the one led by its constants decodes fewer uncached bytes, by attempt 20's estimate. A first version always estimated; run right after the code before it, the warm federation suite with single patterns went 4.6 → 5.3 s, almost all in C2 and C3, which push 444–1,104 blocks each (not checked interleaved) | The two-pattern join with single patterns, three interleaved rounds: cold 1,539–1,802 → 256–367 ms, warm 542–655 → 58–73 ms. jbr with single patterns, same session, before → first version / this one: WatDiv-100 34,554 → 32,012 / 33,844 ms (S2 511 → 252 / 261, S4 172 → 19 / 22; C3, 32–33 s, unchanged), WatDiv-10 926 → 911 / 915, BSBM-1k 94 → 95 / 83, BSBM-10k 419 → 409 / 416. In the source (default), no template moved by more than 20% and the totals stayed within the spread of earlier runs of the same code. Federation with single patterns, warm, before and this version interleaved per query (ABBA): 5.38 → 5.45 s on the 82 queries with pushed bindings, median ratio 1.000, against +4.1% on the 18 whose code path is identical; every digest equals DuckDB's, in both modes | yes |

## Remaining costs

Profiles of the five slowest native queries of the CI benchmarks, with the final code:

* **WatDiv-100 C3, 3.0 s** (DuckDB 6.0 s): decoding the 658 MB of chunks it passes over, which a
  512 MB cache cannot keep between runs, and Comunica making 425,591 bindings. With a 1 GB cache it
  takes 1.5 s.
* **WatDiv-100 L5, 252 ms, and S2, 157 ms:** cold decoding of the `spog` chunks their lookups reach,
  because C3 evicts them every round; their remaining steps bind only a subject and a predicate, so
  no index holds them in one run. Attempts 16 and 17 show that neither hashing by an even-spread
  estimate nor scan resistance avoids it without losing more elsewhere.
* **WatDiv-10 C3, 210 ms in jbr** (155 ms in one process): warm. Of a profile of 20 runs, the
  native backend's own files take about 22% of the time (document and bindings 7.1%, join executor
  6.0%, term cache 3.7%, index 2.9%, decoding 2%); Comunica's bindings factory, iterators, projection
  and deskolemization take 25%, garbage collection 12%.
* **BSBM-10k Q1 and Q5, about 100 ms:** the query mix touches 644 MB of decoded chunks, more than
  the 512 MB cache, so chunks are decoded again (attempt 13); with 1 GB the whole mix takes 135 ms.
