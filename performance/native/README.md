# Native COTTAS reader: measurements

Tools and records for the native backend that replaced DuckDB in
`@comunica/actor-query-source-identify-cottas` (plan: `docs/native-cottas-reader-plan.md`, summary:
`docs/native-cottas-reader-report.md`).

| File | What it holds |
| --- | --- |
| `baseline.md` | The DuckDB backend before any change, and the physical layout of the WatDiv-10 files |
| `optimization-log.md` | Gate A, every deviation from the plan, and every optimization attempt with its numbers, kept or not |
| `micro.js` | Times single document operations (open, count, page, joins, full scan) on a WatDiv file |
| `runs/` | Raw outputs of local runs; git-ignored |

## Running

```bash
# Single operations, for one backend; warm lines are medians over 30 iterations.
node performance/native/micro.js $PWD performance/benchmark-watdiv-cottas/generated/dataset.cottas native 30

# One query, cold (one process) or warm (WARM=1: median of WARM_RUNS runs after one warm-up), for either backend.
COTTAS_BACKEND=duckdb WARM=1 node performance/federation/run-query.js $PWD \
  performance/benchmark-watdiv-cottas/generated/queries/C3.txt 0 \
  performance/benchmark-watdiv-cottas/generated/dataset.cottas
```

The CI benchmarks run with `yarn run performance:run` in `performance/benchmark-*`, once the
datasets are prepared with `yarn run performance:prepare`. Comparing against `master` locally means
running the same in a checkout of `master` on the same prepared files, as the CI does for a pull
request.

## Results (final code)

Measured on 2026-12-02 in a cloud sandbox with 4 vCPUs and 16 GB RAM, Node 22, the default
`cacheSize` of 512 MB. `master` uses DuckDB; this branch the native backend. Every query instance
returns the same results on both.

CI benchmarks with jbr (warm: a long-running endpoint, one warm-up round). Totals as the CI reports
them, the mean time of each query template summed; medians over query instances.

| Benchmark | DuckDB total | native total | DuckDB median | native median | slowest, DuckDB / native |
| --- | ---: | ---: | ---: | ---: | --- |
| WatDiv-10 | 2,565 ms | 290 ms | 77.2 ms | 4.3 ms | C3 708 / C3 210 ms |
| WatDiv-100 | 9,373 ms | 4,719 ms | 134 ms | 12.8 ms | C3 5,993 / C3 3,047 ms |
| BSBM-1k | 3,099 ms | 56 ms | 207 ms | 5.2 ms | Q8 973 / Q5 14 ms |
| BSBM-10k | 4,895 ms | 329 ms | 280 ms | 13.1 ms | Q8 1,774 / Q1 102 ms |

Peak RSS of the native endpoint: 1.11 GB on WatDiv-100, 1.03 GB on BSBM-10k.

The federation suite (`performance/federation`) and the single operations of `micro.js` are in
`optimization-log.md`.

## What limits the native backend

* **Cache size against working set.** WatDiv-100 decodes to 2.4 GB over its three index files and
  BSBM-10k to 1.7 GB. A cold query decodes whole column chunks, since DuckDB writes one page per
  chunk. With 512 MB, WatDiv-100's C3 (658 MB of chunks) evicts what the next queries need, so S2,
  L2, L5 and S4 start cold every jbr round and are 1.6–5.4× slower than DuckDB there. With
  `cacheSize` 1024 every WatDiv-100 template is within 1.25× of DuckDB or faster, and the total is
  1,672 ms; BSBM-10k drops to 135 ms.
* **Comunica's own work on large results.** Warm, most of WatDiv-10 C3 (48,802 results) is spent
  making bindings and passing them through iterators; the native backend's own share is smaller.
