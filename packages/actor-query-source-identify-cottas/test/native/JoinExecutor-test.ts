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
import { JoinExecutor } from '../../lib/native/JoinExecutor';
import { planJoin } from '../../lib/native/JoinPlanner';
import type { NativeCottasDocument } from '../../lib/native/NativeCottasDocument';
import { PatternMatcher } from '../../lib/native/PatternMatcher';
import type { ColumnChunk } from '../../lib/parquet/ColumnChunk';

const DF = new DataFactory<RDF.BaseQuad>();
const BF = new BindingsFactory(DF);
const v = (name: string): RDF.Variable => DF.variable(name);
const iri = (value: string): RDF.NamedNode => DF.namedNode(value);
function patternOf(subject: RDF.Term, predicate: RDF.Term, object: RDF.Term, graph: RDF.Term = DF.defaultGraph()):
ICottasJoinPattern {
  return { subject, predicate, object, graph };
}

async function drain<T>(cursor: ICottasCursor<T>, page = 500): Promise<T[]> {
  const all: T[] = [];
  for (let batch = await cursor.read(page); batch.length > 0; batch = await cursor.read(page)) {
    all.push(...batch);
  }
  await cursor.close();
  return all;
}

describe('JoinExecutor', () => {
  let directory: string;
  /** Only an spo file: a join on an object can not be looked up, and is hashed. */
  let starPath: string;
  /** The same data with an object-first sibling. */
  let indexedPath: string;
  /** The same data in random order. */
  let shuffledPath: string;
  let languagesPath: string;
  /** One subject with two spellings of one literal. */
  let spellingsPath: string;
  let quadsPath: string;
  let nullsPath: string;

  beforeAll(async() => {
    directory = await mkdtemp(join(tmpdir(), 'comunica-cottas-join-test-'));
    starPath = join(directory, 'star.cottas');
    quadsPath = join(directory, 'quads.cottas');
    nullsPath = join(directory, 'nulls.cottas');
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    // 3000 people who each know three others and like one of 10 things.
    await connection.run(`COPY (SELECT * FROM (
        SELECT '<urn:person' || i || '>' AS s, '<urn:knows>' AS p, '<urn:person' || ((i * 7 + k) % 3000) || '>' AS o
        FROM range(3000) r(i), range(3) q(k)
        UNION ALL SELECT '<urn:person' || i || '>', '<urn:likes>', '<urn:thing' || (i % 10) || '>' FROM range(3000) r(i)
      ) ORDER BY s, p, o) TO '${starPath}' (FORMAT PARQUET)`);
    shuffledPath = join(directory, 'shuffled.cottas');
    await connection.run(`SELECT setseed(0.25)`);
    await connection.run(`COPY (SELECT * FROM read_parquet('${starPath}') ORDER BY random())
      TO '${shuffledPath}' (FORMAT PARQUET)`);
    spellingsPath = join(directory, 'spellings.cottas');
    await connection.run(`COPY (SELECT * FROM (VALUES ('<urn:x>', '<urn:p>', '"plain"'),
      ('<urn:x>', '<urn:p>', '"plain"^^<http://www.w3.org/2001/XMLSchema#string>')) t(s, p, o))
      TO '${spellingsPath}' (FORMAT PARQUET)`);
    languagesPath = join(directory, 'languages.cottas');
    await connection.run(`COPY (SELECT * FROM (VALUES ('<urn:a>', '<urn:p>', '"hi"@EN'), ('<urn:b>', '<urn:p>', '"hi"@fr'),
      ('<urn:c>', '<urn:p>', '"ho"@en'), ('<urn:d>', '<urn:p>', '"HI"@en')) t(s, p, o)) TO '${languagesPath}' (FORMAT PARQUET)`);
    indexedPath = join(directory, 'indexed.cottas');
    await connection.run(`COPY (SELECT * FROM read_parquet('${starPath}')) TO '${indexedPath}' (FORMAT PARQUET)`);
    await connection.run(`COPY (SELECT * FROM read_parquet('${starPath}') ORDER BY o, s, p)
      TO '${join(directory, 'indexed.ospg.cottas')}' (FORMAT PARQUET)`);
    await connection.run(`COPY (SELECT * FROM (VALUES
        ('<urn:a>', '<urn:p>', '<urn:a>', NULL),
        ('<urn:a>', '<urn:p>', '<urn:b>', '<urn:g>'),
        ('<urn:b>', '<urn:q>', '<urn:g>', NULL)
      ) t(s, p, o, g) ORDER BY s, p, o) TO '${quadsPath}' (FORMAT PARQUET)`);
    await connection.run(`COPY (SELECT * FROM (VALUES ('<urn:a>', '<urn:p>', '<urn:b>'), (NULL, '<urn:p>', '<urn:a>'))
      t(s, p, o)) TO '${nullsPath}' (FORMAT PARQUET)`);
    connection.closeSync();
    instance.closeSync();
  });

  afterAll(async() => {
    await rm(directory, { recursive: true });
  });

  async function open(path: string, cache = new ChunkCache<ColumnChunk>(64 * 1024 * 1024)):
  Promise<NativeCottasDocument> {
    return <NativeCottasDocument> await openCottasDocument(path, DF, { backend: 'native', cache });
  }

  async function executor(document: NativeCottasDocument, patterns: ICottasJoinPattern[]): Promise<JoinExecutor> {
    const matcher: PatternMatcher = (<any> document).matcher;
    const slotOf = new Map<string, number>();
    for (const pattern of patterns) {
      for (const term of [ pattern.subject, pattern.predicate, pattern.object, pattern.graph ]) {
        if (term.termType === 'Variable' && !slotOf.has(term.value)) {
          slotOf.set(term.value, slotOf.size);
        }
      }
    }
    return new JoinExecutor(matcher, (await planJoin(matcher, patterns, {}, slotOf))!, slotOf.size);
  }

  const friendsOfFriends = [
    patternOf(v('a'), iri('urn:knows'), v('b')),
    patternOf(v('b'), iri('urn:knows'), v('c')),
  ];

  it('counts exactly within its budget, and estimates beyond it', async() => {
    const document = await open(starPath);
    await expect((await executor(document, friendsOfFriends)).count(100_000))
      .resolves.toEqual({ count: 27_000, exact: true });
    const estimate = await (await executor(document, friendsOfFriends)).count(2000);
    expect(estimate.exact).toBe(false);
    expect(estimate.count).toBeGreaterThan(20_000);
    expect(estimate.count).toBeLessThan(35_000);
    // A budget smaller than one batch estimates from the rows seen so far.
    const early = await (await executor(document, friendsOfFriends)).count(10);
    expect(early.exact).toBe(false);
    expect(early.count).toBeGreaterThan(0);
    await expect(document.countJoin(friendsOfFriends)).resolves.toEqual({ totalCount: 27_000, hasExactCount: true });
    await document.close();
  });

  it('opens a join together with its count, evaluating it once', async() => {
    const document = await open(starPath);
    const separate = await drain(await document.openJoin(BF, friendsOfFriends));
    const run = jest.spyOn(JoinExecutor.prototype, 'solutions');
    const { cursor, count } = await document.openCountedJoin(BF, friendsOfFriends);
    await expect(count).resolves.toEqual({ totalCount: 27_000, hasExactCount: true });
    const together = await drain(cursor, 1000);
    expect(run).toHaveBeenCalledTimes(1);
    run.mockRestore();
    const text = (bindings: RDF.Bindings): string => [ ...bindings ]
      .map(([ variable, term ]) => `${variable.value}=${term.value}`).sort().join(' ');
    expect(together.map(text).sort()).toEqual(separate.map(text).sort());
    await document.close();
  });

  it('estimates the count of a counted join beyond its budget, and still returns every solution', async() => {
    const document = await open(starPath);
    // Within the budget of work, but with more solutions than it allows.
    const many = await document.openCountedJoin(BF, friendsOfFriends, {}, 10_000);
    const estimate = await many.count;
    expect(estimate.hasExactCount).toBe(false);
    expect(estimate.totalCount).toBeGreaterThan(20_000);
    expect(estimate.totalCount).toBeLessThan(35_000);
    await expect(drain(many.cursor)).resolves.toHaveLength(27_000);
    // Beyond the budget of work before the first solution.
    const busy = await document.openCountedJoin(BF, friendsOfFriends, {}, 10);
    await expect(busy.count).resolves.toMatchObject({ hasExactCount: false });
    await expect(drain(busy.cursor)).resolves.toHaveLength(27_000);
    await document.close();
  });

  it('reports a counted join closed before its count is known as estimated', async() => {
    const document = await open(starPath);
    const { cursor, count } = await document.openCountedJoin(BF, friendsOfFriends);
    await cursor.close();
    await expect(count).resolves.toMatchObject({ hasExactCount: false });
    await expect(cursor.read(10)).resolves.toEqual([]);
    await document.close();
  });

  it('opens a counted join that has no solutions, or can have none', async() => {
    const document = await open(starPath);
    // A graph this file has no column for.
    for (const graph of [ DF.defaultGraph(), iri('urn:g') ]) {
      const { cursor, count } = await document
        .openCountedJoin(BF, [ patternOf(v('a'), iri('urn:missing'), v('b'), graph) ]);
      await expect(count).resolves.toEqual({ totalCount: 0, hasExactCount: true });
      await expect(drain(cursor)).resolves.toEqual([]);
    }
    await document.close();
  });

  it('fails the count and the cursor of a counted join whose evaluation fails', async() => {
    const document = await open(nullsPath);
    const { cursor, count } = await document.openCountedJoin(BF, [ patternOf(v('s'), iri('urn:p'), v('o')) ]);
    await expect(count).rejects.toThrow('has a non-string or null');
    await expect(cursor.read(10)).rejects.toThrow('has a non-string or null');
    await cursor.close();
    await document.close();
  });

  it('hashes a step whose bound variables lead no index, once', async() => {
    const document = await open(starPath);
    // Who knows someone that likes thing 3: the second pattern binds only an object, and only spo exists.
    const patterns = [
      patternOf(v('a'), iri('urn:likes'), iri('urn:thing3')),
      patternOf(v('b'), iri('urn:knows'), v('a')),
    ];
    const lookups = jest.spyOn(PatternMatcher.prototype, 'tryRanges');
    const solutions = await drain(await document.openJoin(BF, patterns));
    expect(solutions).toHaveLength(900);
    // Planning counts both patterns once, then the first is looked up once and the second hashed once.
    expect(lookups.mock.calls.length).toBeLessThanOrEqual(8);
    await expect(document.countJoin(patterns)).resolves.toEqual({ totalCount: 900, hasExactCount: true });
    lookups.mockRestore();
    await document.close();
  });

  it('looks a step up by one bound variable and checks another per row', async() => {
    const document = await open(starPath);
    // The second pattern binds ?b too, but only ?a leads its index.
    const patterns = [ patternOf(v('a'), iri('urn:likes'), v('b')), patternOf(v('a'), v('p'), v('b')) ];
    for (let run = 0; run < 2; run++) {
      const solutions = await drain(await document.openJoin(BF, patterns));
      expect(solutions).toHaveLength(3000);
      expect(solutions.every(bindings => bindings.get(v('p'))!.value === 'urn:likes')).toBe(true);
    }
    await document.close();
  });

  it('hashes the runs of an unsorted file, filtering them', async() => {
    const document = await open(shuffledPath);
    const patterns = [
      patternOf(v('a'), iri('urn:likes'), iri('urn:thing3')),
      patternOf(v('b'), iri('urn:knows'), v('a')),
    ];
    await expect(drain(await document.openJoin(BF, patterns))).resolves.toHaveLength(900);
    // A cross product: the second pattern is evaluated once, by a scan its constant can not narrow.
    const product = [
      patternOf(iri('urn:person1'), iri('urn:likes'), v('t')),
      patternOf(iri('urn:person2'), iri('urn:knows'), v('f')),
    ];
    await expect(drain(await document.openJoin(BF, product))).resolves.toHaveLength(3);
    // A synchronous lookup scans no row group this large.
    await document.searchBindings(BF, iri('urn:person1'), v('p'), v('o'), undefined, { offset: 0, limit: 10 });
    expect(document.searchBindingsSynchronous(BF, iri('urn:person1'), v('p'), v('o'), DF.defaultGraph(), {}))
      .toBeUndefined();
    await document.close();
    // It filters the rows of a small one it could not search.
    const unsorted = await open(nullsPath);
    await unsorted.searchBindings(BF, iri('urn:a'), v('p'), v('o'), undefined, { offset: 0, limit: 10 });
    expect(unsorted.searchBindingsSynchronous(BF, iri('urn:a'), v('p'), v('o'), DF.defaultGraph(), {}))
      .toHaveLength(1);
    await unsorted.close();
  });

  it('matches a bound graph only against named graphs', async() => {
    const document = await open(quadsPath);
    const patterns = [
      patternOf(v('s'), iri('urn:q'), v('g')),
      patternOf(v('x'), iri('urn:p'), v('y'), v('g')),
    ];
    const solutions = await drain(await document.openJoin(BF, patterns, { unionDefaultGraph: true }));
    expect(solutions.map(bindings => bindings.get(v('y'))!.value)).toEqual([ 'urn:b' ]);
    // Looked up by subject, the bound graph is checked on each row: a default graph row fails it.
    const looked = [
      patternOf(v('s'), iri('urn:p'), iri('urn:b'), v('g')),
      patternOf(v('s'), v('p'), v('y'), v('g')),
    ];
    const rows = await drain(await document.openJoin(BF, looked, { unionDefaultGraph: true }));
    expect(rows.map(bindings => bindings.get(v('y'))!.value)).toEqual([ 'urn:b' ]);
    await document.close();
  });

  it('filters by language-tagged literals whatever the case of their tag', async() => {
    const document = await open(languagesPath);
    const solutions = await drain(await document.openFilterJoin(BF, [ patternOf(v('s'), iri('urn:p'), v('o')) ], [
      new Map<string, RDF.Term>([[ 's', iri('urn:a') ], [ 'o', DF.literal('hi', 'en') ]]),
      new Map<string, RDF.Term>([[ 's', iri('urn:b') ], [ 'o', DF.literal('hi', 'en') ]]),
    ]));
    expect(solutions.map(bindings => bindings.get(v('s'))!.value)).toEqual([ 'urn:a' ]);
    // The tag is compared case-insensitively, the lexical form exactly, also between rows of a group.
    const bound = await drain(await document.openBoundJoin(BF, [ patternOf(v('s'), iri('urn:p'), v('o')) ], [
      new Map<string, RDF.Term>([[ 'o', DF.literal('hi', 'en') ]]),
      new Map<string, RDF.Term>([[ 'o', DF.literal('HI', 'en') ]]),
    ]));
    expect(bound.map(({ row, bindings }) => `${row} ${bindings.get(v('s'))!.value}`).sort())
      .toEqual([ '0 urn:a', '1 urn:d' ]);
    await document.close();
  });

  it('hashes on several variables at once', async() => {
    const document = await open(starPath);
    const reference = await openCottasDocument(starPath, DF, { backend: 'duckdb' });
    // Everyone sharing a predicate and object with person 1: the second step binds p and o, not s.
    const patterns = [
      patternOf(iri('urn:person1'), v('p'), v('o')),
      patternOf(v('x'), v('p'), v('o')),
    ];
    const expected = await drain(await reference.openJoin(BF, patterns));
    expect(expected.length).toBeGreaterThan(300);
    await expect(drain(await document.openJoin(BF, patterns))).resolves.toHaveLength(expected.length);
    await reference.close();
    await document.close();
  });

  it('looks patterns up synchronously once their data is loaded, and only small ones', async() => {
    const document = await open(starPath);
    const subject = (): RDF.Term[] => [ iri('urn:person1'), v('p'), v('o'), DF.defaultGraph() ];
    const lookUp = (terms: RDF.Term[], options = {}): RDF.Bindings[] | undefined =>
      document.searchBindingsSynchronous(BF, terms[0], terms[1], terms[2], terms[3], options);
    expect(lookUp(subject())).toBeUndefined();
    // Counting loads the subjects the lookup searches, but not the columns it reads.
    await document.countPattern(iri('urn:person1'), v('p'), v('o'));
    expect(lookUp(subject())).toBeUndefined();
    await document.searchBindings(BF, iri('urn:person1'), v('p'), v('o'), undefined, { offset: 0, limit: 10 });
    expect(lookUp(subject())).toHaveLength(4);
    expect(lookUp([ iri('urn:person1'), v('p'), v('o'), iri('urn:g') ])).toEqual([]);
    // Every row of the file is more than a lookup should produce at once.
    await document.searchBindings(BF, v('s'), v('p'), v('o'), undefined, { offset: 0, limit: 100_000 });
    expect(lookUp([ v('s'), v('p'), v('o'), DF.defaultGraph() ])).toBeUndefined();
    await document.close();
    expect(lookUp(subject())).toBeUndefined();
  });

  it('keeps every copy of a solution that several spellings produce in a filter join', async() => {
    const document = await open(spellingsPath);
    const patterns = [ patternOf(v('s'), v('p'), DF.literal('plain')) ];
    const solutions = await drain(await document.openFilterJoin(BF, patterns, [
      new Map([[ 's', iri('urn:x') ]]),
      new Map([[ 'p', iri('urn:p') ]]),
    ]));
    expect(solutions.map(bindings => bindings.get(v('s'))!.value)).toEqual([ 'urn:x', 'urn:x' ]);
    // A pattern that can not match in the file matches nothing for any group.
    const named = [ patternOf(v('s'), v('p'), DF.literal('plain'), iri('urn:g')) ];
    await expect(drain(await document.openFilterJoin(BF, named, [
      new Map([[ 's', iri('urn:x') ]]),
      new Map([[ 'p', iri('urn:p') ]]),
    ]))).resolves.toEqual([]);
    await document.close();
  });

  it('streams large hashed joins in batches', async() => {
    const document = await open(starPath);
    // Every pair of people liking the same thing, by way of a hash table on the thing.
    const patterns = [
      patternOf(v('a'), iri('urn:likes'), iri('urn:thing1')),
      patternOf(v('b'), iri('urn:likes'), v('t')),
      patternOf(v('a'), iri('urn:likes'), v('t')),
    ];
    await expect(drain(await document.openJoin(BF, patterns), 4000)).resolves.toHaveLength(300 * 300);
    await document.close();
  });

  it('stops in the middle of a batch when closed', async() => {
    const document = await open(starPath);
    const cursor = await document.openJoin(BF, friendsOfFriends);
    await expect(cursor.read(1500)).resolves.toHaveLength(1500);
    await cursor.close();
    await expect(cursor.read(10)).resolves.toEqual([]);
    const all = await executor(document, friendsOfFriends);
    const batches = all.solutions();
    await batches.next();
    all.close();
    await expect(batches.next()).resolves.toEqual({ done: true, value: undefined });
    await document.close();
  });

  it('lets two long joins take turns', async() => {
    const document = await open(starPath);
    const order: string[] = [];
    const run = async(name: string): Promise<void> => {
      const cursor = await document.openJoin(BF, [ ...friendsOfFriends, patternOf(v('c'), iri('urn:knows'), v('d')) ]);
      for (let batch = await cursor.read(10_000); batch.length > 0; batch = await cursor.read(10_000)) {
        order.push(name);
      }
    };
    await Promise.all([ run('first'), run('second') ]);
    // Neither join ran to completion before the other started.
    expect(order.indexOf('second')).toBeLessThan(order.lastIndexOf('first'));
    await document.close();
  });

  it('loads data a later step looks up in another index', async() => {
    const document = await open(indexedPath);
    // The second step looks up a bound object, in an index file no earlier step has read.
    const patterns = [
      patternOf(iri('urn:person1'), iri('urn:knows'), v('b')),
      patternOf(v('c'), iri('urn:knows'), v('b')),
    ];
    await expect(drain(await document.openJoin(BF, patterns))).resolves.toHaveLength(9);
    await document.close();
  });

  it('never joins on the default graph', async() => {
    const document = await open(quadsPath);
    // ?g is the default graph for the first row; it joins with nothing, not even another default graph.
    const patterns = [
      patternOf(v('s'), iri('urn:p'), v('o'), v('g')),
      patternOf(v('x'), iri('urn:q'), v('g')),
    ];
    const solutions = await drain(await document.openJoin(BF, patterns, { unionDefaultGraph: true }));
    expect(solutions.map(bindings => bindings.get(v('s'))!.value)).toEqual([ 'urn:a' ]);
    const repeated = [ patternOf(v('s'), iri('urn:p'), v('o'), v('s')) ];
    await expect(drain(await document.openJoin(BF, repeated, { unionDefaultGraph: true }))).resolves.toEqual([]);
    await document.close();
  });

  it('filters solutions whose graph is the default graph only by rows that leave it unbound', async() => {
    const document = await open(quadsPath);
    const spog = [ patternOf(v('s'), v('p'), v('o'), v('g')) ];
    const solutions = await drain(await document.openFilterJoin(BF, spog, [
      new Map([[ 'g', DF.namedNode('urn:g') ]]),
      new Map<string, RDF.Term>([[ 'o', DF.literal('hi', 'en') ], [ 's', DF.namedNode('urn:a') ]]),
    ], { unionDefaultGraph: true }));
    expect(solutions.map(bindings => bindings.get(v('o'))!.value)).toEqual([ 'urn:b' ]);
    await document.close();
  });

  it('reports a null in a column that must hold a term', async() => {
    const document = await open(nullsPath);
    await expect(drain(await document.openJoin(BF, [ patternOf(v('s'), v('p'), v('o')) ])))
      .rejects.toThrow('non-string or null \'s\'');
    const hashed = [
      patternOf(iri('urn:a'), v('p'), v('o')),
      patternOf(v('s'), v('p'), v('x')),
    ];
    await expect(drain(await document.openJoin(BF, hashed))).rejects.toThrow('non-string or null \'s\'');
    await document.close();
  });

  it('stops reading a bound join once closed', async() => {
    const document = await open(starPath);
    const cursor = await document.openBoundJoin(BF, friendsOfFriends, [ new Map([[ 'a', iri('urn:person1') ]]) ]);
    await cursor.close();
    await expect(cursor.read(10)).resolves.toEqual([]);
    await document.close();
  });

  it('forgets how to match terms once it has seen too many', async() => {
    const document = await open(quadsPath);
    const matcher: PatternMatcher = (<any> document).matcher;
    const match = matcher.match(iri('urn:first'));
    for (let index = 0; index < 65_536; index++) {
      matcher.match(iri(`urn:term${index}`));
    }
    expect(matcher.match(iri('urn:first'))).not.toBe(match);
    expect(matcher.match(iri('urn:first'))).toEqual(match);
    // A base direction tells two literals apart, and terms from older factories may not have one.
    expect(matcher.match(DF.literal('hi', { language: 'en', direction: 'ltr' })))
      .not.toEqual(matcher.match(DF.literal('hi', 'en')));
    const { direction, ...withoutDirection } = DF.literal('hi', 'en');
    expect(direction).toBe('');
    expect(matcher.match(<RDF.Literal> withoutDirection)).toEqual(matcher.match(DF.literal('hi', 'en')));
    await document.close();
  });
});
