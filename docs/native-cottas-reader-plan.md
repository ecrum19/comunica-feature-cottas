# Plan: replace DuckDB with a TypeScript-native COTTAS reader

**Status:** proposal, not yet implemented.
**Audience:** the implementing agent. Follow the phases in order. Human reviewers should read the sections
marked *Why*, which explain each decision.
**Scope:** `packages/actor-query-source-identify-cottas` only. The Comunica source (`QuerySourceCottas`), its
iterators, the `bind-sources` join actor and the engine configuration stay as they are.

---

## 1. Summary

COTTAS files are Parquet files with three or four `VARCHAR` columns (`s`, `p`, `o`, optional `g`) holding
N-Triples terms. Today every read goes through DuckDB (`@duckdb/node-api`). We translate each triple pattern
or basic graph pattern into SQL, run it on an in-process DuckDB instance, copy the result rows into JavaScript
strings, and parse those strings into RDF terms.

This plan replaces DuckDB with a reader we write ourselves in TypeScript. It reads the Parquet pages directly
and answers patterns and joins by binary search over the sorted files, never generating SQL.

**What we expect to gain** (measured costs are in §2):

* No per-process startup cost: today loading DuckDB takes 84 ms and creating its instance 88 ms. The
  benchmark harness times each query in a fresh process, so 88 ms of that lands on every query.
* No 154 ms document open: opening reads three Parquet footers instead of creating an instance and planning
  `DESCRIBE` queries.
* Pattern lookups and exact counts in microseconds instead of 1.8 to 6.5 ms. COTTAS files are sorted, so a
  bound prefix is a binary search rather than a filtered scan, and the decoded data can be cached across
  queries. DuckDB decompresses the column pages again for every query.
* No copying of every result row from native memory into JavaScript strings, and every distinct term parsed
  into an RDF term only once.

**What we risk:** large joins. On a single file, DuckDB runs pushed-down joins vectorized and on several
threads, and that work is about 45% of the warm query time. Our TypeScript joins run on the main thread. If
they are much slower than DuckDB's, queries such as WatDiv C3 (48,802 results) will regress.

**Safeguard:** both backends live side by side until the measurements in §8 show the native reader is at
least as fast and returns exactly the same results. DuckDB stays a *development* dependency throughout, to
generate test fixtures and to serve as the reference implementation in differential tests.

---

## 2. Evidence: where the time goes today

Measured on 2026-12-01 on the maintainer's Mac with Node 24.16, against
`performance/benchmark-watdiv-cottas/generated/dataset.cottas` (WatDiv scale 10, 1,079,876 triples, primary
`spo` file only). The scripts are described in Phase 0; re-run them before you start and note any
differences.

### 2.1 Fixed costs and single operations

| Operation | Time |
| --- | ---: |
| `require('@duckdb/node-api')` | 84 ms per process |
| `DuckDBInstance.create` | 88 ms per instance |
| `openCottasDocument` (instance, schema checks, sibling indexes) | 154 ms |
| raw DuckDB round trip, `SELECT 1` | 0.068 ms |
| raw DuckDB `count(*) … WHERE s = $v` (no Comunica code) | 0.61 ms |
| `countPattern(<User i>, ?p, ?o)`, cache miss | 1.80 ms |
| `searchBindings(<User i>, ?p, ?o)`, limit 100 | 2.25 ms |
| `searchBindings(?s, wsdbm:likes, ?o)`, limit 100 | 6.06 ms |
| `searchBindings(?s, ?p, <Product i>)`, limit 100 | 6.50 ms |
| `openJoin`, 2-pattern path from one user, read all | 6.29 ms |
| `openBoundJoin`, 256 rows × `(?f likes ?p)`, read all | 12.4 ms |
| full scan `?s ?p ?o` into RDF bindings (1.08 M rows) | 2,866 ms |
| raw DuckDB: copy all 1.08 M rows into JS strings | 1,830 ms |
| Node `zlib.zstdDecompressSync` (built in, native) | 1,450 MB/s |

### 2.2 Warm query profile

Twenty warm queries (S1, F3, C3 and L2, five times each) in one process, sampled with the V8 CPU profiler.
Self time is grouped by component:

| Component | Single file | Two files, split by subject |
| --- | ---: | ---: |
| main thread idle, waiting on DuckDB threads (the SQL work itself) | 45% | 21% |
| DuckDB binding: converting results to JS | 15% | 6% |
| our COTTAS source and iterators | 8% | 9% |
| term (de)serialization (n3, `CottasTerms`) | 2% | 15% |
| asynciterator | 2% | 15% |
| Comunica parsing, optimization, joins | 4% | 7% |
| GC, built-ins, other | 23% | 27% |

### 2.3 Why the numbers matter (for reviewers)

*Why:* the original motivation was "no latency between packages and no SPARQL-to-SQL mapping". The
measurements only partly support it:

* **Crossing into DuckDB is cheap (0.07 ms).** Latency per call is not where the time goes.
* **Building SQL costs about 1 ms per call.** That is the gap between `countPattern` (1.8 ms) and the raw
  query (0.6 ms). It adds up over thousands of bind-join calls, but it is not the main cost.
* **The large, removable costs are elsewhere:** process startup (172 ms), document open (154 ms), copying rows
  into JS (about 1.7 µs per row), and decompressing again on every query.
* **The cost we take on is the SQL execution itself.** On a single file that is 45% of warm time, and it would
  move into TypeScript.

The plan is built around these facts. It exploits what DuckDB cannot know: COTTAS files are sorted, and
their columns are dictionary-encoded. It keeps a decoded cache. And it gates the switch on measurements.

### 2.4 Physical layout of a COTTAS file

Read from the Parquet metadata of the WatDiv-10 file, written by pycottas 1.1.0 using DuckDB 1.4.3:

* 9 row groups of up to 122,880 rows.
* ZSTD compression at level 22, Parquet format version v2.
* `s`, `p` and `o` are `BYTE_ARRAY` with the `UTF8` converted type.
* Encodings `RLE_DICTIONARY` and `DELTA_LENGTH_BYTE_ARRAY`. Partition files written by DuckDB's `COPY` use
  `PLAIN_DICTIONARY` and `PLAIN`.
* Every column chunk carries min/max statistics.
* Key/value metadata: `index = spo`.
* Rows are sorted by the index order: row-group `s` ranges are disjoint and increasing.
* Compressed size per column: `o` 4.2 MB, `s` 0.14 MB, `p` 0.10 MB. Uncompressed, the three columns total
  26 MB.

Sibling files `dataset.posg.cottas` and `dataset.ospg.cottas` hold the same rows sorted by `p,o,s` and
`o,s,p`. WatDiv-100 has 10,930,937 triples, ten times as many.

---

## 3. Design decisions

Each decision gives what to do and, for reviewers, why.

### D1. Keep the `CottasDocument` interface as the only seam

Implement a second class, `NativeCottasDocument`, behind the existing interface in `lib/CottasDocument.ts`:
`countPattern`, `searchBindings`, `countJoin`, `openJoin`, `openBoundJoin`, `openFilterJoin`, `close` and
`hasGraphColumn`. `openCottasDocument(path, dataFactory, options?)` picks the backend.

*Why:* everything above this interface stays untouched and keeps its tests: `QuerySourceCottas`, the three
iterators, skolemization, the `bind-sources` actor, the engine config and the federation harness (which
counts calls per method). The new code can then be judged on exactly one question: does it answer these
seven calls identically, and faster?

### D2. Write our own Parquet decoder for the subset COTTAS uses

Do not add a Parquet library to the runtime dependencies. Implement in `lib/parquet/`:

* the Thrift compact protocol, for `FileMetaData` and `PageHeader` only;
* data page v1 and v2, and dictionary pages;
* the encodings `PLAIN`, `PLAIN_DICTIONARY`, `RLE_DICTIONARY`, `RLE` / bit-packed hybrid (definition levels
  and dictionary indices), `DELTA_BINARY_PACKED`, `DELTA_LENGTH_BYTE_ARRAY` and `DELTA_BYTE_ARRAY`;
* the codecs `UNCOMPRESSED`, `ZSTD`, `GZIP` and `BROTLI` (all through `node:zlib`), plus `SNAPPY` (a small
  TypeScript decompressor).

Any other feature fails loudly when the file is opened: nested or repeated columns, other physical types,
encryption, or `LZO` / `LZ4`. The error reads `Unable to open COTTAS file '<path>': unsupported Parquet
feature <name>`.

*Why:* a general library such as hyparquet decodes values into JS strings row by row and does not expose
dictionary indices. We need the indices to compare values cheaply, to decode each distinct term once, and to
cache compact `Int32Array`s. The WASM/Arrow readers (`parquet-wasm`) bring back a native boundary and Arrow
conversion costs. The subset is small and well specified, about 1,000 lines with tests, and DuckDB as a
development dependency gives us an exact reference to test against.

### D3. Decompress with `node:zlib`, and require Node ≥ 22.15

`zlib.zstdDecompressSync` is native and measured at 1,450 MB/s, which is about 18 ms for all 26 MB of
WatDiv-10. Add `"engines": { "node": ">=22.15" }` to the source package and the engine. CI already tests the
22.x, 24.x and 26.x lines, and current 22.x releases include zstd.

*Why:* decompression is the only step that would be slow in pure JS. Node already ships a fast native
implementation, so we need no native addon of our own.

### D4. Use the sort order: binary search, not scans

For each index order (`spog`, `posg`, `ospg`), a pattern whose bound components form a prefix of that order
matches one contiguous run of rows. Find it by binary search over the row-group statistics of the leading
column first, then over the decoded rows of the candidate row groups. As today, choose the index with the
longest bound prefix; that logic is `indexFor` in `CottasDocument.ts`.

* **Exact count** of a prefix pattern is the length of the run: a few comparisons, no scan.
* **`offset` and `limit`** slice the run directly; there is no `OFFSET` scan.
* **Constants outside the prefix,** and repeated variables (`?x ?p ?x`), are filtered while walking the run.

Never trust sortedness blindly. When opening a file, require that the leading column's row-group ranges do
not overlap. When a row group is decoded for the first time, check that its rows are non-decreasing in the
index order; this is O(n) once per row group. If either check fails, mark that index *unsorted*: it is then
only used for scans and never for binary search, so a mis-sorted file costs speed but never correctness.

Learn a file's order from its key/value metadata `index` (for example `spo`), falling back to the filename
suffix the current code uses (`.posg.cottas`, `.ospg.cottas`). Do not assume the primary file is `spo`.

**Compare in UTF-8 byte order, not JS string order.** Parquet statistics and DuckDB's `ORDER BY` both use
unsigned byte order, which equals code-point order. JavaScript `<` compares UTF-16 code units, and the two
disagree for characters above U+FFFF against U+E000–U+FFFF. Write one comparator, `compareCodePoints(a, b)`,
that walks UTF-16 code units and remaps surrogates (0xD800–0xDFFF → +0x2000; 0xE000–0xFFFF → −0x800) before
comparing. Use it everywhere, and test it with astral characters.

*Why:* this is the biggest win available. DuckDB prunes row groups by statistics, but then scans and filters
whole row groups (up to 122,880 rows) on every call. Binary search turns `countPattern` and the bind-join
lookups, which are our most frequent calls by far, into microsecond operations.

### D5. Cache decoded column chunks across queries and documents

A decoded column chunk is `{ values: string[]; ids: Int32Array }`:

* `values` holds the distinct strings of the chunk: the dictionary, with any non-dictionary fallback pages
  appended.
* `ids` maps each row to an index in `values`, or `-1` for null (the default graph in `g`).

Keep decoded chunks in one process-wide LRU cache bounded by an estimated byte size, keyed by
`(file path, file size, mtime, row group, column)`. Count string bytes as `2 × length + 16` and `ids` as
`4 × rows`. Make the budget an actor parameter, `cacheSize` in megabytes, defaulting to `512`. The cache
replaces the role of today's shared DuckDB instance.

*Why:* bind joins call the same few row groups thousands of times, and DuckDB decompresses them every time.
With the cache, the first lookup costs about 1–2 ms (one chunk decompressed) and later lookups only cost the
binary search. A rough estimate is about 45 bytes per row per file once decoded. WatDiv-10 with three index
files then fits in about 150 MB, while WatDiv-100 does not fit entirely (about 1.5 GB), so the LRU must evict
correctly under pressure. Test that explicitly.

### D6. Parse each distinct term once

Keep `CottasTermCodec` from `lib/CottasTerms.ts`:

* `serialize` and `encodings` for constants;
* `parseTerms` for stored strings, parsing the distinct values of a batch in one n3 pass.

Add a per-document LRU `Map<string, RDF.Term>` (bounded, say 100,000 entries) in front of `parseTerms`.
Delete `condition()` and the SQL helpers once DuckDB is gone.

*Why:* dictionary encoding means a chunk has far fewer distinct strings than rows; the `s` column of a
sorted file has very few. In federated queries, term handling is already 15% of the time, and it should
drop sharply once a repeated term is never parsed twice.

### D7. Joins in TypeScript: pipelined index nested loops over the sorted indexes

Use this for `openJoin`, and for the joins inside `openBoundJoin` and `openFilterJoin`.

1. **Plan.** Order the patterns greedily:
   * start with the pattern with the smallest exact range count;
   * then repeatedly take a pattern that shares a variable with those already chosen, preferring the one
     whose index has the longest bound prefix once those variables are bound, breaking ties by smallest
     count;
   * patterns with no shared variable go last (a cross product, which SPARQL allows).
2. **Execute.** Run as a pipeline over intermediate bindings, held as arrays of stored N-Triples strings, one
   slot per variable. Never convert to RDF terms before the output. For each batch of up to 1,024 left
   bindings:
   * substitute the batch into the next pattern;
   * sort the batch by the lookup key, so lookups walk the sorted file forward and hit the same cached
     chunks;
   * run the range lookups.
3. **Fall back to a hash join** when the next pattern has no bound component in any available index (for
   example, only the `spo` file exists and the shared variable is the object). Scan that pattern's range
   once into a hash map keyed on the shared variables, but only if its count is at most 1,000,000 rows;
   otherwise fall back to a nested scan. Log the fallback at debug level.
4. **Stream.** `cursor.read(count)` advances the pipeline until it has `count` solutions or the input runs
   out. Yield to the event loop (`await new Promise(setImmediate)`) at least every 10 ms of work, so one long
   join cannot stall other cursors or an HTTP endpoint.
5. **Graphs, as today.** A variable graph excludes the default graph unless `unionDefaultGraph` is set. A
   default-graph pattern matches `g` null, or any row under `unionDefaultGraph`. A graph term or graph
   variable on a file without `g` is impossible. Mirror `addPatternConditions` exactly.
6. **Spellings, as today.** A constant matches every spelling in `CottasTermCodec.encodings`; each spelling
   becomes its own range, and the runs are concatenated. A language-tagged literal looks up the range of
   strings starting with its exact lexical part (`"hi"@`) and keeps rows whose lowercase form equals the
   lowercase constant, which reproduces `starts_with(...) AND lower(...) = ...`.

`openBoundJoin(rows)`:

* Substitute each row into the patterns, deduplicate identical substituted pattern sets, and run each
  distinct set once.
* Emit `{ row, bindings }` for every row that maps to it, preserving the current tagging contract.

`openFilterJoin(rows)` keeps today's semantics: return each BGP solution that is compatible with at least one
row, once per BGP solution. That is SQL `EXISTS`, not a join.

* If the rows bind a variable that is a bound prefix in some index, evaluate the BGP per distinct substituted
  row and deduplicate solutions by their position in the scan.
* Otherwise, evaluate the BGP once and filter through a hash set of the rows' bound values.

The existing `openFilterJoin` tests pin this behaviour down; keep them green.

`countJoin`:

* Return the exact count, with `hasExactCount: true`, when evaluating the join stays within a budget of
  50,000 intermediate bindings.
* Otherwise return an estimate, with `hasExactCount: false`: the smallest pattern count multiplied by, for
  each later pattern, `count(pattern) / distinct(join column)`. Approximate `distinct(join column)` by the
  dictionary sizes of the cached chunks.

*Why:* with sorted indexes, a lookup is a binary search, so index nested loops (the strategy of HDT and
RDF-3X) is the natural plan and needs no general optimizer. Batching and sorting lookups gives sequential
access that keeps the cache warm. Comunica only uses `countJoin` for planning; an exact count of a large
join means running the join, which DuckDB did for us. An estimate, marked as such, is the honest
replacement.

### D8. One thread first, workers only if measurements demand it

The reader runs on the main thread and yields cooperatively. Do not add `worker_threads` in this plan.

*Why:* workers would mean copying decoded chunks or using `SharedArrayBuffer`, which doubles the complexity.
Phase 5 shows whether large joins need it. If they do, that becomes a follow-up plan (see §9).

### D9. Both backends side by side until the gates pass

* Add `backend: 'native' | 'duckdb'` to `openCottasDocument` options, and an actor parameter `backend`.
* The default stays `duckdb` until Gate B (§8) passes, then switches to `native`.
* In the final phase, DuckDB leaves the runtime `dependencies` but stays in `devDependencies` for fixtures
  and the reference tests.

*Why:* this gives a one-line rollback, and DuckDB as an oracle on every test run. The user can still choose
DuckDB if the native reader misbehaves on a file we did not anticipate.

---

## 4. File layout

New files under `packages/actor-query-source-identify-cottas/lib/`:

| File | Responsibility |
| --- | --- |
| `parquet/ThriftCompact.ts` | Thrift compact-protocol reader: varints, zigzag, field headers, lists, structs, skipping unknown fields. |
| `parquet/ParquetMetadata.ts` | Parse the footer (`PAR1` magic, 4-byte footer length) into typed `IParquetFileMeta`. Validate the schema (only `s`, `p`, `o`, optional `g`; `BYTE_ARRAY` with `UTF8`/`STRING`; required or optional, never repeated). |
| `parquet/PageDecoder.ts` | Parse page headers; decompress; decode definition levels, dictionary pages and data pages into `{ values, ids }`. |
| `parquet/Encodings.ts` | `PLAIN` byte arrays, RLE/bit-packed hybrid, `DELTA_BINARY_PACKED`, `DELTA_LENGTH_BYTE_ARRAY`, `DELTA_BYTE_ARRAY`. |
| `parquet/Codecs.ts` | `node:zlib` wrappers (zstd, gzip, brotli) and a Snappy decompressor. |
| `parquet/ParquetFile.ts` | Open a file (`fs.promises.open`, positional reads), expose metadata, and `readColumnChunk(rowGroup, column)` through the cache. |
| `native/ChunkCache.ts` | The process-wide, byte-bounded LRU from D5. |
| `native/CodePointOrder.ts` | `compareCodePoints` and prefix helpers (D4). |
| `native/SortedIndex.ts` | One index order over one file: verify sortedness, locate the run for a bound prefix, iterate a run with filters, report exact counts. |
| `native/PatternMatcher.ts` | Turn an `ICottasJoinPattern` with options into index choice, ranges (one per spelling), filters and graph rules. |
| `native/JoinPlanner.ts` | The greedy planner from D7. |
| `native/JoinExecutor.ts` | The pipelined index nested loop and hash join with cursors and yielding; also the bound and filter variants. |
| `native/NativeCottasDocument.ts` | Implements `CottasDocument` on top of the above; owns file handles and the term cache. |

Changes to existing files:

| File | Change |
| --- | --- |
| `CottasDocument.ts` | Keep the interface and types. Move the DuckDB class into `DuckDBCottasDocument.ts`. `openCottasDocument` takes `{ backend }` and dispatches. |
| `CottasTerms.ts` | Keep the codec. Move `condition()` into the DuckDB file. |
| `ActorQuerySourceIdentifyCottas.ts` | New parameters `backend` (default `duckdb`, later `native`) and `cacheSize` (default `512`). |
| `index.ts` | Export the new public classes. |
| `.componentsjs-generator-config.json` | Add new internal interfaces to `ignoreComponents` if the generator rejects them, as was done for `ICottasBoundJoinIteratorOptions`. |

---

## 5. Phases

Work on branch `feature/native-cottas-reader`, based on the branch that carries the Comunica 5.5 upgrade
(`fix/comunica-5.5`). It must contain the `CottasTerms` fix for astral characters.

After every phase, run:

```bash
yarn build
yarn jest
yarn lint
yarn depcheck
```

Commit with all four green and coverage at 100%.

### Phase 0: baseline and harness

1. Add `performance/native/micro.js`. It reproduces the table in §2.1 for a given backend:
   `node performance/native/micro.js <repo> <file.cottas> [duckdb|native]`. Print one JSON line per
   operation.
2. Add a `WARM=1` mode to `performance/federation/run-query.js`. It runs each query once to warm up, then
   reports the median of 5 runs in the same process. Cold numbers (the current mode) include process and
   backend startup; warm numbers show steady state. Report both from now on.
3. Run both scripts on the current DuckDB backend and save the output as `performance/native/baseline.md`.

**Done when** the baseline file exists and matches §2 to within ±30%.

### Phase 1: Parquet reader

1. Implement `ThriftCompact`, `ParquetMetadata`, `Encodings`, `Codecs`, `PageDecoder` and `ParquetFile`.
2. Write fixture generators in the tests that use DuckDB `COPY ... TO ... (FORMAT PARQUET, ...)`. Cover at
   least:
   * every codec DuckDB can write: `UNCOMPRESSED`, `ZSTD`, `SNAPPY`, `GZIP`, `BROTLI`;
   * `PARQUET_VERSION V1` and `V2`;
   * tiny row groups (`ROW_GROUP_SIZE 3`), so ranges cross row groups;
   * a column with more distinct values than the dictionary limit, so pages fall back to non-dictionary
     encodings;
   * null `g` values;
   * astral characters, a delete character, and escaped and raw spellings;
   * strings longer than 64 bytes, so statistics may be truncated (`min_is_exact` / `max_is_exact`).
   Also read the committed fixture `test/fixtures/example.cottas`.
3. For every fixture, compare `ParquetFile`'s decoded rows with `SELECT s, p, o[, g] FROM read_parquet(...)`
   row by row.
4. Statistics: use min/max only as bounds. Truncated statistics are still valid *prefix* bounds, but never
   an exact equality test.
5. Report pages per column chunk for the WatDiv-10 file in `performance/native/baseline.md`.

**Done when** all fixtures decode identically to DuckDB, unsupported features raise the documented error,
and coverage is 100%.

### Phase 2: sorted indexes and the cache

1. Implement `CodePointOrder`, `ChunkCache` and `SortedIndex`.
2. Unit-test the comparator against `Buffer.compare(Buffer.from(a), Buffer.from(b))` on random strings drawn
   from the BMP, astral planes and the U+E000–U+FFFF block.
3. Test sortedness detection:
   * a correctly sorted file uses binary search;
   * a file shuffled with `ORDER BY random()` is marked unsorted and still answers correctly by scanning.
4. Test the cache under a tiny budget (1 MB): eviction happens, results stay correct, and the estimated
   size never exceeds the budget once an insert returns.

**Done when** `SortedIndex.count(prefix)` and `SortedIndex.iterate(prefix, filters)` agree with DuckDB
`count(*)` and `SELECT` for every prefix shape on the fixtures.

### Phase 3: patterns on the native backend

1. Implement `NativeCottasDocument` with `countPattern`, `searchBindings` and `close`. For now, the join
   methods throw `Not implemented`.
2. Turn `test/CottasDocument-test.ts` into a suite that runs once per backend:
   `describe.each([[ 'duckdb' ], [ 'native' ]])`. Use `it.skip` on the native backend for join tests until
   Phase 4.
   * **Do not delete or weaken any existing test.** Tests about DuckDB internals (the
     `shared DuckDB instance` block) stay, and run for `duckdb` only.
   * Add native counterparts: the cache is shared across documents, and a document's file handles close on
     `close()`.
3. Add a differential test, `test/NativeDifferential-test.ts`. For 500 random single patterns with a fixed
   seed, over a generated dataset with graphs, blank nodes, language tags and odd spellings:
   * Choose each position at random: a variable, a repeated variable, a constant drawn from the data, or a
     constant absent from the data.
   * Compare `countPattern` and the result multiset of `searchBindings` between the two backends, with every
     offset/limit combination in `{0, 3} × {1, 1000}`.

**Gate A (stop and report if it fails).** On the WatDiv-10 file, with `micro.js` and the native backend:

| Operation | DuckDB today | Native target |
| --- | ---: | ---: |
| `openCottasDocument` | 154 ms | ≤ 20 ms |
| `countPattern`, bound subject, warm | 1.80 ms | ≤ 0.10 ms |
| `searchBindings`, bound subject, limit 100, warm | 2.25 ms | ≤ 0.50 ms |
| `searchBindings(?s, likes, ?o)`, limit 100, warm | 6.06 ms | ≤ 1.00 ms |
| full scan into RDF bindings | 2,866 ms | ≤ 2,866 ms |

If the native backend misses a target by more than 2×, do not continue to Phase 4. Write up what you
measured and why, and ask for a decision.

### Phase 4: joins on the native backend

1. Implement `JoinPlanner` and `JoinExecutor`. Then implement `openJoin`, `countJoin`, `openBoundJoin` and
   `openFilterJoin`.
2. Un-skip every join test from Phase 3 for the native backend.
3. Extend the differential test to random basic graph patterns: 2–4 patterns, shared and repeated
   variables, graph variables, `unionDefaultGraph` on and off. Also generate random bound and filter row
   blocks of 1–300 rows, including unbound variables and rows that match nothing. Compare result multisets,
   and the `row` tags for `openBoundJoin`.
4. `countJoin`: assert the result is exact (`hasExactCount: true`, the same number as DuckDB) whenever it
   says so, and positive whenever the join has solutions.
5. Run the engine-level suites with the native backend:
   * `engines/query-sparql-cottas/test/QueryEngineFederation-test.ts`
   * `yarn test-performance`

   Add a jest project or an environment variable `COTTAS_BACKEND=native` so CI runs the engine tests for
   both backends.

**Done when** every existing test passes on both backends, and the differential tests pass for 2,000 seeds
locally and 200 seeds in CI.

### Phase 5: benchmarks and tuning

1. Locally: run the federation suite (`performance/federation/README.md`) on WatDiv-10. Use layouts
   `single pred2 subj2 subj4 subj2+nt`, and both backends via `ENGINE` / the actor parameter, cold and warm.
2. On the benchmark VM: the same suite with three repetitions, then WatDiv-100 on `single pred2 subj2`.
   **Run strictly one query process at a time on the VM,** and never start a second job while one runs; the
   harness already does this.
3. Recalibrate two parameters tuned for DuckDB's per-query overhead:
   * `requestTime` (default `10` ms): set it to the measured warm cost of one `openBoundJoin` block on the
     native backend.
   * `blockSize` of `ActorRdfJoinMultiBindSources` (default `256`): try 64, 256 and 1024.
4. Try the native backend with BGP push-down turned off. Remove `join` from the source's selector shape, so
   that Comunica joins single patterns via `bind-sources`. Keep whichever is faster.
5. Publish the results as graphs, in the same form as the earlier federation report: totals per layout,
   per-template speed-up, and correctness.

**Gate B (required before switching the default):**

* Every run on every layout returns the same result digest as the DuckDB backend and the single file.
* For WatDiv-10, per layout, the native total is ≤ the DuckDB total, both cold and warm.
* No template is slower than `1.25 × DuckDB + 20 ms`, warm.
* For WatDiv-100, peak RSS stays below `cacheSize + 1 GB`, and no template is slower than
  `1.5 × DuckDB`, warm.

If C3-like heavy joins fail the gate while everything else passes, keep the native default but route
`openJoin` for patterns whose estimated intermediate result exceeds a threshold to DuckDB. That is a hybrid,
and it needs a reviewer's explicit agreement (see §10). Otherwise, write up the results and stop.

### Phase 6: switch over

1. Make `native` the default for `backend` in the actor and in `openCottasDocument`.
2. Move `@duckdb/node-api` from `dependencies` to `devDependencies`, unless the reviewer chose to keep
   DuckDB as an opt-in runtime backend (§10). If it moves, load the DuckDB backend lazily with a clear error
   when DuckDB is not installed.
3. Update:
   * the package `README.md`: backends, `cacheSize`, Node ≥ 22.15;
   * `CHANGELOG.md` under *Unreleased*;
   * `performance/native/README.md` with the final numbers.
4. Delete SQL-only code paths from the native code path (`condition()`, the SQL builders) only if DuckDB is
   gone from runtime. Keep them in `DuckDBCottasDocument.ts` otherwise.

**Done when** CI is green on Node 22, 24 and 26 for both backends, and the federation report is published.

---

## 6. Test rules for the implementing agent

* The full existing suite (181 tests at the time of writing) must keep passing. Only add tests.
* A test may be scoped to one backend only when it tests that backend's internals. Note every such test in
  the pull request description.
* DuckDB is the oracle. When the backends disagree, the bug is in the native backend unless you can show,
  against the SPARQL 1.1 specification, that DuckDB is wrong. Write that case up.
* Keep coverage at 100%. `/* istanbul ignore */` needs a comment explaining why, as in the existing code.
* Fixtures are generated at test time with DuckDB. Do not commit binary Parquet files, except the existing
  `example.cottas`.

---

## 7. Expected outcome per operation

These are hypotheses for Phase 5 to confirm or refute.

| Operation | DuckDB today | Native, expected | Reason |
| --- | ---: | ---: | --- |
| process start to first query | +172 ms | ~0 | no native module or instance to start |
| open document | 154 ms | 5–20 ms | three footer reads |
| `countPattern`, prefix-bound | 1.8 ms | µs (warm), 1–3 ms (cold chunk) | run length after binary search |
| bind-join block of 256 rows | 12.4 ms | 1–3 ms | 256 sorted lookups in cached chunks |
| `searchBindings` with a large offset | grows with offset | constant | runs are sliced, not scanned |
| full scan into bindings | 2.9 s | 1–2 s | no native-to-JS row copy; each distinct term parsed once |
| large BGP (C3, 48k results) | 280 ms warm | uncertain | JS loops versus DuckDB's vectorized, multi-threaded joins |

In the cold harness numbers (one process per query), removing startup alone should take about 90 ms off
every query. Most L, S and F templates take 100–200 ms today. Report warm numbers next to cold ones so this
one-off gain is not mistaken for faster query execution.

---

## 8. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Large joins slower than DuckDB | Gate B; batch-sorted lookups; hash-join fallback; optional hybrid routing (Phase 5) |
| Files from other writers use features we do not decode | Explicit error at open; fixtures for every codec and encoding DuckDB writes; `backend: 'duckdb'` stays available until Phase 6 and possibly after |
| Unsorted or wrongly labelled files | Sortedness verified per file and per row group; unsorted indexes are only scanned |
| UTF-16 versus UTF-8 ordering bugs | One comparator, tested against `Buffer.compare` on random astral strings |
| Memory on large datasets | Byte-bounded LRU with an explicit `cacheSize`; WatDiv-100 RSS check in Gate B |
| Truncated min/max statistics | Treated as prefix bounds only; a fixture with long strings |
| Long joins blocking the event loop | Cooperative yielding every 10 ms; a test that two cursors interleave |
| Behaviour drift in bound or filter joins | The existing tests plus differential tests with `row` tags |
| `countJoin` turning into an estimate changes plans | Exact under a budget; reported as `estimate` otherwise; Phase 5 compares plans |

---

## 9. Out of scope

* Worker threads or SIMD/WASM decoding (only if Phase 5 shows the main thread is the limit).
* Writing COTTAS files, or a custom on-disk index next to them. COTTAS must stay readable as plain Parquet
  by other tools.
* Remote files (HTTP range requests). Positional reads make this a small follow-up, but it is not needed now.
* Changes to the `bind-sources` actor beyond retuning parameters.

---

## 10. Open questions for reviewers

1. **Keep DuckDB as an opt-in runtime backend after Phase 6, or development-only?** Recommendation: keep it
   opt-in for one release, then decide. It costs one optional dependency and protects users with unusual
   files.
2. **Accept an estimated `countJoin` for large joins?** Recommendation: yes. Comunica only plans with it,
   and the estimate is labelled as one.
3. **Is Node ≥ 22.15 acceptable?** It is needed for zstd in `node:zlib`. The alternative is a pure-JS zstd
   decoder, roughly 5–10× slower.
4. **Default cache size of 512 MB?** That fits WatDiv-10 with all three indexes entirely and keeps the hot
   part of WatDiv-100.
5. **Hybrid routing of very large joins to DuckDB if Gate B fails only on those?** This needs an explicit
   decision; it keeps DuckDB as a runtime dependency.
