import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { BindingsFactory } from '@comunica/utils-bindings-factory';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import type * as RDF from '@rdfjs/types';
import { DataFactory } from 'rdf-data-factory';
import { CardinalityCache } from '../lib/CardinalityCache';
import type {
  CottasBoundRow,
  CottasDocument,
  ICottasCursor,
  ICottasGraphOptions,
  ICottasJoinPattern,
  CottasBackend,
} from '../lib/CottasDocument';
import { openCottasDocument } from '../lib/CottasDocument';
import { ChunkCache } from '../lib/native/ChunkCache';
import { MissingChunk, SortedIndex } from '../lib/native/SortedIndex';
import type { IColumnChunkData } from '../lib/parquet/PageDecoder';
import { ParquetFile } from '../lib/parquet/ParquetFile';

const DF = new DataFactory<RDF.BaseQuad>();
const BF = new BindingsFactory(DF);
const FIXTURE = resolve(__dirname, 'fixtures/example.cottas');
const BACKENDS: CottasBackend[] = [ 'duckdb', 'native' ];

describe('CottasDocument', () => {
  let temporaryDirectory: string;
  let triplePath: string;
  let quadPath: string;
  let invalidSchemaPath: string;
  let extraColumnPath: string;
  let invalidTypePath: string;
  let invalidTermPath: string;
  let nullTermPath: string;
  let encodingsPath: string;
  let indexedPath: string;
  let chainPath: string;

  beforeAll(async() => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), 'comunica-cottas-test-'));
    triplePath = join(temporaryDirectory, 'triples.cottas');
    quadPath = join(temporaryDirectory, 'quads.cottas');
    invalidSchemaPath = join(temporaryDirectory, 'invalid-schema.cottas');
    extraColumnPath = join(temporaryDirectory, 'extra-column.cottas');
    invalidTypePath = join(temporaryDirectory, 'invalid-type.cottas');
    invalidTermPath = join(temporaryDirectory, 'invalid-term.cottas');
    nullTermPath = join(temporaryDirectory, 'null-term.cottas');
    encodingsPath = join(temporaryDirectory, 'encodings.cottas');
    indexedPath = join(temporaryDirectory, 'indexed.cottas');
    chainPath = join(temporaryDirectory, 'chain.cottas');

    await createParquet(triplePath, 's VARCHAR, p VARCHAR, o VARCHAR', [
      [ '<urn:s1>', '<urn:p>', '"hello"@en' ],
      [ '_:blank', '<urn:p>', '"42"^^<http://www.w3.org/2001/XMLSchema#integer>' ],
      [ '<urn:same>', '<urn:p>', '<urn:same>' ],
      [ '<urn:different>', '<urn:p>', '<urn:other>' ],
      [ '<urn:escaped>', '<urn:p>', '"line\\n\\"quote"' ],
    ]);
    await createParquet(quadPath, 's VARCHAR, p VARCHAR, o VARCHAR, g VARCHAR', [
      [ '<urn:default>', '<urn:p>', '<urn:o>', null ],
      [ '<urn:named>', '<urn:p>', '<urn:o>', '<urn:g1>' ],
      [ '<urn:blank-graph>', '<urn:p>', '<urn:o>', '_:g' ],
    ]);
    await createParquet(invalidSchemaPath, 'subject VARCHAR, p VARCHAR, o VARCHAR', [
      [ '<urn:s>', '<urn:p>', '<urn:o>' ],
    ]);
    await createParquet(extraColumnPath, 's VARCHAR, p VARCHAR, o VARCHAR, extra VARCHAR', [
      [ '<urn:s>', '<urn:p>', '<urn:o>', 'extra' ],
    ]);
    await createParquet(invalidTypePath, 's INTEGER, p VARCHAR, o VARCHAR', [
      [ 1, '<urn:p>', '<urn:o>' ],
    ]);
    await createParquet(invalidTermPath, 's VARCHAR, p VARCHAR, o VARCHAR', [
      [ 'not an RDF term', '<urn:p>', '<urn:o>' ],
    ]);
    await createParquet(nullTermPath, 's VARCHAR, p VARCHAR, o VARCHAR', [
      [ null, '<urn:p>', '<urn:o>' ],
    ]);
    // The same RDF term has more than one legal N-Triples encoding.
    await createParquet(encodingsPath, 's VARCHAR, p VARCHAR, o VARCHAR', [
      [ '<urn:typed>', '<urn:p>', '"plain"^^<http://www.w3.org/2001/XMLSchema#string>' ],
      [ '<urn:simple>', '<urn:p>', '"plain"' ],
      [ '<urn:upper-tag>', '<urn:lang>', '"hi"@EN-GB' ],
      [ '<urn:lower-tag>', '<urn:lang>', '"hi"@en-gb' ],
      [ '<urn:upper-lexical>', '<urn:lang>', '"HI"@en-gb' ],
      [ '<urn:raw-astral>', '<urn:astral>', '"a \u{1F600}"' ],
      [ '<urn:escaped-astral>', '<urn:astral>', '"a \\U0001f600"' ],
      [ '<urn:literal-backslash>', '<urn:astral>', '"a \\\\U0001f600"' ],
      [ '<urn:raw-control>', '<urn:control>', `"x${String.fromCodePoint(1)}"` ],
      [ '<urn:escaped-control>', '<urn:control>', '"x\\u0001"' ],
      [ '<urn:raw-astral-iri>', '<urn:iri>', '<urn:o\u{1F600}>' ],
      [ '<urn:escaped-astral-iri>', '<urn:iri>', '<urn:o\\U0001f600>' ],
      [ '<urn:raw-delete>', '<urn:delete>', '"x\u007F"' ],
    ]);
    // The same three triples in three row orders, as the benchmark converter emits them.
    const triples: unknown[][] = [
      [ '<urn:s1>', '<urn:p2>', '<urn:o1>' ],
      [ '<urn:s2>', '<urn:p1>', '<urn:o9>' ],
      [ '<urn:s3>', '<urn:p1>', '<urn:o5>' ],
    ];
    const by = (...order: number[]): unknown[][] =>
      [ ...triples ].sort((a, b) => order
        .map(i => String(a[i]).localeCompare(String(b[i])))
        .find(comparison => comparison !== 0) ?? 0);
    await createParquet(chainPath, 's VARCHAR, p VARCHAR, o VARCHAR', [
      [ '<urn:a>', '<urn:knows>', '<urn:b>' ],
      [ '<urn:b>', '<urn:knows>', '<urn:c>' ],
      [ '<urn:c>', '<urn:knows>', '<urn:d>' ],
    ]);
    const spo = 's VARCHAR, p VARCHAR, o VARCHAR';
    await createParquet(indexedPath, spo, by(0, 1, 2));
    const spellings = [
      [ '<urn:typed>', '<urn:p>', '"plain"^^<http://www.w3.org/2001/XMLSchema#string>' ],
      [ '<urn:other>', '<urn:p>', '"other"' ],
      [ '<urn:simple>', '<urn:p>', '"plain"' ],
    ];
    await createParquet(join(temporaryDirectory, 'spellings.cottas'), spo, spellings);
    await createParquet(join(temporaryDirectory, 'spellings.ospg.cottas'), spo, [ ...spellings ]
      .sort((left, right) => Buffer.compare(Buffer.from(left[2]), Buffer.from(right[2]))));
    await createParquet(join(temporaryDirectory, 'indexed.posg.cottas'), spo, by(1, 2, 0));
    await createParquet(join(temporaryDirectory, 'indexed.ospg.cottas'), spo, by(2, 0, 1));
  });

  afterAll(async() => {
    await rm(temporaryDirectory, { recursive: true });
  });

  // Every behaviour of a document is tested against both backends, which must agree on all of it.
  describe.each(BACKENDS)('with the %s backend', (backend) => {
    const open = async(path: string, dataFactory = DF): Promise<CottasDocument> =>
      openCottasDocument(path, dataFactory, { backend });

    it('opens the cottas-rs reference fixture and detects a triple table', async() => {
      const document = await open(FIXTURE, DF);
      expect(document.hasGraphColumn).toBe(false);
      await expect(document.countPattern(DF.variable('s'), DF.variable('p'), DF.variable('o')))
        .resolves.toEqual({ totalCount: 3, hasExactCount: true });
      await document.close();
    });

    it('resolves a relative local path and applies the default graph argument', async() => {
      const document = await open(relative(process.cwd(), FIXTURE), DF);
      const result = await document.searchBindings(
        BF,
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
        undefined,
        { offset: 0, limit: 1 },
      );
      expect(result.bindings).toHaveLength(1);
      await document.close();
    });

    it('pushes down constants and decodes all RDF term kinds', async() => {
      const document = await open(triplePath, DF);
      const result = await document.searchBindings(
        BF,
        DF.variable('s'),
        DF.namedNode('urn:p'),
        DF.variable('o'),
        DF.defaultGraph(),
        { offset: 0, limit: 10 },
      );
      expect(result.bindings).toHaveLength(5);
      expect(result.bindings[0].get(DF.variable('o'))).toEqual(DF.literal('hello', 'en'));
      expect(result.bindings[1].get(DF.variable('s'))).toEqual(DF.blankNode('blank'));
      expect(result.bindings[1].get(DF.variable('o'))).toEqual(DF.literal(
        '42',
        DF.namedNode('http://www.w3.org/2001/XMLSchema#integer'),
      ));
      expect(result.bindings[4].get(DF.variable('o'))).toEqual(DF.literal('line\n"quote'));
      await document.close();
    });

    it('matches simple and xsd:string-typed encodings of the same literal', async() => {
      const document = await open(encodingsPath, DF);
      const pattern: [RDF.Term, RDF.Term, RDF.Term, RDF.Term] = [
        DF.variable('s'),
        DF.namedNode('urn:p'),
        DF.literal('plain'),
        DF.defaultGraph(),
      ];
      await expect(document.countPattern(...pattern))
        .resolves.toEqual({ totalCount: 2, hasExactCount: true });
      const { bindings } = await document.searchBindings(BF, ...pattern, { offset: 0, limit: 10 });
      expect(bindings.map(binding => binding.get(DF.variable('s'))!.value).sort())
        .toEqual([ 'urn:simple', 'urn:typed' ]);
      await document.close();
    });

    it('matches an explicitly xsd:string-typed constant against both encodings', async() => {
      const document = await open(encodingsPath, DF);
      await expect(document.countPattern(
        DF.variable('s'),
        DF.namedNode('urn:p'),
        DF.literal('plain', DF.namedNode('http://www.w3.org/2001/XMLSchema#string')),
      )).resolves.toEqual({ totalCount: 2, hasExactCount: true });
      await document.close();
    });

    it('compares language tags case-insensitively', async() => {
      const document = await open(encodingsPath, DF);
      for (const tag of [ 'en-gb', 'EN-GB', 'en-GB' ]) {
        const { bindings } = await document.searchBindings(
          BF,
          DF.variable('s'),
          DF.namedNode('urn:lang'),
          DF.literal('hi', tag),
          DF.defaultGraph(),
          { offset: 0, limit: 10 },
        );
        expect(bindings.map(binding => binding.get(DF.variable('s'))!.value).sort())
          .toEqual([ 'urn:lower-tag', 'urn:upper-tag' ]);
      }
      await document.close();
    });

    it('keeps the lexical form case-sensitive while matching language tags', async() => {
      const document = await open(encodingsPath, DF);
      const { bindings } = await document.searchBindings(
        BF,
        DF.variable('s'),
        DF.namedNode('urn:lang'),
        DF.literal('HI', 'en-gb'),
        DF.defaultGraph(),
        { offset: 0, limit: 10 },
      );
      expect(bindings.map(binding => binding.get(DF.variable('s'))!.value)).toEqual([ 'urn:upper-lexical' ]);
      await document.close();
    });

    it('matches raw and escaped encodings of astral characters', async() => {
      const document = await open(encodingsPath, DF);
      // N3 2.2 serializes astral characters as \U0001f600 and N3 2.13 writes them raw; files hold either.
      const { bindings } = await document.searchBindings(
        BF,
        DF.variable('s'),
        DF.namedNode('urn:astral'),
        DF.literal('a \u{1F600}'),
        DF.defaultGraph(),
        { offset: 0, limit: 10 },
      );
      expect(bindings.map(binding => binding.get(DF.variable('s'))!.value).sort())
        .toEqual([ 'urn:escaped-astral', 'urn:raw-astral' ]);
      await document.close();
    });

    it('matches raw and escaped encodings of control characters', async() => {
      const document = await open(encodingsPath, DF);
      // N3 serializes control characters with the short \u0001 escape.
      const { bindings } = await document.searchBindings(
        BF,
        DF.variable('s'),
        DF.namedNode('urn:control'),
        DF.literal(`x${String.fromCodePoint(1)}`),
        DF.defaultGraph(),
        { offset: 0, limit: 10 },
      );
      expect(bindings.map(binding => binding.get(DF.variable('s'))!.value).sort())
        .toEqual([ 'urn:escaped-control', 'urn:raw-control' ]);
      await document.close();
    });

    it('matches raw and escaped encodings of astral characters in IRIs', async() => {
      const document = await open(encodingsPath, DF);
      const { bindings } = await document.searchBindings(
        BF,
        DF.variable('s'),
        DF.namedNode('urn:iri'),
        DF.namedNode('urn:o\u{1F600}'),
        DF.defaultGraph(),
        { offset: 0, limit: 10 },
      );
      expect(bindings.map(binding => binding.get(DF.variable('s'))!.value).sort())
        .toEqual([ 'urn:escaped-astral-iri', 'urn:raw-astral-iri' ]);
      await document.close();
    });

    it('matches a raw delete character whether or not N3 escapes it', async() => {
      const document = await open(encodingsPath, DF);
      // N3 2.2 writes U+007F raw and N3 2.13 writes \u007F.
      const { bindings } = await document.searchBindings(
        BF,
        DF.variable('s'),
        DF.namedNode('urn:delete'),
        DF.literal('x\u007F'),
        DF.defaultGraph(),
        { offset: 0, limit: 10 },
      );
      expect(bindings.map(binding => binding.get(DF.variable('s'))!.value)).toEqual([ 'urn:raw-delete' ]);
      await document.close();
    });

    it('does not mistake an escaped backslash for a character escape', async() => {
      const document = await open(encodingsPath, DF);
      const { bindings } = await document.searchBindings(
        BF,
        DF.variable('s'),
        DF.namedNode('urn:astral'),
        // A literal whose lexical form really is a backslash followed by "U0001f600".
        DF.literal('a \\U0001f600'),
        DF.defaultGraph(),
        { offset: 0, limit: 10 },
      );
      expect(bindings.map(binding => binding.get(DF.variable('s'))!.value)).toEqual([ 'urn:literal-backslash' ]);
      await document.close();
    });

    it('treats the default graph as the union of all graphs when asked', async() => {
      const document = await open(quadPath, DF);
      const allVariables: [RDF.Term, RDF.Term, RDF.Term] = [
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
      ];
      await expect(document.countPattern(...allVariables, DF.defaultGraph(), { unionDefaultGraph: true }))
        .resolves.toEqual({ totalCount: 3, hasExactCount: true });
      const { bindings } = await document.searchBindings(
        BF,
        ...allVariables,
        DF.defaultGraph(),
        { offset: 0, limit: 10, unionDefaultGraph: true },
      );
      expect(bindings.map(binding => binding.get(DF.variable('s'))!.value)).toEqual([
        'urn:default',
        'urn:named',
        'urn:blank-graph',
      ]);
      await document.close();
    });

    it('lets a graph variable range over the default graph under union semantics', async() => {
      const document = await open(quadPath, DF);
      const { bindings } = await document.searchBindings(
        BF,
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
        DF.variable('g'),
        { offset: 0, limit: 10, unionDefaultGraph: true },
      );
      expect(bindings.map(binding => binding.get(DF.variable('g'))!.termType)).toEqual([
        'DefaultGraph',
        'NamedNode',
        'BlankNode',
      ]);
      await document.close();
    });

    it('enforces repeated-variable equality in DuckDB', async() => {
      const document = await open(triplePath, DF);
      const repeated = DF.variable('term');
      await expect(document.countPattern(repeated, DF.namedNode('urn:p'), repeated))
        .resolves.toEqual({ totalCount: 1, hasExactCount: true });
      const { bindings } = await document.searchBindings(
        BF,
        repeated,
        DF.namedNode('urn:p'),
        repeated,
        DF.defaultGraph(),
        { offset: 0, limit: 10 },
      );
      expect(bindings).toHaveLength(1);
      expect([ ...bindings[0] ]).toHaveLength(1);
      expect(bindings[0].get(repeated)).toEqual(DF.namedNode('urn:same'));
      await document.close();
    });

    it('pages deterministically without duplicates', async() => {
      const document = await open(triplePath, DF);
      const pattern: [RDF.Term, RDF.Term, RDF.Term, RDF.Term] = [
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
        DF.defaultGraph(),
      ];
      const first = await document.searchBindings(BF, ...pattern, { offset: 0, limit: 2 });
      const second = await document.searchBindings(BF, ...pattern, { offset: 2, limit: 2 });
      const third = await document.searchBindings(BF, ...pattern, { offset: 4, limit: 2 });
      expect([ ...first.bindings, ...second.bindings, ...third.bindings ]).toHaveLength(5);
      expect(first.bindings[0].get(DF.variable('s'))).toEqual(DF.namedNode('urn:s1'));
      expect(third.bindings[0].get(DF.variable('s'))).toEqual(DF.namedNode('urn:escaped'));
      await document.close();
    });

    it('implements default, named, and variable graph matching', async() => {
      const document = await open(quadPath, DF);
      expect(document.hasGraphColumn).toBe(true);
      const allVariables: [RDF.Term, RDF.Term, RDF.Term] = [
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
      ];
      await expect(document.countPattern(...allVariables, DF.defaultGraph()))
        .resolves.toEqual({ totalCount: 1, hasExactCount: true });
      await expect(document.countPattern(...allVariables, DF.namedNode('urn:g1')))
        .resolves.toEqual({ totalCount: 1, hasExactCount: true });
      await expect(document.countPattern(...allVariables, DF.variable('g')))
        .resolves.toEqual({ totalCount: 2, hasExactCount: true });
      const { bindings } = await document.searchBindings(
        BF,
        ...allVariables,
        DF.variable('g'),
        { offset: 0, limit: 10 },
      );
      expect(bindings.map(binding => binding.get(DF.variable('g')))).toEqual([
        DF.namedNode('urn:g1'),
        DF.blankNode('g'),
      ]);
      await document.close();
    });

    it('returns no named-graph results for a triple table', async() => {
      const document = await open(triplePath, DF);
      await expect(document.countPattern(
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
        DF.namedNode('urn:g'),
      )).resolves.toEqual({ totalCount: 0, hasExactCount: true });
      await expect(document.searchBindings(
        BF,
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
        DF.namedNode('urn:g'),
        { offset: 0, limit: 10 },
      )).resolves.toEqual({ bindings: []});
      await expect(document.countPattern(
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
        DF.variable('g'),
      )).resolves.toEqual({ totalCount: 0, hasExactCount: true });
      await document.close();
    });

    it.each([
      [ 'unexpected columns', () => open(invalidSchemaPath, DF), 'expected exactly the columns' ],
      [ 'extra columns', () => open(extraColumnPath, DF), 'expected exactly the columns' ],
      [ 'unexpected types', () => open(invalidTypePath, DF), 'column \'s\' must be VARCHAR' ],
      [ 'missing file', () => open(join(temporaryDirectory, 'missing.cottas'), DF), 'Unable to access' ],
      [ 'glob', () => open(join(temporaryDirectory, '*.cottas'), DF), 'globs are not supported' ],
      [ 'empty path', () => open('', DF), 'one local file path' ],
      [ 'URL', () => open('https://example.org/data.cottas', DF), 'URLs are not supported' ],
      [ 'directory', () => open(temporaryDirectory, DF), 'must be a regular file' ],
    ])('rejects %s with an actionable error', async(_label, open, expected) => {
      await expect(open()).rejects.toThrow(expected);
    });

    it('reports invalid RDF term encoding while reading', async() => {
      const document = await open(invalidTermPath, DF);
      await expect(document.searchBindings(
        BF,
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
        DF.defaultGraph(),
        { offset: 0, limit: 1 },
      )).rejects.toThrow('Invalid RDF term encoding');
      await document.close();
    });

    it('reports null required RDF terms while reading', async() => {
      const document = await open(nullTermPath, DF);
      await expect(document.searchBindings(
        BF,
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
        DF.defaultGraph(),
        { offset: 0, limit: 1 },
      )).rejects.toThrow('non-string or null \'s\'');
      await document.close();
    });

    describe('join push-down', () => {
      const patternOf = (
        subject: RDF.Term,
        predicate: RDF.Term,
        object: RDF.Term,
        graph: RDF.Term = DF.defaultGraph(),
      ) => ({ subject, predicate, object, graph });

      type Cursor = { read: (count: number) => Promise<RDF.Bindings[]> };
      const drain = async(cursor: Cursor, page = 10): Promise<RDF.Bindings[]> => {
        const all: RDF.Bindings[] = [];
        for (let batch = await cursor.read(page); batch.length > 0; batch = await cursor.read(page)) {
          all.push(...batch);
        }
        return all;
      };

      it('joins two patterns on a shared variable', async() => {
        const document = await open(chainPath, DF);
        const patterns = [
          patternOf(DF.variable('x'), DF.namedNode('urn:knows'), DF.variable('y')),
          patternOf(DF.variable('y'), DF.namedNode('urn:knows'), DF.variable('z')),
        ];
        await expect(document.countJoin(patterns)).resolves.toEqual({ totalCount: 2, hasExactCount: true });
        const cursor = await document.openJoin(BF, patterns);
        const solutions = await drain(cursor);
        expect(solutions.map(binding => [ 'x', 'y', 'z' ].map(name => binding.get(DF.variable(name))!.value).join('>')))
          .toEqual([ 'urn:a>urn:b>urn:c', 'urn:b>urn:c>urn:d' ]);
        await cursor.close();
        await document.close();
      });

      it('streams a join across several pages without gaps or repeats', async() => {
        const document = await open(chainPath, DF);
        const cursor = await document.openJoin(BF, [
          patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o')),
        ]);
        // One row per page, so the chunk buffer is drained across many reads.
        const seen: string[] = [];
        for (let batch = await cursor.read(1); batch.length > 0; batch = await cursor.read(1)) {
          seen.push(batch[0].get(DF.variable('s'))!.value);
        }
        // Three triples, read one page at a time: every subject appears exactly once.
        expect(seen).toEqual([ 'urn:a', 'urn:b', 'urn:c' ]);
        await cursor.close();
        await document.close();
      });

      it('applies constants and repeated variables inside a join', async() => {
        const document = await open(triplePath, DF);
        const repeated = DF.variable('t');
        await expect(document.countJoin([
          patternOf(repeated, DF.namedNode('urn:p'), repeated),
        ])).resolves.toEqual({ totalCount: 1, hasExactCount: true });
        await expect(document.countJoin([
          patternOf(DF.variable('s'), DF.namedNode('urn:p'), DF.literal('hello', 'en')),
        ])).resolves.toEqual({ totalCount: 1, hasExactCount: true });
        await document.close();
      });

      it('returns an empty join when a pattern cannot match', async() => {
        const document = await open(triplePath, DF);
        const patterns = [
          patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o'), DF.namedNode('urn:g')),
        ];
        await expect(document.countJoin(patterns)).resolves.toEqual({ totalCount: 0, hasExactCount: true });
        const cursor = await document.openJoin(BF, patterns);
        await expect(cursor.read(10)).resolves.toEqual([]);
        await cursor.close();
        await document.close();
      });

      it('produces empty bindings when the join has no variables', async() => {
        const document = await open(triplePath, DF);
        const cursor = await document.openJoin(BF, [
          patternOf(DF.namedNode('urn:same'), DF.namedNode('urn:p'), DF.namedNode('urn:same')),
        ]);
        const solutions = await drain(cursor);
        expect(solutions).toHaveLength(1);
        expect([ ...solutions[0] ]).toHaveLength(0);
        await cursor.close();
        await document.close();
      });

      it('honours graph terms and union default graph inside a join', async() => {
        const document = await open(quadPath, DF);
        const spo = (graph: RDF.Term) => [
          patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o'), graph),
        ];
        await expect(document.countJoin(spo(DF.defaultGraph())))
          .resolves.toEqual({ totalCount: 1, hasExactCount: true });
        await expect(document.countJoin(spo(DF.variable('g'))))
          .resolves.toEqual({ totalCount: 2, hasExactCount: true });
        await expect(document.countJoin(spo(DF.defaultGraph()), { unionDefaultGraph: true }))
          .resolves.toEqual({ totalCount: 3, hasExactCount: true });
        // Under union semantics a graph variable also ranges over the default graph.
        await expect(document.countJoin(spo(DF.variable('g')), { unionDefaultGraph: true }))
          .resolves.toEqual({ totalCount: 3, hasExactCount: true });
        await document.close();
      });

      it('binds a graph variable to the default graph in a join under union semantics', async() => {
        const document = await open(quadPath);
        const graphs = async(patterns: ICottasJoinPattern[], options: ICottasGraphOptions): Promise<string[]> =>
          (await drain(await document.openJoin(BF, patterns, options)))
            .map(binding => binding.get(DF.variable('g'))!.termType).sort();
        const spog = [ patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o'), DF.variable('g')) ];
        await expect(graphs(spog, { unionDefaultGraph: true }))
          .resolves.toEqual([ 'BlankNode', 'DefaultGraph', 'NamedNode' ]);
        await expect(graphs(spog, {})).resolves.toEqual([ 'BlankNode', 'NamedNode' ]);
        const rows = [ new Map([[ 's', DF.namedNode('urn:default') ]]) ];
        const bound = await drain(await document.openBoundJoin(BF, spog, rows, { unionDefaultGraph: true }));
        expect(bound.map(({ bindings }) => bindings.get(DF.variable('g')))).toEqual([ DF.defaultGraph() ]);
        await document.close();
      });

      it('cannot match a graph variable in a join over a triple table', async() => {
        const document = await open(triplePath, DF);
        await expect(document.countJoin([
          patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o'), DF.variable('g')),
        ])).resolves.toEqual({ totalCount: 0, hasExactCount: true });
        await document.close();
      });

      it('reports invalid RDF term encoding found while joining', async() => {
        const document = await open(invalidTermPath, DF);
        const cursor = await document.openJoin(BF, [
          patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o')),
        ]);
        await expect(cursor.read(10)).rejects.toThrow('Invalid RDF term encoding');
        await cursor.close();
        await document.close();
      });

      it('stops returning rows once the cursor is closed', async() => {
        const document = await open(chainPath, DF);
        const cursor = await document.openJoin(BF, [
          patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o')),
        ]);
        await expect(cursor.read(1)).resolves.toHaveLength(1);
        await cursor.close();
        await cursor.close();
        await expect(cursor.read(10)).resolves.toEqual([]);
        await document.close();
      });
    });

    describe('bound joins', () => {
      const patternOf = (
        subject: RDF.Term,
        predicate: RDF.Term,
        object: RDF.Term,
        graph: RDF.Term = DF.defaultGraph(),
      ) => ({ subject, predicate, object, graph });
      const row = (values: Record<string, RDF.Term>): CottasBoundRow => new Map(Object.entries(values));
      const drain = async<T>(cursor: ICottasCursor<T>): Promise<T[]> => {
        const all: T[] = [];
        for (let batch = await cursor.read(2); batch.length > 0; batch = await cursor.read(2)) {
          all.push(...batch);
        }
        await cursor.close();
        return all;
      };
      const describeBindings = (bindings: RDF.Bindings): string => [ ...bindings ]
        .map(([ variable, term ]) => `${variable.value}=${term.value}`)
        .sort()
        .join(' ');
      const knows = DF.namedNode('urn:knows');
      const chain = [
        patternOf(DF.variable('x'), knows, DF.variable('y')),
        patternOf(DF.variable('y'), knows, DF.variable('z')),
      ];

      it('joins each row with its solutions and tags them with the row', async() => {
        const document = await open(chainPath, DF);
        const solutions = await drain(await document.openBoundJoin(BF, chain, [
          row({ x: DF.namedNode('urn:b') }),
          row({ x: DF.namedNode('urn:missing') }),
          row({ x: DF.namedNode('urn:a') }),
        ]));
        expect(solutions.map(({ row: position, bindings }) => `${position}: ${describeBindings(bindings)}`).sort())
          .toEqual([
            '0: x=urn:b y=urn:c z=urn:d',
            '2: x=urn:a y=urn:b z=urn:c',
          ]);
        await document.close();
      });

      it('matches rows that bind different variables, or none, in one query', async() => {
        const document = await open(chainPath, DF);
        const solutions = await drain(await document.openBoundJoin(BF, chain, [
          row({ z: DF.namedNode('urn:d') }),
          row({ x: DF.namedNode('urn:a'), y: DF.namedNode('urn:b') }),
          // Variables the join does not mention are ignored.
          row({ unrelated: DF.namedNode('urn:a') }),
        ]));
        expect(solutions.map(({ row: position, bindings }) => `${position}: ${describeBindings(bindings)}`).sort())
          .toEqual([
            '0: x=urn:b y=urn:c z=urn:d',
            '1: x=urn:a y=urn:b z=urn:c',
            '2: x=urn:a y=urn:b z=urn:c',
            '2: x=urn:b y=urn:c z=urn:d',
          ]);
        await document.close();
      });

      it('matches every legal spelling of a bound term exactly once', async() => {
        const document = await open(encodingsPath, DF);
        const subjects = async(values: Record<string, RDF.Term>): Promise<string[]> =>
          (await drain(await document.openBoundJoin(BF, [
            patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o')),
          ], [ row(values) ]))).map(({ bindings }) => bindings.get(DF.variable('s'))!.value).sort();
        await expect(subjects({ o: DF.literal('plain') })).resolves.toEqual([ 'urn:simple', 'urn:typed' ]);
        await expect(subjects({ o: DF.literal('hi', 'en-gb') })).resolves.toEqual([ 'urn:lower-tag', 'urn:upper-tag' ]);
        await expect(subjects({ o: DF.literal('a \u{1F600}') }))
          .resolves.toEqual([ 'urn:escaped-astral', 'urn:raw-astral' ]);
        await document.close();
      });

      it('matches a blank node of the document itself', async() => {
        const document = await open(triplePath, DF);
        const solutions = await drain(await document.openBoundJoin(BF, [
          patternOf(DF.variable('s'), DF.namedNode('urn:p'), DF.variable('o')),
        ], [ row({ s: DF.blankNode('blank') }) ]));
        expect(solutions.map(({ bindings }) => bindings.get(DF.variable('o'))!.value)).toEqual([ '42' ]);
        await document.close();
      });

      it('returns nothing without rows or when the join cannot match', async() => {
        const document = await open(triplePath, DF);
        const spog = [ patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o'), DF.variable('g')) ];
        const spo = [ patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o')) ];
        await expect(drain(await document.openBoundJoin(BF, spo, []))).resolves.toEqual([]);
        await expect(drain(await document.openBoundJoin(BF, spog, [ row({ s: DF.namedNode('urn:s1') }) ])))
          .resolves.toEqual([]);
        await expect(drain(await document.openFilterJoin(BF, spo, []))).resolves.toEqual([]);
        await expect(drain(await document.openFilterJoin(BF, spog, [ row({ s: DF.namedNode('urn:s1') }) ])))
          .resolves.toEqual([]);
        await document.close();
      });

      it('extends a row that binds nothing with every solution of an unconstrained pattern', async() => {
        const document = await open(chainPath, DF);
        const solutions = await drain(await document.openBoundJoin(BF, [
          patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o')),
        ], [ row({}) ]));
        expect(solutions.map(({ bindings }) => bindings.get(DF.variable('s'))!.value).sort())
          .toEqual([ 'urn:a', 'urn:b', 'urn:c' ]);
        await document.close();
      });

      it('produces empty bindings for rows joined with a pattern without variables', async() => {
        const document = await open(triplePath, DF);
        const constant = [ patternOf(DF.namedNode('urn:same'), DF.namedNode('urn:p'), DF.namedNode('urn:same')) ];
        const joined = await drain(await document.openBoundJoin(BF, constant, [ row({}), row({}) ]));
        expect(joined.map(({ row: position, bindings }) => [ position, bindings.size ])).toEqual([[ 0, 0 ], [ 1, 0 ]]);
        await document.close();
      });

      it('filters solutions by compatibility with any row, returning each once', async() => {
        const document = await open(chainPath, DF);
        const filtered = async(rows: CottasBoundRow[]): Promise<string[]> =>
          (await drain(await document.openFilterJoin(BF, chain, rows))).map(describeBindings).sort();
        await expect(filtered([
          row({ y: DF.namedNode('urn:b') }),
          // The same solution is compatible with this row too, yet comes back once.
          row({ x: DF.namedNode('urn:a') }),
          row({ x: DF.namedNode('urn:missing') }),
        ])).resolves.toEqual([ 'x=urn:a y=urn:b z=urn:c' ]);
        // A row binding none of the join's variables is compatible with every solution.
        await expect(filtered([ row({ y: DF.namedNode('urn:b') }), row({}) ])).resolves.toEqual([
          'x=urn:a y=urn:b z=urn:c',
          'x=urn:b y=urn:c z=urn:d',
        ]);
        await expect(filtered([ row({ x: DF.literal('hi', 'en') }) ])).resolves.toEqual([]);
        await document.close();
      });

      it('filters a pattern without variables', async() => {
        const document = await open(triplePath, DF);
        const constant = [ patternOf(DF.namedNode('urn:same'), DF.namedNode('urn:p'), DF.namedNode('urn:same')) ];
        // A row binding a variable the join does not have is compatible with its one solution.
        await expect(drain(await document.openFilterJoin(BF, constant, [ row({ other: DF.namedNode('urn:x') }) ])))
          .resolves.toHaveLength(1);
        await document.close();
      });
    });

    describe('index selection', () => {
      it('returns the same solutions whichever index answers the pattern', async() => {
        const document = await open(indexedPath, DF);
        const subjectsFor = async(pattern: [RDF.Term, RDF.Term, RDF.Term]): Promise<string[]> => {
          const { bindings } = await document
            .searchBindings(BF, ...pattern, DF.defaultGraph(), { offset: 0, limit: 10 });
          return bindings.map(binding => binding.get(DF.variable('s'))!.value).sort();
        };
        await expect(subjectsFor([ DF.variable('s'), DF.namedNode('urn:p1'), DF.variable('o') ]))
          .resolves.toEqual([ 'urn:s2', 'urn:s3' ]);
        await expect(subjectsFor([ DF.variable('s'), DF.variable('p'), DF.namedNode('urn:o5') ]))
          .resolves.toEqual([ 'urn:s3' ]);
        await expect(document.countPattern(DF.variable('s'), DF.variable('p'), DF.variable('o')))
          .resolves.toEqual({ totalCount: 3, hasExactCount: true });
        await document.close();
      });

      it('rejects a sibling index whose columns do not match', async() => {
        const primary = join(temporaryDirectory, 'mismatch.cottas');
        await createParquet(primary, 's VARCHAR, p VARCHAR, o VARCHAR', [[ '<urn:s>', '<urn:p>', '<urn:o>' ]]);
        await createParquet(
          join(temporaryDirectory, 'mismatch.posg.cottas'),
          's VARCHAR, p VARCHAR, o VARCHAR, g VARCHAR',
          [[ '<urn:s>', '<urn:p>', '<urn:o>', null ]],
        );
        await expect(open(primary, DF)).rejects.toThrow('but the primary file has');
      });
    });

    describe('cardinality caching', () => {
      it('keeps patterns with different cardinalities apart', async() => {
        const document = await open(triplePath, DF);
        const repeated = DF.variable('term');
        // A repeated variable adds an equality condition, so it must not share the all-variables entry.
        await expect(document.countPattern(DF.variable('s'), DF.variable('p'), DF.variable('o')))
          .resolves.toEqual({ totalCount: 5, hasExactCount: true });
        await expect(document.countPattern(repeated, DF.namedNode('urn:p'), repeated))
          .resolves.toEqual({ totalCount: 1, hasExactCount: true });
        await expect(document.countPattern(DF.variable('s'), DF.namedNode('urn:p'), DF.variable('o')))
          .resolves.toEqual({ totalCount: 5, hasExactCount: true });
        await document.close();
      });

      it('keys blank node and named node terms apart', async() => {
        const document = await open(triplePath, DF);
        // The fixture stores `_:blank <urn:p> "42"^^xsd:integer`.
        await expect(document.countPattern(DF.blankNode('blank'), DF.namedNode('urn:p'), DF.variable('o')))
          .resolves.toEqual({ totalCount: 1, hasExactCount: true });
        await expect(document.countPattern(DF.namedNode('blank'), DF.namedNode('urn:p'), DF.variable('o')))
          .resolves.toEqual({ totalCount: 0, hasExactCount: true });
        await document.close();
      });

      it('keeps graph terms and union default graph semantics apart', async() => {
        const document = await open(quadPath, DF);
        const spo: [RDF.Term, RDF.Term, RDF.Term] = [
          DF.variable('s'),
          DF.variable('p'),
          DF.variable('o'),
        ];
        await expect(document.countPattern(...spo, DF.defaultGraph()))
          .resolves.toEqual({ totalCount: 1, hasExactCount: true });
        await expect(document.countPattern(...spo, DF.variable('g')))
          .resolves.toEqual({ totalCount: 2, hasExactCount: true });
        await expect(document.countPattern(...spo, DF.defaultGraph(), { unionDefaultGraph: true }))
          .resolves.toEqual({ totalCount: 3, hasExactCount: true });
        await document.close();
      });
    });

    it('validates page bounds and closes idempotently', async() => {
      const document = await open(FIXTURE, DF);
      await expect(document.searchBindings(
        BF,
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
        DF.defaultGraph(),
        { offset: -1, limit: 0 },
      )).rejects.toThrow('offset must be non-negative');
      await document.close();
      await document.close();
      await expect(document.countPattern(DF.variable('s'), DF.variable('p'), DF.variable('o')))
        .rejects.toThrow('is closed');
    });
  });

  it('opens documents with DuckDB unless told otherwise', async() => {
    const document = await openCottasDocument(FIXTURE, DF);
    expect((<any> document).connection).toBeDefined();
    await document.close();
  });

  // These tests look into how the DuckDB backend works rather than what it answers.
  describe('DuckDB internals', () => {
    const openDuckDB = async(path: string, dataFactory = DF): Promise<CottasDocument> =>
      openCottasDocument(path, dataFactory, { backend: 'duckdb' });
    const patternOf = (subject: RDF.Term, predicate: RDF.Term, object: RDF.Term, graph: RDF.Term = DF.defaultGraph()) =>
      ({ subject, predicate, object, graph });
    const row = (values: Record<string, RDF.Term>): CottasBoundRow => new Map(Object.entries(values));
    const drain = async<T>(cursor: ICottasCursor<T>): Promise<T[]> => {
      const all: T[] = [];
      for (let batch = await cursor.read(2); batch.length > 0; batch = await cursor.read(2)) {
        all.push(...batch);
      }
      await cursor.close();
      return all;
    };
    const knows = DF.namedNode('urn:knows');
    const chain = [
      patternOf(DF.variable('x'), knows, DF.variable('y')),
      patternOf(DF.variable('y'), knows, DF.variable('z')),
    ];

    it('prefers an index with a leading constant over one led by block-bound values', async() => {
      const document = await openDuckDB(indexedPath, DF);
      const stream = jest.spyOn(DuckDBConnection.prototype, 'stream');
      await drain(await document.openBoundJoin(BF, [
        patternOf(DF.variable('s'), DF.namedNode('urn:p1'), DF.variable('o')),
      ], [ row({ s: DF.namedNode('urn:s2') }) ]));
      // The subject is bound by the block, the predicate by a constant: posg prunes on the constant.
      expect(Object.values(<Record<string, string>> stream.mock.calls[0][1])
        .find(value => value.endsWith('.cottas'))).toBe(join(temporaryDirectory, 'indexed.posg.cottas'));
      await drain(await document.openBoundJoin(BF, [
        patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o')),
      ], [ row({ o: DF.namedNode('urn:o5') }) ]));
      // Without constants the block-bound object leads the choice.
      expect(Object.values(<Record<string, string>> stream.mock.calls[1][1])
        .find(value => value.endsWith('.cottas'))).toBe(join(temporaryDirectory, 'indexed.ospg.cottas'));
      stream.mockRestore();
      await document.close();
    });

    it('releases the connection of a query that fails to start', async() => {
      const document = await openDuckDB(chainPath, DF);
      const stream = jest.spyOn(DuckDBConnection.prototype, 'stream').mockRejectedValueOnce(new Error('broken'));
      const close = jest.spyOn(DuckDBConnection.prototype, 'closeSync');
      await expect(document.openJoin(BF, chain)).rejects.toThrow('broken');
      expect(close).toHaveBeenCalledTimes(1);
      stream.mockRestore();
      close.mockRestore();
      await document.close();
    });

    describe('shared DuckDB instance', () => {
      it('serves all open documents from one instance and closes it with the last one', async() => {
        const first = await openDuckDB(chainPath, DF);
        const second = await openDuckDB(triplePath, DF);
        const instance = (<any> first).instance;
        expect((<any> second).instance).toBe(instance);
        const closeInstance = jest.spyOn(instance, 'closeSync');

        await first.close();
        expect(closeInstance).not.toHaveBeenCalled();
        await expect(second.countPattern(DF.variable('s'), DF.variable('p'), DF.variable('o')))
          .resolves.toEqual({ totalCount: 5, hasExactCount: true });
        await second.close();
        expect(closeInstance).toHaveBeenCalledTimes(1);

        const third = await openDuckDB(chainPath, DF);
        expect((<any> third).instance).not.toBe(instance);
        await third.close();
      });

      it('keeps the instance open for other documents when opening one fails', async() => {
        const open = await openDuckDB(chainPath, DF);
        await expect(openDuckDB(invalidSchemaPath, DF)).rejects.toThrow('Unable to open COTTAS file');
        await expect(open.countPattern(DF.variable('s'), DF.variable('p'), DF.variable('o')))
          .resolves.toEqual({ totalCount: 3, hasExactCount: true });
        await open.close();
      });
    });

    it('answers each pattern shape from the index whose leading components are bound', async() => {
      const document = await openDuckDB(indexedPath, DF);
      const used: string[] = [];
      const real = (<any> document).connection.runAndReadAll.bind((<any> document).connection);
      jest.spyOn((<any> document).connection, 'runAndReadAll').mockImplementation((...args: any[]) => {
        used.push(String(args[1].path).replace(`${temporaryDirectory}/`, ''));
        return real(...args);
      });

      const S = DF.namedNode('urn:s1');
      const P = DF.namedNode('urn:p1');
      const O = DF.namedNode('urn:o5');
      const v = DF.variable('v');
      for (const pattern of <[RDF.Term, RDF.Term, RDF.Term][]>[
        [ S, v, v ],
        [ v, P, v ],
        [ v, v, O ],
        [ S, P, v ],
        [ v, P, O ],
        [ O, v, v ],
        [ v, v, v ],
      ]) {
        await document.countPattern(...pattern);
      }
      expect(used).toEqual([
        'indexed.cottas', // S bound
        'indexed.posg.cottas', // P bound
        'indexed.ospg.cottas', // O bound
        'indexed.cottas', // S and p bound
        'indexed.posg.cottas', // P and o bound
        'indexed.cottas', // O as a subject term still binds s
        'indexed.cottas', // Nothing bound, primary
      ]);
      await document.close();
    });

    it('uses only the primary file when no sibling indexes are present', async() => {
      const document = await openDuckDB(triplePath, DF);
      const used: string[] = [];
      const real = (<any> document).connection.runAndReadAll.bind((<any> document).connection);
      jest.spyOn((<any> document).connection, 'runAndReadAll').mockImplementation((...args: any[]) => {
        used.push(String(args[1].path));
        return real(...args);
      });
      await document.countPattern(DF.variable('s'), DF.namedNode('urn:p'), DF.variable('o'));
      expect(used).toEqual([ triplePath ]);
      await document.close();
    });

    it('uses whichever sibling indexes happen to be present', async() => {
      const primary = join(temporaryDirectory, 'partial.cottas');
      const rows: unknown[][] = [[ '<urn:s1>', '<urn:p1>', '<urn:o1>' ], [ '<urn:s2>', '<urn:p2>', '<urn:o2>' ]];
      await createParquet(primary, 's VARCHAR, p VARCHAR, o VARCHAR', rows);
      // Only the object-ordered sibling exists; the predicate-ordered one does not.
      await createParquet(join(temporaryDirectory, 'partial.ospg.cottas'), 's VARCHAR, p VARCHAR, o VARCHAR', rows);
      const document = await openDuckDB(primary, DF);
      const used: string[] = [];
      const real = (<any> document).connection.runAndReadAll.bind((<any> document).connection);
      jest.spyOn((<any> document).connection, 'runAndReadAll').mockImplementation((...args: any[]) => {
        used.push(String(args[1].path).replace(`${temporaryDirectory}/`, ''));
        return real(...args);
      });
      await document.countPattern(DF.variable('s'), DF.variable('p'), DF.namedNode('urn:o2'));
      await document.countPattern(DF.variable('s'), DF.namedNode('urn:p1'), DF.variable('o'));
      // Object-bound uses the sibling; predicate-bound falls back to the primary.
      expect(used).toEqual([ 'partial.ospg.cottas', 'partial.cottas' ]);
      await document.close();
    });

    it('answers a repeated pattern without querying DuckDB again', async() => {
      const document = await openDuckDB(triplePath, DF);
      const query = jest.spyOn((<any> document).connection, 'runAndReadAll');
      const pattern: [RDF.Term, RDF.Term, RDF.Term] = [
        DF.variable('s'),
        DF.namedNode('urn:p'),
        DF.variable('o'),
      ];
      await expect(document.countPattern(...pattern)).resolves.toEqual({ totalCount: 5, hasExactCount: true });
      await expect(document.countPattern(...pattern)).resolves.toEqual({ totalCount: 5, hasExactCount: true });
      expect(query).toHaveBeenCalledTimes(1);
      await document.close();
    });

    it('collapses concurrent probes for the same pattern onto one query', async() => {
      const document = await openDuckDB(triplePath, DF);
      const query = jest.spyOn((<any> document).connection, 'runAndReadAll');
      const counts = await Promise.all(Array.from({ length: 8 }, () =>
        document.countPattern(DF.variable('s'), DF.variable('p'), DF.variable('o'))));
      expect(counts.every(count => count.totalCount === 5)).toBe(true);
      expect(query).toHaveBeenCalledTimes(1);
      await document.close();
    });

    it('does not remember a failed lookup', async() => {
      const document = await openDuckDB(triplePath, DF);
      const failure = new Error('DuckDB unavailable');
      const query = jest.spyOn((<any> document).connection, 'runAndReadAll')
        .mockRejectedValueOnce(failure);
      const pattern: [RDF.Term, RDF.Term, RDF.Term] = [
        DF.variable('s'),
        DF.variable('p'),
        DF.variable('o'),
      ];
      await expect(document.countPattern(...pattern)).rejects.toBe(failure);
      await expect(document.countPattern(...pattern))
        .resolves.toEqual({ totalCount: 5, hasExactCount: true });
      expect(query).toHaveBeenCalledTimes(2);
      await document.close();
    });
  });

  // These tests look into how the native backend works, and pin down what the DuckDB tests above do for it.
  describe('native internals', () => {
    const openNative = async(path: string, cache?: ChunkCache<IColumnChunkData>): Promise<CottasDocument> =>
      openCottasDocument(path, DF, { backend: 'native', cache });
    const patternOf = (subject: RDF.Term, predicate: RDF.Term, object: RDF.Term, graph: RDF.Term = DF.defaultGraph()) =>
      ({ subject, predicate, object, graph });
    const row = (values: Record<string, RDF.Term>): CottasBoundRow => new Map(Object.entries(values));
    const drain = async<T>(cursor: ICottasCursor<T>): Promise<T[]> => {
      const all: T[] = [];
      for (let batch = await cursor.read(2); batch.length > 0; batch = await cursor.read(2)) {
        all.push(...batch);
      }
      await cursor.close();
      return all;
    };
    /** Record the file each index lookup reads, relative to the fixture directory. */
    const spyOnLookups = (): string[] => {
      const used: string[] = [];
      const real = SortedIndex.prototype.tryRanges;
      jest.spyOn(SortedIndex.prototype, 'tryRanges').mockImplementation(function(this: SortedIndex, ...args) {
        const ranges = real.apply(this, args);
        // A lookup that first has to load data is attempted again once it is loaded; count it once.
        if (!(ranges instanceof MissingChunk)) {
          used.push(this.file.path.replace(`${temporaryDirectory}/`, ''));
        }
        return ranges;
      });
      return used;
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('answers each pattern shape from the index whose leading components are bound', async() => {
      const document = await openNative(indexedPath);
      const used = spyOnLookups();
      const S = DF.namedNode('urn:s1');
      const P = DF.namedNode('urn:p1');
      const O = DF.namedNode('urn:o5');
      const v = DF.variable('v');
      for (const pattern of <[RDF.Term, RDF.Term, RDF.Term][]>[
        [ S, v, v ],
        [ v, P, v ],
        [ v, v, O ],
        [ S, P, v ],
        [ v, P, O ],
        [ O, v, v ],
        [ v, v, v ],
      ]) {
        await document.countPattern(...pattern);
      }
      expect(used).toEqual([
        'indexed.cottas',
        'indexed.posg.cottas',
        'indexed.ospg.cottas',
        'indexed.cottas',
        'indexed.posg.cottas',
        'indexed.cottas',
        'indexed.cottas',
      ]);
      await document.close();
    });

    it('uses only the primary file when no sibling indexes are present', async() => {
      const document = await openNative(triplePath);
      const used = spyOnLookups();
      await document.countPattern(DF.variable('s'), DF.namedNode('urn:p'), DF.variable('o'));
      expect(used).toEqual([ 'triples.cottas' ]);
      await document.close();
    });

    it('uses whichever sibling indexes happen to be present', async() => {
      const primary = join(temporaryDirectory, 'native-partial.cottas');
      const rows: unknown[][] = [[ '<urn:s1>', '<urn:p1>', '<urn:o1>' ], [ '<urn:s2>', '<urn:p2>', '<urn:o2>' ]];
      await createParquet(primary, 's VARCHAR, p VARCHAR, o VARCHAR', rows);
      const spo = 's VARCHAR, p VARCHAR, o VARCHAR';
      await createParquet(join(temporaryDirectory, 'native-partial.ospg.cottas'), spo, rows);
      const document = await openNative(primary);
      const used = spyOnLookups();
      await document.countPattern(DF.variable('s'), DF.variable('p'), DF.namedNode('urn:o2'));
      await document.countPattern(DF.variable('s'), DF.namedNode('urn:p1'), DF.variable('o'));
      expect(used).toEqual([ 'native-partial.ospg.cottas', 'native-partial.cottas' ]);
      await document.close();
    });

    it('looks rows of a bound join up by the index their terms lead, like constants', async() => {
      const document = await openNative(indexedPath);
      const used = spyOnLookups();
      await drain(await document.openBoundJoin(BF, [
        patternOf(DF.variable('s'), DF.namedNode('urn:p1'), DF.variable('o')),
      ], [ row({ s: DF.namedNode('urn:s2') }) ]));
      // Unlike DuckDB, which prefers constants, the row's subject leads a lookup as a constant would,
      // both when the join is planned and when it runs.
      expect(used).toEqual([ 'indexed.cottas', 'indexed.cottas' ]);
      await document.close();
    });

    it('answers a repeated pattern without counting it again', async() => {
      const document = await openNative(triplePath);
      const lookups = jest.spyOn(SortedIndex.prototype, 'tryRanges');
      await document.countPattern(DF.variable('x'), DF.namedNode('urn:other'), DF.variable('y'));
      lookups.mockClear();
      const pattern: [RDF.Term, RDF.Term, RDF.Term] = [ DF.variable('s'), DF.namedNode('urn:p'), DF.variable('o') ];
      await expect(document.countPattern(...pattern)).resolves.toEqual({ totalCount: 5, hasExactCount: true });
      await expect(document.countPattern(...pattern)).resolves.toEqual({ totalCount: 5, hasExactCount: true });
      expect(lookups).toHaveBeenCalledTimes(1);
      await document.close();
    });

    it('collapses concurrent probes for the same pattern onto one count', async() => {
      const document = await openNative(triplePath);
      // With the data loaded, a count is one lookup.
      await document.countPattern(DF.variable('x'), DF.namedNode('urn:other'), DF.variable('y'));
      const lookups = jest.spyOn(SortedIndex.prototype, 'tryRanges');
      const counts = await Promise.all(Array.from({ length: 8 }, () =>
        document.countPattern(DF.variable('s'), DF.variable('p'), DF.variable('o'))));
      expect(counts.every(count => count.totalCount === 5)).toBe(true);
      expect(lookups).toHaveBeenCalledTimes(1);
      await document.close();
    });

    it('does not remember a failed count', async() => {
      // A cache of its own, so the first count has to read the file.
      const document = await openNative(triplePath, new ChunkCache(1024 * 1024));
      const failure = new Error('disk unavailable');
      jest.spyOn(ParquetFile.prototype, 'readColumnChunk').mockRejectedValueOnce(failure);
      const pattern: [RDF.Term, RDF.Term, RDF.Term] = [ DF.variable('s'), DF.namedNode('urn:p'), DF.variable('o') ];
      await expect(document.countPattern(...pattern)).rejects.toBe(failure);
      await expect(document.countPattern(...pattern)).resolves.toEqual({ totalCount: 5, hasExactCount: true });
      await document.close();
    });

    it('shares decoded data across documents through one cache', async() => {
      const cache = new ChunkCache<IColumnChunkData>(1024 * 1024);
      const first = await openNative(chainPath, cache);
      const second = await openNative(chainPath, cache);
      const read = jest.spyOn(ParquetFile.prototype, 'readColumnChunk');
      const pattern: [RDF.Term, RDF.Term, RDF.Term, RDF.Term] =
        [ DF.namedNode('urn:a'), DF.variable('p'), DF.variable('o'), DF.defaultGraph() ];
      await first.searchBindings(BF, ...pattern, { offset: 0, limit: 10 });
      const reads = read.mock.calls.length;
      expect(reads).toBeGreaterThan(0);
      await second.searchBindings(BF, ...pattern, { offset: 0, limit: 10 });
      expect(read).toHaveBeenCalledTimes(reads);
      await first.close();
      await second.close();
    });

    it('uses one file per index order, preferring the primary file', async() => {
      const primary = join(temporaryDirectory, 'claims.cottas');
      const rows: unknown[][] = [[ '<urn:s1>', '<urn:p1>', '<urn:o1>' ], [ '<urn:s2>', '<urn:p2>', '<urn:o2>' ]];
      await createParquet(primary, 's VARCHAR, p VARCHAR, o VARCHAR', rows);
      // A sibling whose metadata says it is ordered like the primary file is not an index of its own.
      const spo = 's VARCHAR, p VARCHAR, o VARCHAR';
      await createParquet(join(temporaryDirectory, 'claims.posg.cottas'), spo, rows, 'spog');
      const document = await openNative(primary);
      const used = spyOnLookups();
      await document.countPattern(DF.variable('s'), DF.namedNode('urn:p1'), DF.variable('o'));
      expect(used).toEqual([ 'claims.cottas' ]);
      await document.close();
    });

    it('stops a page at its limit between two runs', async() => {
      const document = await openNative(indexedPath);
      const first = { offset: 0, limit: 1 };
      const page = await document
        .searchBindings(BF, DF.variable('s'), DF.variable('p'), DF.namedNode('urn:o5'), undefined, first);
      expect(page.bindings).toHaveLength(1);
      // A literal with two spellings is found as two runs of the object-first index.
      const spellings = await openNative(join(temporaryDirectory, 'spellings.cottas'));
      const { bindings } = await spellings
        .searchBindings(BF, DF.variable('s'), DF.variable('p'), DF.literal('plain'), undefined, first);
      expect(bindings).toHaveLength(1);
      await spellings.close();
      await document.close();
    });

    it('pages through a pattern over an unsorted file by scanning', async() => {
      const document = await openNative(triplePath);
      const pages = await Promise.all([ 0, 1 ].map(async offset => (await document.searchBindings(
        BF,
        DF.namedNode('urn:same'),
        DF.variable('p'),
        DF.variable('o'),
        undefined,
        { offset, limit: 1 },
      )).bindings));
      expect(pages.map(page => page.length)).toEqual([ 1, 0 ]);
      await document.close();
    });

    it('closes its files when the document is closed', async() => {
      const close = jest.spyOn(ParquetFile.prototype, 'close');
      const document = await openNative(indexedPath);
      await document.close();
      expect(close).toHaveBeenCalledTimes(3);
      await document.close();
      expect(close).toHaveBeenCalledTimes(3);
    });

    it('closes the files it opened when a sibling index is invalid', async() => {
      const primary = join(temporaryDirectory, 'native-mismatch.cottas');
      await createParquet(primary, 's VARCHAR, p VARCHAR, o VARCHAR', [[ '<urn:s>', '<urn:p>', '<urn:o>' ]]);
      await createParquet(
        join(temporaryDirectory, 'native-mismatch.posg.cottas'),
        's VARCHAR, p VARCHAR, o VARCHAR, g VARCHAR',
        [[ '<urn:s>', '<urn:p>', '<urn:o>', null ]],
      );
      const close = jest.spyOn(ParquetFile.prototype, 'close');
      await expect(openNative(primary)).rejects.toThrow('but the primary file has');
      expect(close).toHaveBeenCalledTimes(2);
    });

    it('stops a join that is being read when the document is closed', async() => {
      const document = await openNative(chainPath);
      const cursor = await document.openJoin(BF, [ patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o')) ]);
      await document.close();
      await expect(cursor.read(10)).resolves.toEqual([]);
      await cursor.close();
    });

    it('rejects every operation once closed', async() => {
      const document = await openNative(chainPath);
      await document.close();
      const pattern = [ patternOf(DF.variable('s'), DF.variable('p'), DF.variable('o')) ];
      await expect(document.countJoin(pattern)).rejects.toThrow('is closed');
      await expect(document.openJoin(BF, pattern)).rejects.toThrow('is closed');
      await expect(document.openBoundJoin(BF, pattern, [])).rejects.toThrow('is closed');
      await expect(document.openFilterJoin(BF, pattern, [])).rejects.toThrow('is closed');
      await expect(document.searchBindings(BF, DF.variable('s'), DF.variable('p'), DF.variable('o'), undefined, {
        offset: 0,
        limit: 1,
      })).rejects.toThrow('is closed');
    });
  });

  describe('CardinalityCache', () => {
    it('evicts the least recently used entry beyond its bound', async() => {
      const cache = new CardinalityCache<number>(2);
      cache.set('a', Promise.resolve(1));
      cache.set('b', Promise.resolve(2));
      // Touching 'a' makes 'b' the least recently used entry.
      await expect(cache.get('a')).resolves.toBe(1);
      cache.set('c', Promise.resolve(3));
      expect(cache.get('b')).toBeUndefined();
      await expect(cache.get('a')).resolves.toBe(1);
      await expect(cache.get('c')).resolves.toBe(3);
    });

    it('leaves a replacement entry alone when the entry it replaced fails', async() => {
      const cache = new CardinalityCache<number>(4);
      const failing = Promise.reject(new Error('stale'));
      cache.set('k', failing);
      cache.set('k', Promise.resolve(7));
      await expect(failing).rejects.toThrow('stale');
      await expect(cache.get('k')).resolves.toBe(7);
    });

    it('drops rejected entries and can be cleared', async() => {
      const cache = new CardinalityCache<number>(4);
      const rejected = Promise.reject(new Error('nope'));
      cache.set('bad', rejected);
      await expect(rejected).rejects.toThrow('nope');
      expect(cache.get('bad')).toBeUndefined();

      cache.set('good', Promise.resolve(1));
      cache.clear();
      expect(cache.get('good')).toBeUndefined();
    });
  });
});

async function createParquet(path: string, schema: string, rows: unknown[][], index?: string): Promise<void> {
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  try {
    await connection.run(`CREATE TABLE data (${schema})`);
    for (const row of rows) {
      const placeholders = row.map((_value, index) => `$value${index}`).join(', ');
      await connection.run(
        `INSERT INTO data VALUES (${placeholders})`,
        Object.fromEntries(row.map((value, index) => [ `value${index}`, value ])),
      );
    }
    await connection.run(`COPY data TO $path (FORMAT PARQUET${index ? `, KV_METADATA { index: '${index}' }` : ''})`, { path });
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}
