import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BindingsFactory } from '@comunica/utils-bindings-factory';
import { DuckDBInstance } from '@duckdb/node-api';
import type * as RDF from '@rdfjs/types';
import { DataFactory } from 'rdf-data-factory';
import type { ICottasCursor, ICottasJoinPattern } from '../../lib/CottasDocument';
import { openCottasDocument } from '../../lib/CottasDocument';
import { ChunkCache } from '../../lib/native/ChunkCache';
import type { NativeCottasDocument } from '../../lib/native/NativeCottasDocument';
import { PatternMatcher } from '../../lib/native/PatternMatcher';
import type { SortedIndex } from '../../lib/native/SortedIndex';
import { MissingChunk } from '../../lib/native/SortedIndex';
import type { ColumnChunk } from '../../lib/parquet/ColumnChunk';

const DF = new DataFactory<RDF.BaseQuad>();
const v = (name: string): RDF.Variable => DF.variable(name);
const iri = (value: string): RDF.NamedNode => DF.namedNode(value);

describe('PatternMatcher', () => {
  let directory: string;
  let document: NativeCottasDocument;
  let matcher: PatternMatcher;

  beforeAll(async() => {
    directory = await mkdtemp(join(tmpdir(), 'comunica-cottas-matcher-test-'));
    const path = join(directory, 'data.cottas');
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    await connection.run(`CREATE TABLE data AS SELECT * FROM (VALUES ('<urn:a>', '<urn:type>', '<urn:T>'),
      ('<urn:b>', '<urn:type>', '<urn:T>'), ('<urn:a>', '<urn:name>', '"a"')) t(s, p, o)`);
    for (const [ suffix, order ] of [[ '', 's, p, o' ], [ '.posg', 'p, o, s' ], [ '.ospg', 'o, s, p' ]]) {
      await connection.run(`COPY (SELECT * FROM data ORDER BY ${order})
        TO '${join(directory, `data${suffix}.cottas`)}' (FORMAT PARQUET)`);
    }
    connection.closeSync();
    instance.closeSync();
    document = <NativeCottasDocument> await openCottasDocument(path, DF, {
      backend: 'native',
      cache: new ChunkCache<ColumnChunk>(1024 * 1024),
    });
    matcher = (<any> document).matcher;
  });

  afterAll(async() => {
    await document.close();
    await rm(directory, { recursive: true });
  });

  /**
   * The order of the index a pattern is looked up in, with `bound` variables bound and `constrained` ones
   * pushed, preferring indexes led by constants on ties unless told otherwise.
   */
  function indexOrder(pattern: ICottasJoinPattern, bound: string[], constrained: string[] = [], prefer = true): string {
    const slotOf = new Map([ 's', 'p', 'o' ].map((name, slot) => [ name, slot ]));
    const constraints = new Map(constrained.map(name => [ slotOf.get(name)!, matcher.match(iri('urn:x')) ]));
    const boundSlots = new Set(bound.map(name => slotOf.get(name)!));
    return matcher.prepare(pattern, {}, slotOf, boundSlots, constraints, prefer)!.index.order.join('');
  }

  const pattern = (subject: RDF.Term, predicate: RDF.Term, object: RDF.Term): ICottasJoinPattern =>
    ({ subject, predicate, object, graph: DF.defaultGraph() });

  it('looks a bound subject up within the run of the constants, when every index is bound as far', () => {
    // Every index has all three components bound; only posg is led by the constants.
    expect(indexOrder(pattern(v('s'), iri('urn:type'), iri('urn:T')), [ 's' ])).toBe('pos');
    // Unless asked to, the first index stays.
    expect(indexOrder(pattern(v('s'), iri('urn:type'), iri('urn:T')), [ 's' ], [], false)).toBe('spo');
  });

  it('prefers the longest bound prefix over constants leading', () => {
    // The subject-first index is bound for s and p, the predicate-first one only for p.
    expect(indexOrder(pattern(v('s'), iri('urn:type'), v('o')), [ 's' ])).toBe('spo');
  });

  it('does not count values pushed by bindings as constants', () => {
    // All three components are bound in every index, none by a constant of the pattern.
    expect(indexOrder(pattern(v('s'), v('p'), v('o')), [ 's' ], [ 'p', 'o' ])).toBe('spo');
    // A constant predicate alone leaves two components open, so it does not decide the tie.
    expect(indexOrder(pattern(v('s'), iri('urn:type'), v('o')), [ 's' ], [ 'o' ])).toBe('spo');
    // A constant predicate and object leave one, the subject, which is looked up within their run.
    expect(indexOrder(pattern(v('s'), iri('urn:type'), iri('urn:T')), [], [ 's' ])).toBe('pos');
  });

  describe('in a join', () => {
    let spread: NativeCottasDocument;
    let cache: ChunkCache<ColumnChunk>;

    beforeAll(async() => {
      // 30,000 subjects over 15 row groups of spog: each has a type, one in 30 a rare property.
      const path = join(directory, 'spread.cottas');
      const instance = await DuckDBInstance.create(':memory:');
      const connection = await instance.connect();
      await connection.run(`CREATE TABLE spread AS SELECT * FROM (
          SELECT '<urn:s' || lpad(i::VARCHAR, 5, '0') || '>' AS s, '<urn:type>' AS p, '<urn:T' || (i % 300) || '>' AS o
          FROM range(30000) r(i)
          UNION ALL SELECT '<urn:s' || lpad(i::VARCHAR, 5, '0') || '>', '<urn:rare>', '<urn:R>' FROM range(30000) r(i)
          WHERE i % 30 = 0)`);
      await connection.run(`COPY (SELECT * FROM spread ORDER BY s, p, o) TO '${path}' (FORMAT PARQUET, ROW_GROUP_SIZE 2048)`);
      await connection.run(`COPY (SELECT * FROM spread ORDER BY p, o, s)
        TO '${join(directory, 'spread.posg.cottas')}' (FORMAT PARQUET, ROW_GROUP_SIZE 2048)`);
      connection.closeSync();
      instance.closeSync();
      cache = new ChunkCache<ColumnChunk>(256 * 1024 * 1024);
      spread = <NativeCottasDocument> await openCottasDocument(path, DF, { backend: 'native', cache });
    });

    afterAll(async() => {
      await spread.close();
    });

    // The 1,000 subjects with the rare property are spread over every row group of spog; the 100 of
    // type T30 among them form one run of posg.
    const patterns = [
      pattern(v('s'), iri('urn:rare'), iri('urn:R')),
      pattern(v('s'), iri('urn:type'), iri('urn:T30')),
    ];

    /** The joined subjects, and the index orders the second pattern was looked up in. */
    async function evaluate(): Promise<{ subjects: string[]; orders: Set<string> }> {
      const lookups = jest.spyOn(PatternMatcher.prototype, 'tryRanges');
      const cursor: ICottasCursor<RDF.Bindings> = await spread.openJoin(new BindingsFactory(DF), patterns);
      const subjects: string[] = [];
      for (let batch = await cursor.read(500); batch.length > 0; batch = await cursor.read(500)) {
        subjects.push(...batch.map(bindings => bindings.get(v('s'))!.value));
      }
      await cursor.close();
      const orders = new Set(lookups.mock.calls
        .filter(([ prepared ]) => prepared.outputs.length === 0)
        .map(([ prepared ]) => prepared.index.order.join('')));
      lookups.mockRestore();
      return { subjects: subjects.sort(), orders };
    }

    it('looks the step up in the run of its constants while its values would decode more', async() => {
      const cold = await evaluate();
      expect(cold.subjects).toHaveLength(100);
      expect(cold.orders).toEqual(new Set([ 'pos' ]));
    });

    it('counts a pattern with pushed values in the run of its constants while they would decode more', async() => {
      const cold = <NativeCottasDocument> await openCottasDocument(join(directory, 'spread.cottas'), DF, {
        backend: 'native',
        cache: new ChunkCache<ColumnChunk>(256 * 1024 * 1024),
      });
      const spog: SortedIndex = (<any> cold).matcher.indexes
        .find(({ index }: { index: SortedIndex }) => index.order.join('') === 'spo').index;
      // The subjects with the rare property, spread over every row group of spog.
      const rows = Array.from({ length: 1000 }, (_, index) =>
        new Map([[ 's', iri(`urn:s${String(index * 30).padStart(5, '0')}`) ]]));
      // Cold, and again once the run of the constants is cached.
      for (let round = 0; round < 2; round++) {
        const lookups = jest.spyOn(PatternMatcher.prototype, 'tryRanges');
        const cursor = await cold.openFilterJoin(new BindingsFactory(DF), [ patterns[1] ], rows);
        const subjects: string[] = [];
        for (let batch = await cursor.read(500); batch.length > 0; batch = await cursor.read(500)) {
          subjects.push(...batch.map(bindings => bindings.get(v('s'))!.value));
        }
        await cursor.close();
        const found = new Set(lookups.mock.calls
          .filter((_call, call) => !(lookups.mock.results[call].value instanceof MissingChunk))
          .map(([ prepared ]) => prepared.index.order.join('')));
        lookups.mockRestore();
        expect(subjects).toHaveLength(100);
        // Planning counts the pattern, and the lookup reads it, in posg, decoding nothing of spog.
        expect(found).toEqual(new Set([ 'pos' ]));
        expect([ ...spog.file.meta.rowGroups.keys() ].some(group => spog.isCached(group, 's'))).toBe(false);
      }
      await cold.close();
    });

    it('keeps the planned index once everything is cached', async() => {
      const index = (<any> spread).matcher.indexes;
      for (const { index: sorted } of index) {
        for (const group of sorted.file.meta.rowGroups.keys()) {
          for (const column of sorted.order) {
            await sorted.load(group, column);
          }
        }
      }
      const warm = await evaluate();
      expect(warm.orders).toEqual(new Set([ 'spo' ]));
      expect(warm.subjects).toEqual((await evaluate()).subjects);
    });
  });
});
