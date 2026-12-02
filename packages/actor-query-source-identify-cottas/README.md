# Comunica COTTAS Query Source Identify Actor

A Node-only Comunica query-source actor for a local COTTAS file:

```json
{ "type": "cottas", "value": "/absolute/path/example.cottas" }
```

The file must be Parquet with `VARCHAR` columns `s`, `p`, `o`, and optional `g`. Values are N-Triples terms; a `NULL` graph is the default graph. The actor rejects unknown columns, incompatible types, URLs, directories, and globs before query evaluation.

The actor requires Node.js 22.15 or later, which decompresses ZSTD natively in `node:zlib`.

## Backends

Two backends answer the same operations with the same results; the `backend` parameter chooses one.
The native backend is the default. The sections from [Join push-down](#join-push-down) on describe how
each feature maps onto DuckDB; the native backend provides the same features as described above.

### `native`

A Parquet reader written in TypeScript for the subset COTTAS files use: byte array columns, every
codec except LZO and LZ4, and the `PLAIN`, dictionary, RLE and delta encodings. Any other feature fails
when the file is opened, with `unsupported Parquet feature <name>`. Opening a file reads only its footer.

* **Sorted indexes.** A COTTAS file is sorted by its index order, so a pattern whose bound components
  lead that order matches one contiguous run of rows, found by binary search. Counts are the length of
  the run and pages are slices of it. The order comes from the file's `index` key/value metadata, or
  else from its name. Sortedness is checked the first time a search relies on it: the leading
  component per row group, later components only within the runs a search narrows into. Rows that are
  not sorted are scanned instead, so a mislabelled file is slower, never wrong. Values compare in
  Unicode code point order, which is the UTF-8 byte order the files are sorted in.
* **Decoded data cache.** Decoded column chunks are kept across queries in one cache shared by all
  files, bounded by `cacheSize`. Values stay UTF-8 bytes until a string of one is needed. The leading
  column of a sorted row group is indexed by value on first use, so a lookup is a hash lookup. Every
  term is parsed once per document, simple ones without the N3 parser.
* **Joins.** A basic graph pattern is ordered greedily, starting with the pattern that matches the
  fewest rows and continuing with the pattern whose best index has the longest bound prefix, and
  evaluated as a pipelined index nested-loop join: every binding becomes a binary search. A pattern
  that no index can look up by its bound variables is scanned once into a hash table. A join counts
  exactly up to 50,000 intermediate results and estimates beyond that, extrapolating from the share of
  its first pattern it processed. Long joins give the event loop a turn every 10 ms.
* **Pushed bindings.** A block of bindings is grouped as the DuckDB backend groups its `VALUES`, by
  the variables a binding binds and how they compare; each group is evaluated once, with every term
  of its bindings as a key of the lookups, and each solution is mapped back to its bindings.
* **Synchronous lookups.** Patterns whose data is cached are also answered without waiting
  (`queryBindingsSynchronous`), which Comunica's index nested-loop join uses.

Joins compare the strings stored in the file, exactly as the DuckDB backend compares columns in SQL, so
both backends return the same solutions.

### `duckdb`

Every operation is translated into SQL over `read_parquet` for an in-process DuckDB. DuckDB is an
optional peer dependency, not installed with this package: install `@duckdb/node-api` next to it to
use this backend. DuckDB applies bound constants, graph constraints, and repeated-variable equality before returning a page. `file_row_number` makes offset paging deterministic, pages grow from `maxBufferSize` up to `pageSize`, and a separate filtered `COUNT(*)` provides exact metadata. All open sources share one in-memory DuckDB instance, so a query over several files does not run one thread pool per file. Each source owns a connection, operations on that connection are serialized, and disposal/invalidation closes it idempotently; the instance closes with the last source.

## Configuration

```json
{
  "@context": [
    "https://linkedsoftwaredependencies.org/bundles/npm/@comunica/actor-query-source-identify-cottas/^5.0.0/components/context.jsonld"
  ],
  "actors": [
    {
      "@id": "urn:comunica:default:query-source-identify/actors#cottas",
      "@type": "ActorQuerySourceIdentifyCottas",
      "mediatorMergeBindingsContext": {
        "@id": "urn:comunica:default:merge-bindings-context/mediators#main"
      }
    }
  ]
}
```

### Config Parameters

* `httpInvalidator`: An optional actor that listens to HTTP invalidation events.
* `mediatorMergeBindingsContext`: A mediator over the [Merge Bindings Context bus](https://github.com/comunica/comunica/tree/master/packages/bus-merge-bindings-context).
* `maxBufferSize`: The number of bindings this actor's iterators buffer ahead of their consumer, defaults to `128`.
* `pageSize`: The number of bindings to request from a COTTAS file in a single call, defaults to `8192`. Every call is a separate scan of the file that seeks to its offset, and that seek is linear in the offset, so small pages make a full traversal quadratic. Pages grow from `maxBufferSize` up to this value.
* `requestTime`: The time one query against a COTTAS file takes in milliseconds, however few rows it returns, defaults to `10`. It is reported as the `requestTime` of every pattern, so that join planning charges a bind join for each query it would send rather than treating a lookup as free.
* `backend`: How COTTAS files are read, `native` or `duckdb`, defaults to `native`. See [Backends](#backends).
* `cacheSize`: The memory in megabytes that the native backend may use to cache decoded data, shared by all COTTAS files and kept across queries, defaults to `512`. Queries whose data does not fit decode it again whenever it was evicted: decoded, WatDiv at scale 100 (10.9 million triples) takes 2.4 GB over its three index files, and its benchmark queries run fully cached from `1024` on.
* `joinPushDown`: Whether a basic graph pattern is pushed down to a COTTAS file whole and joined there, defaults to `true`. Otherwise the engine plans and executes every join itself, over single patterns, which measured about three times slower on WatDiv.

### Join push-down

The actor accepts a join of triple patterns as well as a single pattern, so a basic graph pattern
reaches the source whole and is joined there rather than by a lookup per intermediate binding sent
from the engine. A variable's first occurrence fixes the value it takes, and every later occurrence
must hold the same stored string, which is exactly SPARQL's join condition because join equality is
term equality and terms are stored as canonical N-Triples strings. The native backend evaluates the
join as described [above](#native); the DuckDB backend compiles it into one SQL query, each pattern
an alias over the index best suited to its bound components.

Results stream: a join is evaluated as it is read, never paged with `LIMIT`/`OFFSET`, which would
evaluate it again for every page. With `joinPushDown` set to `false`, only single patterns reach the
source and the engine joins them itself.

Only joins are pushed down. `FILTER`, `ORDER BY` and aggregates are left to Comunica, because
SPARQL compares those by value with three-valued logic where the source compares stored strings.

### Pushed bindings (federation)

When a query spans several sources, Comunica joins across them with bind joins: the bindings of
one side are pushed into the source of the other. Answering one binding at a time would repeat the
fixed cost of each lookup, especially with DuckDB, where every query costs several milliseconds. The
selector shape therefore accepts `joinBindings` and `filterBindings` for patterns and joins of
patterns, and a whole **block** of bindings is answered at once:

* Bindings are grouped by which variables they bind and how those compare, and each group is
  evaluated once, with every term of its bindings as a lookup key (natively) or as a `VALUES`
  relation joined with the pattern (DuckDB). Solutions are tagged with the position of the binding
  they extend and merged with it in JavaScript, so variables the pattern does not mention are never
  looked at.
* A binding may leave a shared variable unbound, which matches anything; it then belongs to a group
  of its own.
* Every legal spelling of a bound term is looked up; language tags compare case-insensitively, as
  for constants.
* `filterBindings` is a semi-join (`EXISTS`): each solution is returned once, however many pushed
  bindings it is compatible with.
* No count is run per block; the bind join derives its cardinality from its entries.
* Blank nodes arrive skolemized and scoped to the source they came from. The source looks up its
  own skolem id in the query context, turns its own blank nodes back into the ones in the file, and
  drops bindings holding a blank node of another source for a joined variable, since those can never
  match here.

The engine pairs this with `@comunica/actor-rdf-join-inner-multi-bind-sources`, which also binds
into the union of several sources a triple pattern becomes in a federation.

### Index orders

A source may ship the same data in more than one row order. Beside `data.cottas` the actor looks
for `data.posg.cottas` and `data.ospg.cottas`; each must be a complete COTTAS file with the same
columns, differing only in row order. The native backend reads a file's order from its `index`
key/value metadata where present.

A pattern is answered from the order whose leading components are bound — `spog` for a bound
subject, `posg` for a bound predicate, `ospg` for a bound object — so it is narrowed down to a run of
rows instead of scanned. This is the selection rule used by nested-index triple stores such as
[rdf-stores.js](https://github.com/rubensworks/rdf-stores.js). Siblings are optional: with only the
primary file, patterns whose bound components do not lead `spog` are scanned.

### Known performance characteristics

Each iterator asks for an exact count when it starts; the native backend reads it off the runs a
pattern matches, the DuckDB backend runs a `COUNT(*)`. Counts are cached per document behind a bounded
LRU, which is safe because a COTTAS file is read-only for the lifetime of the source. A join is
counted exactly up to a budget of intermediate results by the native backend, and estimated beyond.

A cold query, the first one to touch a part of a file, decodes whole column chunks of that part: a
COTTAS file holds one page per column chunk, so no reader can decode less. Later queries find them in
the cache. With DuckDB, every query decodes again.

With the DuckDB backend, counts and pages are serialised on one connection per source, and paging uses
`LIMIT`/`OFFSET`, so a deep explicit `OFFSET` has to skip every preceding row; the native backend
slices pages out of the runs it found.

The package includes an independently produced `cottas-rs` fixture plus generated real-Parquet tests
for literals, blank nodes, optional graphs, schema failures, cardinality, pagination, and cleanup, and
a differential test that compares both backends on random patterns, joins and pushed bindings.
