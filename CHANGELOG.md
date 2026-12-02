# Changelog
All notable changes to this project will be documented in this file.

## Unreleased

### Added
* Federated querying over several COTTAS files, or COTTAS files mixed with other sources:
  * The COTTAS source accepts `joinBindings` and `filterBindings`, answering a whole block of pushed bindings with one DuckDB query instead of one query per binding
  * Join actor `@comunica/actor-rdf-join-inner-multi-bind-sources`, which replaces `bind-source` in the engine: it binds blocks of 256 bindings into one source, or into every branch of the union a pattern becomes when it matches several sources, binding one at a time only into sources that can not take a block
  * Blank nodes stay correct across sources: a source turns its own skolemized blank nodes back into the ones in its file, and bindings holding blank nodes are never merged by another source
* `requestTime` parameter, defaulting to `10` ms, reported in the metadata of every pattern so that join planning charges a bind join for each query it sends
* Federation benchmark harness in `performance/federation`, timing queries cold or, with `WARM=1`, warm in one process
* A native backend that reads COTTAS files without DuckDB, chosen with the new `backend` parameter:
  * A TypeScript Parquet reader for the subset COTTAS uses, decompressing through `node:zlib`, which rejects any other feature by name when a file is opened
  * Patterns are answered by binary search over the sorted index files, whose sortedness is checked rather than trusted, so counts and pages need no scan
  * Basic graph patterns are joined by a pipelined index nested-loop join over the indexes, with a hash join where no index applies
  * Decoded data is cached across queries and files within the new `cacheSize` parameter, defaulting to `512` MB
  * A block of pushed bindings is evaluated once per group of bindings that bind the same variables, as the DuckDB backend does
  * Patterns whose data is cached can be looked up synchronously, for Comunica's index nested-loop join
* `joinPushDown` parameter, defaulting to `true`, to let the engine join single patterns itself instead
* Simple terms are parsed without the N3 parser, for both backends
* Micro-benchmarks of single document operations in `performance/native`

### Changed
* COTTAS files are read with the native backend by default; `backend` set to `duckdb` brings back DuckDB
* The source actor and the engine require Node.js 22.15 or later, for ZSTD in `node:zlib`
* DuckDB is loaded only when the `duckdb` backend opens a file, and `@duckdb/node-api` is now an optional peer dependency: install it to use that backend, which otherwise fails with an explanation
* Comunica dependencies are aligned with version `5.5.0`, and the engine configuration follows the 5.5 defaults (`config-default-v5-4-1.json`): merge and index nested-loop joins, the composite-file and service-executor source actors, union ordering, and sampled warm-up queries
* All COTTAS sources share one DuckDB instance, each with its own connection, instead of one instance per file
* A bound join picks the index whose leading components are constants before considering variables bound by the block

### Fixed
* A graph variable joined under union default graph semantics no longer fails on triples of the default graph with the DuckDB backend, and is bound to the default graph as for a single pattern
* Constants with astral characters now match both their raw and their `\U`-escaped spelling whatever N3 version is installed: N3 2.13 writes astral characters raw where N3 2.2 escaped them, which made a fresh install miss rows stored as `\UXXXXXXXX` escapes

<a name="v5.3.0"></a>
## v5.3.0 - 2026-09-21

Initial release, adding COTTAS support to Comunica.

### Added
* Query engine `@comunica/query-sparql-cottas` for local COTTAS files, with static and dynamic command-line entry points and a SPARQL HTTP endpoint
* Query source actor `@comunica/actor-query-source-identify-cottas`, reading COTTAS through DuckDB and pushing constants, graph restrictions, and repeated-variable equality into the Parquet scan
* Configuration package `@comunica/config-query-sparql-cottas`
* Push-down of basic graph patterns: a join of triple patterns is answered by one DuckDB query rather than a lookup per intermediate binding, streamed so that paging never re-executes the join
* Three index orders per dataset (`spog`, `posg`, `ospg`), with each pattern answered from the order whose leading components are bound
* Exact cardinality from a separately filtered `COUNT(*)`, cached per document behind a bounded LRU
* `pageSize` parameter, defaulting to `8192`: pages grow from the buffer size so that a full traversal is not quadratic in the number of pages
* BSBM and WatDiv benchmarks at two scales each, preparing their own RDF input and converting it with the pinned `pycottas` reference writer, with file provenance recorded beside each generated COTTAS file

### Changed
* Comunica dependencies are aligned with version `5.3.0`
* The feature is Node-only; the browser entry point throws an explicit unsupported-platform error rather than bundling native DuckDB code

### Fixed
* Constant pushdown now matches every legal N-Triples encoding of a term rather than one spelling, so a file that stores `"x"^^xsd:string`, an upper-case language tag, or an escaped astral character no longer returns zero solutions without an error
* `KeysQueryOperation.unionDefaultGraph` is honoured, so a default-graph pattern over a quad COTTAS file matches every graph rather than only `NULL`

### Performance
* The WatDiv scale-100 matrix completes in under five minutes; the same workload took over seven hours when every triple pattern was resolved separately

### Known limitations
* Escapes originating inside the COTTAS file itself, such as `<urn:café>`, are not matched by a constant. That set of spellings is unbounded, so the format contract is canonical N-Triples, which both reference writers produce
* One COTTAS source is one local file. URLs, directories, globs, and multi-file sources are rejected
* Updates are not supported; sources are read-only
* Only joins are pushed into the source. `FILTER`, `ORDER BY` and aggregates are evaluated by Comunica, because SPARQL compares those by value with three-valued logic where SQL would compare the stored strings
