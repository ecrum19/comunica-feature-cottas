# Baseline: the DuckDB backend before the native reader

Measured on 2026-12-02 in a cloud sandbox: 4 vCPUs, 16 GB RAM, Linux, Node 22.23.5, `@duckdb/node-api`
1.5.5. Dataset: `performance/benchmark-watdiv-cottas/generated`, WatDiv scale 10, 1,079,876 triples,
converted by `pycottas` 1.1.0 into `dataset.cottas` (spog), `dataset.posg.cottas` and
`dataset.ospg.cottas`.

## Single operations (`micro.js`)

```bash
node performance/native/micro.js $PWD performance/benchmark-watdiv-cottas/generated/dataset.cottas duckdb 30
```

Warm lines are medians of 30 runs, each on another user or product, after one warm-up.

| Operation | Plan §2.1 (Mac) | This sandbox |
| --- | ---: | ---: |
| loading the backend module | 84 ms | 79–131 ms |
| `openCottasDocument` (instance, schema checks, sibling indexes) | 154 ms | 34–85 ms |
| `countPattern(<User i>, ?p, ?o)`, warm | 1.80 ms | 2.02 ms |
| `searchBindings(<User i>, ?p, ?o)`, limit 100, warm | 2.25 ms | 5.76 ms |
| `searchBindings(?s, wsdbm:likes, ?o)`, limit 100, warm | 6.06 ms | 8.12 ms |
| `searchBindings(?s, ?p, <Product i>)`, limit 100, warm | 6.50 ms | 11.64 ms |
| `openJoin`, 2-pattern path from one user, read all | 6.29 ms | 14.41 ms |
| `openBoundJoin`, 256 rows × `(?f likes ?p)`, read all | 12.4 ms | 19.42 ms |
| `countJoin`, 2-pattern path from one user | – | 11.92 ms |
| full scan `?s ?p ?o` into RDF bindings, one call | 2,866 ms | 6,317 ms |
| full scan, paged as `CottasIterator` pages (128 doubling to 8,192) | – | 16,012 ms |
| peak RSS | – | 3,380 MB |

The plan asks for the numbers of §2 to be reproduced within ±30%. They are not: this sandbox runs
DuckDB 1.1–2.6× slower than the Mac the plan was measured on, and the document opens faster (34–85 ms
against 154 ms), most likely because the files are cached by the OS here. The orders of magnitude and
the ranking of the operations agree, so the conclusions of §2.3 stand. All targets below are therefore
compared with DuckDB measured on the same machine, never with the Mac.

The plan's full scan was one call; the engine pages through a pattern instead, and paging DuckDB with
`OFFSET` is quadratic, so both are reported.

## Physical layout of the WatDiv-10 files

Read with the native reader's own Thrift decoder. Every row group holds 122,880 rows (96,836 in the
last) and every column chunk exactly **one data page**, preceded by a dictionary page unless DuckDB
fell back to `DELTA_LENGTH_BYTE_ARRAY` for that chunk. ZSTD level 22, data pages version 1 headers
with version 2 encodings. The key/value metadata `index` holds `spog`, `posg` or `ospg` (with `g`,
unlike `spo` in the plan).

| File | Column | Row groups | Dictionary pages | Data pages (`RLE_DICTIONARY` / `DELTA_LENGTH_BYTE_ARRAY`) | Compressed | Uncompressed |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| spog | s | 9 | 8 | 8 / 1 | 0.14 MB | 7.3 MB |
| spog | p | 9 | 9 | 9 / 0 | 0.10 MB | 0.6 MB |
| spog | o | 9 | 7 | 7 / 2 | 4.24 MB | 18.3 MB |
| posg | s | 9 | 6 | 6 / 3 | 1.99 MB | 19.3 MB |
| posg | p | 9 | 9 | 9 / 0 | 0.00 MB | 0.0 MB |
| posg | o | 9 | 6 | 6 / 3 | 1.62 MB | 15.7 MB |
| ospg | s | 9 | 7 | 7 / 2 | 2.23 MB | 17.2 MB |
| ospg | p | 9 | 9 | 9 / 0 | 0.15 MB | 0.5 MB |
| ospg | o | 9 | 7 | 7 / 2 | 1.54 MB | 10.8 MB |

One page per chunk means a lookup can never decode less than a whole column of a row group: decoding
pages lazily, by their row ranges, would gain nothing on these files. DuckDB writes no column orders
in the footer, but fills `min_value`/`max_value` and marks them exact.

Decoding all three columns of one file takes 140–190 ms here; turning each distinct value into a
JavaScript string adds about 60% to that.

## Federation suite and CI benchmarks

The DuckDB baseline of the federation suite, and of the CI benchmarks run locally, is reported next
to the native numbers in [the optimization log](optimization-log.md).
