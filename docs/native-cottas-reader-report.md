# Native COTTAS reader: report

**What.** The COTTAS source now reads its Parquet files with a TypeScript reader by default, following
[the plan](native-cottas-reader-plan.md). DuckDB remains available as `backend: 'duckdb'`, an optional peer
dependency, and serves as the reference in the tests. Results are identical to DuckDB on every test,
on 2,000 random differential cases, and on every WatDiv benchmark and federation query (by result
hash); BSBM queries return the same numbers of results.

**How.** A Parquet reader for the subset COTTAS uses (`lib/parquet`) decodes whole column chunks, the
smallest unit DuckDB writes. Values stay UTF-8 bytes until a string is needed. Decoded chunks are
shared by all files in one cache bounded by `cacheSize` (512 MB). Patterns are binary searches over
the sorted index files. Sortedness is checked rather than trusted: the leading component per row group,
the others only within the runs a search narrows into. Row groups are pruned on the statistics of every
bound component. Basic graph patterns are joined in the source by a pipelined index nested-loop join.
Its first step is sorted by the next lookup key, so a star passes over an index once. Where two
indexes are bound as far, a batch is looked up in whichever decodes fewer uncached bytes: the run of
the constants, or the row groups of the values; the planner counts a pattern that way too unless its
chunks are cached. A join is counted
during the same evaluation that produces it. Blocks of pushed bindings are evaluated once per group, as
DuckDB did with `VALUES`. Every attempt, kept or not, is in
[the optimization log](../performance/native/optimization-log.md).

**Why.** Every DuckDB query costs milliseconds before it reads a row, and its native module takes about
100 ms to load. With sorted files and decoded data kept across queries, a warm lookup is a binary
search of microseconds.

**Results.** CI benchmarks with jbr, warm, default settings, run locally for `master` (DuckDB) and this
branch on the same files, before the last change (attempt 21), which only affects joins with pushed
bindings and moved no template of these by more than 20%. The CI could not compare them: without a pull request it measures only the
head, and its macOS jobs never start, which skips the performance jobs
([last run](https://github.com/ecrum19/comunica-feature-cottas/actions/runs/46867271434)). The
federation suite runs the 20 WatDiv-10 templates on 5 layouts, one process per query (cold) or warm in
one process; its startup per process is 41 against about 100 ms for loading the backend, plus 8
against 34–85 ms for opening a file.

| Benchmark | DuckDB total | native total | DuckDB median | native median | slowest query (layout), DuckDB / native |
| --- | ---: | ---: | ---: | ---: | --- |
| WatDiv-10 | 2,565 ms | 279 ms | 77.2 ms | 4.0 ms | C3 708 / C3 201 ms |
| WatDiv-100 | 9,373 ms | 3,710 ms | 134 ms | 12.2 ms | C3 5,993 / C3 3,132 ms |
| BSBM-1k | 3,099 ms | 56 ms | 207 ms | 5.1 ms | Q8 973 / Q5 15 ms |
| BSBM-10k | 4,895 ms | 382 ms | 280 ms | 13.5 ms | Q8 1,774 / Q1 112 ms |
| Federation, cold, 5 layouts | 97.7 s | 78.4 s | | | `subj2+nt` 66.0 / 57.9 s |
| Federation, warm, 5 layouts | 21.0 s | 5.9 s | | | `subj4` 6.4 / 2.1 s |

**Limits.** Gate B passes on WatDiv-10, cold and warm on every layout, and on WatDiv-100's memory
bound (peak RSS 1.05 GB, below 1.5 GB). It fails WatDiv-100's per-template bound with the 512 MB cache
for one template: L5 takes 2.3× DuckDB's time, because C3 passes over 658 MB of chunks before it in
every round and it restarts cold. With `cacheSize` 1024, every WatDiv-100 template is within 1.25×
DuckDB + 20 ms and the peak RSS is 1.79 GB. A query whose data is not cached decodes
whole chunks, which no reader can avoid on these files. On large warm results such as C3, most of the
time is Comunica making and passing bindings.

**Unanswered questions (plan, §10).**

1. DuckDB opt-in or development-only? It is now an optional peer dependency: opt-in by installing it.
2. Estimated `countJoin` for large joins? Implemented: exact up to 50,000 intermediate results, an
   estimate beyond, labelled as such.
3. Node ≥ 22.15, for ZSTD in `node:zlib`? Required as implemented.
4. Default cache of 512 MB? It does not keep WatDiv-100 or BSBM-10k warm, which leaves L5 failing
   Gate B. 1024 MB passes it everywhere measured; I recommend it, but left the default to you.
5. Hybrid routing of large joins to DuckDB? Not needed: C3 is faster natively at every scale.
