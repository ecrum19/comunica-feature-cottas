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
Its first step is sorted by the next lookup key, so a star passes over an index once. A join is counted
during the same evaluation that produces it. Blocks of pushed bindings are evaluated once per group, as
DuckDB did with `VALUES`. Every attempt, kept or not, is in
[the optimization log](../performance/native/optimization-log.md).

**Why.** Every DuckDB query costs milliseconds before it reads a row, and its native module takes about
100 ms to load. With sorted files and decoded data kept across queries, a warm lookup is a binary
search of microseconds.

**Results.** CI benchmarks with jbr, warm, default settings, run locally for `master` (DuckDB) and this
branch on the same files. The CI could not compare them: without a pull request it measures only the
head, and its macOS jobs never start, which skips the performance jobs
([last run](https://github.com/ecrum19/comunica-feature-cottas/actions/runs/46867271434)). The
federation suite runs the 20 WatDiv-10 templates on 5 layouts, one process per query (cold) or warm in
one process; its startup per process is 41 against about 100 ms for loading the backend, plus 8
against 34–85 ms for opening a file.

| Benchmark | DuckDB total | native total | DuckDB median | native median | slowest query (layout), DuckDB / native |
| --- | ---: | ---: | ---: | ---: | --- |
| WatDiv-10 | 2,565 ms | 290 ms | 77.2 ms | 4.3 ms | C3 708 / C3 210 ms |
| WatDiv-100 | 9,373 ms | 4,719 ms | 134 ms | 12.8 ms | C3 5,993 / C3 3,047 ms |
| BSBM-1k | 3,099 ms | 56 ms | 207 ms | 5.2 ms | Q8 973 / Q5 14 ms |
| BSBM-10k | 4,895 ms | 329 ms | 280 ms | 13.1 ms | Q8 1,774 / Q1 102 ms |
| Federation, cold, 5 layouts | 97.7 s | 79.4 s | | | `subj2+nt` 66.0 / 58.1 s |
| Federation, warm, 5 layouts | 21.0 s | 5.7 s | | | `subj4` 6.4 / 2.0 s |

**Limits.** Gate B passes on WatDiv-10, cold and warm on every layout, and on WatDiv-100's memory
bound (peak RSS 1.11 GB, below 1.5 GB). It fails WatDiv-100's per-template bound with the 512 MB cache.
S2, L2, L5 and S4 take 1.6–5.4× DuckDB's time, because C3 passes over 658 MB of chunks between them in
every round and they restart cold. With `cacheSize` 1024, every WatDiv-100 template is within 1.25×
DuckDB + 20 ms, the total is 1,672 ms and the peak RSS 1.79 GB. A query whose data is not cached decodes
whole chunks, which no reader can avoid on these files. On large warm results such as C3, most of the
time is Comunica making and passing bindings.

**Unanswered questions (plan, §10).**

1. DuckDB opt-in or development-only? It is now an optional peer dependency: opt-in by installing it.
2. Estimated `countJoin` for large joins? Implemented: exact up to 50,000 intermediate results, an
   estimate beyond, labelled as such.
3. Node ≥ 22.15, for ZSTD in `node:zlib`? Required as implemented.
4. Default cache of 512 MB? It does not keep WatDiv-100 or BSBM-10k warm. 1024 MB passes Gate B
   everywhere measured; I recommend it, but left the default to you.
5. Hybrid routing of large joins to DuckDB? Not needed: C3 is faster natively at every scale.
