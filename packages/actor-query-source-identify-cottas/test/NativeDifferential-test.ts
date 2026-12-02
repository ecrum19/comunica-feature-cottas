import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BindingsFactory } from '@comunica/utils-bindings-factory';
import { DuckDBInstance } from '@duckdb/node-api';
import type * as RDF from '@rdfjs/types';
import { DataFactory } from 'rdf-data-factory';
import type {
  CottasBoundRow,
  CottasDocument,
  ICottasCursor,
  ICottasGraphOptions,
  ICottasJoinPattern,
} from '../lib/CottasDocument';
import { openCottasDocument } from '../lib/CottasDocument';
import { CottasTermCodec } from '../lib/CottasTerms';

const DF = new DataFactory<RDF.BaseQuad>();
const BF = new BindingsFactory(DF);
/**
 * How many random cases each test draws. CI runs the default; set `COTTAS_DIFFERENTIAL_SEEDS` to
 * run more locally.
 */
const CASES = Number(process.env.COTTAS_DIFFERENTIAL_SEEDS ?? 200);
/** Each test's time limit grows with the number of cases it draws. */
const TIMEOUT = 20_000 + CASES * 400;
const XSD = 'http://www.w3.org/2001/XMLSchema#';

/** A seeded generator (mulberry32), so that a failing case can be reproduced. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = Math.trunc(state + 0x6D2B79F5) % 4_294_967_296;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Stored values for each position. Every term has odd spellings next to plain ones: literals with
 * and without `xsd:string`, language tags in several cases, astral and control characters raw and
 * escaped. Subjects reappear as objects, so patterns join.
 */
function vocabulary(): { s: string[]; p: string[]; o: string[]; g: (string | null)[] } {
  const subjects = [
    ...Array.from({ length: 60 }, (_, index) => `<urn:s${index}>`),
    ...Array.from({ length: 6 }, (_, index) => `_:b${index}`),
    '<urn:s\u{1F600}>',
    '<urn:s\\U0001f600>',
    '<urn:>',
  ];
  return {
    s: subjects,
    p: [ '<urn:p0>', '<urn:p1>', '<urn:p2>', '<urn:p3>', '<urn:knows>' ],
    o: [
      ...subjects,
      '"plain"',
      `"plain"^^<${XSD}string>`,
      '"hi"@en',
      '"hi"@EN',
      '"hi"@en-gb',
      '"HI"@en',
      '"hi"',
      '"a \u{1F600}"',
      '"a \\U0001f600"',
      `"x${String.fromCodePoint(1)}"`,
      '"x\\u0001"',
      `"42"^^<${XSD}integer>`,
      '"line\\n\\"quote"',
      ...Array.from({ length: 20 }, (_, index) => `"v${index}"`),
    ],
    g: [ null, null, null, '<urn:g0>', '<urn:g1>', '_:gb' ],
  };
}

describe('the native backend, compared with DuckDB', () => {
  let directory: string;
  let duckdb: CottasDocument;
  let native: CottasDocument;
  let rows: (string | null)[][];
  const codec = new CottasTermCodec(DF, 'differential');

  beforeAll(async() => {
    directory = await mkdtemp(join(tmpdir(), 'comunica-cottas-differential-test-'));
    const next = generator(1);
    const words = vocabulary();
    const pick = <T>(values: T[]): T => values[Math.floor(next() * values.length)];
    // Enough rows for DuckDB to write several row groups of 2048 rows.
    const quads = new Set<string>();
    rows = [];
    while (rows.length < 5000) {
      const row = [ pick(words.s), pick(words.p), next() < 0.4 ? pick(words.s) : pick(words.o), pick(words.g) ];
      const key = JSON.stringify(row);
      if (!quads.has(key)) {
        quads.add(key);
        rows.push(row);
      }
    }
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    await connection.run('CREATE TABLE data (s VARCHAR, p VARCHAR, o VARCHAR, g VARCHAR)');
    const appender = await connection.createAppender('data');
    for (const [ s, p, o, g ] of rows) {
      appender.appendVarchar(s!);
      appender.appendVarchar(p!);
      appender.appendVarchar(o!);
      if (g === null) {
        appender.appendNull();
      } else {
        appender.appendVarchar(g);
      }
      appender.endRow();
    }
    appender.closeSync();
    for (const [ suffix, order ] of [[ '', 's, p, o' ], [ '.posg', 'p, o, s' ], [ '.ospg', 'o, s, p' ]]) {
      await connection.run(`COPY (SELECT * FROM data ORDER BY ${order}, g) TO '${join(directory, `data${suffix}.cottas`)}'
        (FORMAT PARQUET, ROW_GROUP_SIZE 2048, KV_METADATA { index: '${order.replaceAll(', ', '')}g' })`);
    }
    connection.closeSync();
    instance.closeSync();
    duckdb = await openCottasDocument(join(directory, 'data.cottas'), DF, { backend: 'duckdb' });
    native = await openCottasDocument(join(directory, 'data.cottas'), DF, { backend: 'native' });
  });

  afterAll(async() => {
    await duckdb.close();
    await native.close();
    await rm(directory, { recursive: true });
  });

  /** A value of the dataset as an RDF term, or a term the dataset does not hold. */
  function termFrom(next: () => number, position: number): RDF.Term {
    if (next() < 0.15) {
      return [ DF.namedNode('urn:absent'), DF.literal('absent', 'en'), DF.blankNode('absent') ][Math.floor(next() * 3)];
    }
    // Draw from any position now and then, so a constant may sit where its value never occurs.
    const source = rows[Math.floor(next() * rows.length)][next() < 0.8 ? position : Math.floor(next() * 3)];
    return source === null ? DF.namedNode('urn:g0') : codec.parseTerms([ source ]).get(source)!;
  }

  /** A random pattern over the variables `?v0` to `?v{variables - 1}`. */
  function randomPattern(next: () => number, variables: number, graphs = true): ICottasJoinPattern {
    const variable = (): RDF.Variable => DF.variable(`v${Math.floor(next() * variables)}`);
    const position = (index: number): RDF.Term => next() < 0.55 ? variable() : termFrom(next, index);
    const graph = (): RDF.Term => {
      const choice = next();
      if (!graphs || choice < 0.5) {
        return DF.defaultGraph();
      }
      return choice < 0.75 ? variable() : termFrom(next, 3);
    };
    return { subject: position(0), predicate: position(1), object: position(2), graph: graph() };
  }

  const describeBindings = (bindings: RDF.Bindings): string => [ ...bindings ]
    .map(([ variable, term ]) => `${variable.value}=${term.termType}:${term.value}:${
      term.termType === 'Literal' ? `${term.language}:${term.datatype.value}` : ''}`)
    .sort()
    .join(' ');
  const drain = async<T>(cursor: ICottasCursor<T>, page: number): Promise<T[]> => {
    const all: T[] = [];
    for (let batch = await cursor.read(page); batch.length > 0; batch = await cursor.read(page)) {
      all.push(...batch);
    }
    await cursor.close();
    return all;
  };

  it('agrees on the counts and pages of random triple patterns', async() => {
    const next = generator(2);
    for (let index = 0; index < CASES * 2.5; index++) {
      const { subject, predicate, object, graph } = randomPattern(next, 3);
      const options: ICottasGraphOptions = { unionDefaultGraph: next() < 0.3 };
      const label = `case ${index}: ${[ subject, predicate, object, graph ].map(term => term.value).join(' ')}`;
      expect([ label, await native.countPattern(subject, predicate, object, graph, options) ])
        .toEqual([ label, await duckdb.countPattern(subject, predicate, object, graph, options) ]);
      for (const offset of [ 0, 3 ]) {
        for (const limit of [ 1, 1000 ]) {
          const page = { ...options, offset, limit };
          const [ left, right ] = await Promise.all([ native, duckdb ].map(async document => (await document
            .searchBindings(BF, subject, predicate, object, graph, page)).bindings.map(describeBindings)));
          // Both backends answer a pattern from the same index file, in file order.
          expect([ label, offset, limit, left ]).toEqual([ label, offset, limit, right ]);
        }
      }
    }
  }, TIMEOUT);

  it('agrees on the solutions and counts of random basic graph patterns', async() => {
    const next = generator(3);
    for (let index = 0; index < CASES; index++) {
      const patterns = Array.from({ length: 2 + Math.floor(next() * 3) }, () => randomPattern(next, 4));
      const options: ICottasGraphOptions = { unionDefaultGraph: next() < 0.3 };
      const label = `case ${index}`;
      const expected = (await drain(await duckdb.openJoin(BF, patterns, options), 997)).map(describeBindings).sort();
      const actual = (await drain(await native.openJoin(BF, patterns, options), 1 + Math.floor(next() * 500)))
        .map(describeBindings).sort();
      expect([ label, actual.length, actual ]).toEqual([ label, expected.length, expected ]);
      // An exact count is the number of solutions; an estimate is positive.
      const count = await native.countJoin(patterns, options);
      expect([ label, count.hasExactCount ? count.totalCount : Math.sign(count.totalCount) ])
        .toEqual([ label, count.hasExactCount ? expected.length : 1 ]);
    }
  }, TIMEOUT);

  it('agrees on bound and filtered joins with random blocks of rows', async() => {
    const next = generator(4);
    for (let index = 0; index < CASES; index++) {
      const patterns = Array.from({ length: 1 + Math.floor(next() * 3) }, () => randomPattern(next, 3));
      const options: ICottasGraphOptions = { unionDefaultGraph: next() < 0.3 };
      const variables = [ 'v0', 'v1', 'v2', 'unrelated' ];
      const block: CottasBoundRow[] = Array.from({ length: 1 + Math.floor(next() * 300) }, () => {
        const row: CottasBoundRow = new Map();
        for (const [ position, variable ] of variables.entries()) {
          if (next() < 0.4) {
            row.set(variable, termFrom(next, position % 3));
          }
        }
        return row;
      });
      const label = `case ${index}`;
      const tagged = (solutions: { row: number; bindings: RDF.Bindings }[]): string[] =>
        solutions.map(({ row, bindings }) => `${row}: ${describeBindings(bindings)}`).sort();
      expect([ label, tagged(await drain(await native.openBoundJoin(BF, patterns, block, options), 113)) ])
        .toEqual([ label, tagged(await drain(await duckdb.openBoundJoin(BF, patterns, block, options), 997)) ]);
      const filtered = async(document: CottasDocument): Promise<string[]> =>
        (await drain(await document.openFilterJoin(BF, patterns, block, options), 97)).map(describeBindings).sort();
      expect([ label, await filtered(native) ]).toEqual([ label, await filtered(duckdb) ]);
    }
  }, TIMEOUT);
});
