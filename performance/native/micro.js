'use strict';
/* eslint-disable no-console -- a command-line benchmark script */
// Time single COTTAS document operations for one backend, and print one JSON line per operation.
//
// Usage: node micro.js <engine-checkout> <file.cottas> [duckdb|native] [iterations]
//
// The file must be a WatDiv dataset: the operations look up WatDiv users, products and predicates.
// Lookups pick a different user or product on every iteration, so the cardinality cache never
// answers them, while decoded data stays warm across iterations as it would across queries.
// "cold" operations run once in this fresh process; the others report the median of all iterations
// after one warm-up.
const path = require('node:path');

const [ checkout, file, backend = 'duckdb', iterationArgument = '50' ] = process.argv.slice(2);
const iterations = Number(iterationArgument);
const WSDBM = 'http://db.uwaterloo.ca/~galuc/wsdbm/';

function report(operation, ms, extra = {}) {
  console.log(JSON.stringify({ backend, operation, ms: Math.round(ms * 1000) / 1000, ...extra }));
}

function median(values) {
  const sorted = [ ...values ].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function drain(cursor) {
  let total = 0;
  for (let batch = await cursor.read(1024); batch.length > 0; batch = await cursor.read(1024)) {
    total += batch.length;
  }
  await cursor.close();
  return total;
}

async function repeat(operation, run) {
  await run(iterations);
  const times = [];
  let results = 0;
  for (let index = 0; index < iterations; index++) {
    const start = performance.now();
    results += await run(index);
    times.push(performance.now() - start);
  }
  report(operation, median(times), { results: results / iterations });
}

(async() => {
  let start = performance.now();
  const documentModule = require(path.join(checkout, 'packages/actor-query-source-identify-cottas/lib/CottasDocument.js'));
  report('require backend module', performance.now() - start);
  const { DataFactory } = require(path.join(checkout, 'node_modules/rdf-data-factory'));
  const { BindingsFactory } = require(path.join(checkout, 'node_modules/@comunica/utils-bindings-factory'));
  const DF = new DataFactory();
  const BF = new BindingsFactory(DF);
  const v = name => DF.variable(name);
  const user = index => DF.namedNode(`${WSDBM}User${index * 37 % 1000}`);
  const product = index => DF.namedNode(`${WSDBM}Product${index * 13 % 250}`);
  const likes = DF.namedNode(`${WSDBM}likes`);
  const follows = DF.namedNode(`${WSDBM}follows`);

  start = performance.now();
  const document = await documentModule.openCottasDocument(file, DF, { backend });
  report('openCottasDocument', performance.now() - start);

  start = performance.now();
  await document.countPattern(user(999), v('p'), v('o'));
  report('countPattern, bound subject, cold', performance.now() - start);
  await repeat('countPattern, bound subject, warm', async index =>
    (await document.countPattern(user(index), v('p'), v('o'))).totalCount);
  await repeat('searchBindings, bound subject, limit 100, warm', async index =>
    (await document.searchBindings(BF, user(index), v('p'), v('o'), undefined, { offset: 0, limit: 100 }))
      .bindings.length);
  start = performance.now();
  await document.searchBindings(BF, v('s'), likes, v('o'), undefined, { offset: 0, limit: 100 });
  report('searchBindings(?s, likes, ?o), limit 100, cold', performance.now() - start);
  await repeat('searchBindings(?s, likes, ?o), limit 100, warm', async() =>
    (await document.searchBindings(BF, v('s'), likes, v('o'), undefined, { offset: 0, limit: 100 }))
      .bindings.length);
  await repeat('searchBindings(?s, ?p, <Product i>), limit 100, warm', async index =>
    (await document.searchBindings(BF, v('s'), v('p'), product(index), undefined, { offset: 0, limit: 100 }))
      .bindings.length);
  const graph = DF.defaultGraph();
  await repeat('openJoin, 2-pattern path from one user, read all', async index => drain(await document.openJoin(BF, [
    { subject: user(index), predicate: follows, object: v('f'), graph },
    { subject: v('f'), predicate: likes, object: v('p'), graph },
  ])));
  const rows = Array.from({ length: 256 }, (_, index) => new Map([[ 'f', user(index * 7) ]]));
  await repeat('openBoundJoin, 256 rows x (?f likes ?p), read all', async() => drain(await document.openBoundJoin(
    BF,
    [{ subject: v('f'), predicate: likes, object: v('p'), graph }],
    rows,
  )));
  await repeat('countJoin, 2-pattern path from one user', async index => (await document.countJoin([
    { subject: user(index), predicate: follows, object: v('f'), graph },
    { subject: v('f'), predicate: likes, object: v('p'), graph },
  ])).totalCount);

  start = performance.now();
  const all = await document.searchBindings(BF, v('s'), v('p'), v('o'), undefined, { offset: 0, limit: 2 ** 31 });
  report('full scan ?s ?p ?o into RDF bindings, one call', performance.now() - start, { results: all.bindings.length });
  all.bindings.length = 0;

  // The engine pages the way CottasIterator does: from the buffer size, doubling up to 8192.
  start = performance.now();
  let scanned = 0;
  for (let limit = 128, offset = 0; ; limit = Math.min(limit * 2, 8192)) {
    const { bindings } = await document.searchBindings(BF, v('s'), v('p'), v('o'), undefined, { offset, limit });
    scanned += bindings.length;
    offset += bindings.length;
    if (bindings.length < limit) {
      break;
    }
  }
  report('full scan ?s ?p ?o into RDF bindings, paged', performance.now() - start, { results: scanned });
  await document.close();
  report('peak RSS (MB)', process.resourceUsage().maxRSS / 1024);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
