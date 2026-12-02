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
  else from its name. Each row group is checked to be sorted the first time a search relies on it, and
  one that is not is scanned instead, so a mislabelled file is slower, never wrong. Values compare in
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

Every operation is translated into SQL over `read_parquet` for an in-process DuckDB, which must be
installed. DuckDB applies bound constants, graph constraints, and repeated-variable equality before returning a page. `file_row_number` makes offset paging deterministic, pages grow from `maxBufferSize` up to `pageSize`, and a separate filtered `COUNT(*)` provides exact metadata. All open sources share one in-memory DuckDB instance, so a query over several files does not run one thread pool per file. Each source owns a connection, operations on that connection are serialized, and disposal/invalidation closes it idempotently; the instance closes with the last source.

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
* `cacheSize`: The memory in megabytes that the native backend may use to cache decoded data, shared by all COTTAS files and kept across queries, defaults to `512`.
* `joinPushDown`: Whether a basic graph pattern is pushed down to a COTTAS file whole and joined there, defaults to `true`. Otherwise the engine plans and executes every join itself, over single patterns, which measured about three times slower on WatDiv.

### Join push-down

The actor accepts a join of triple patterns as well as a single pattern, so a basic graph pattern
reaches the source whole and is answered by **one** DuckDB query rather than a lookup per
intermediate binding. Each pattern becomes an alias over the index best suited to its own bound
components; a variable's first occurrence fixes the column it projects from and every later
occurrence becomes an equality against it, which is exactly SPARQL's join condition because join
equality is term equality and terms are stored as canonical N-Triples strings.

Results stream: the join holds one DuckDB streaming result on its own connection and fetches chunks
as the consumer reads. Paging a join with `LIMIT`/`OFFSET` would re-execute it once per page.

Only joins are pushed down. `FILTER`, `ORDER BY` and aggregates are left to Comunica, because
SPARQL compares those by value with three-valued logic where SQL would compare strings.

### Pushed bindings (federation)

When a query spans several sources, Comunica joins across them with bind joins: the bindings of
one side are pushed into the source of the other. Every DuckDB query over Parquet has a fixed cost
of several milliseconds however few rows it returns, so pushing one binding per query would make
that ruinous. The selector shape therefore accepts `joinBindings` and `filterBindings` for patterns
and joins of patterns, and a whole **block** of bindings is answered by one query:

* The bindings become a `VALUES` relation keyed by their position in the block, joined with the
  pattern on the variables they bind. Solutions come back tagged with that position and are merged
  with the full binding in JavaScript, so variables the pattern does not mention never reach SQL.
* A binding may leave a shared variable unbound, which matches anything. Bindings are grouped by
  which variables they bind, one equi-join per group combined with `UNION ALL`, so DuckDB can hash
  every comparison.
* Every legal spelling of a bound term is a separate `VALUES` row; language tags compare
  case-insensitively, as for constants.
* `filterBindings` is a semi-join (`EXISTS`): each solution is returned once, however many pushed
  bindings it is compatible with.
* No `COUNT` is run per block; the bind join derives its cardinality from its entries.
* The index is chosen by leading constants first, then by block-bound variables: values of a block
  are scattered over the file, so they prune fewer row groups than one constant does.
* Blank nodes arrive skolemized and scoped to the source they came from. The source looks up its
  own skolem id in the query context, turns its own blank nodes back into the ones in the file, and
  drops bindings holding a blank node of another source for a joined variable, since those can never
  match here.

The engine pairs this with `@comunica/actor-rdf-join-inner-multi-bind-sources`, which also binds
into the union of several sources a triple pattern becomes in a federation.

### Index orders

A source may ship the same data in more than one row order. Beside `data.cottas` the actor looks
for `data.posg.cottas` and `data.ospg.cottas`; each must be a complete COTTAS file with the same
columns, differing only in row order.

A pattern is answered from the order whose leading components are bound — `spog` for a bound
subject, `posg` for a bound predicate, `ospg` for a bound object — so DuckDB can prune row groups
on Parquet statistics instead of scanning. This is the selection rule used by nested-index triple
stores such as [rdf-stores.js](https://github.com/rubensworks/rdf-stores.js). Siblings are
optional: with only the primary file the actor behaves exactly as before.

### Known performance characteristics

Each iterator issues one exact `COUNT(*)` when it starts. Those results are cached per document
behind a bounded LRU, which is safe because a COTTAS file is read-only for the lifetime of the
source. With join push-down a query issues a handful of these rather than one per intermediate
binding, so the cache matters much less than it used to.

Two further optimisations are deliberately not implemented:

* Counts and pages are serialised on one DuckDB connection per source, so concurrent triple
  patterns over the same file do not overlap. Joins and pushed bindings stream on a connection of
  their own.
* Paging uses `LIMIT`/`OFFSET`. Growing page sizes removed the cost of re-scanning for a full
  traversal, but a deep explicit `OFFSET` still has to skip every preceding row; a streaming cursor
  per iterator would avoid that.

The package includes an independently produced `cottas-rs` fixture plus generated real-Parquet tests for literals, blank nodes, optional graphs, schema failures, cardinality, pagination, and cleanup.
