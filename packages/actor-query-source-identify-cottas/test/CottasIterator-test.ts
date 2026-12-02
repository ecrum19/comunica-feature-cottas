import { BindingsFactory } from '@comunica/utils-bindings-factory';
import { MetadataValidationState } from '@comunica/utils-metadata';
import type * as RDF from '@rdfjs/types';
import arrayifyStream from 'arrayify-stream';
import { DataFactory } from 'rdf-data-factory';
import { CottasIterator } from '../lib/CottasIterator';
import { CottasJoinIterator } from '../lib/CottasJoinIterator';
import { MockedCottasDocument } from './MockedCottasDocument';
import '@comunica/utils-jest';

const quad = require('rdf-quad');

const DF = new DataFactory<RDF.BaseQuad>();
const BF = new BindingsFactory(DF);

describe('CottasIterator', () => {
  let cottasDocument: any;

  beforeEach(() => {
    cottasDocument = new MockedCottasDocument([
      quad('s1', 'p1', 'o1'),
      quad('s1', 'p1', 'o2'),
      quad('s1', 'p2', 'o1'),
      quad('s1', 'p2', 'o2'),
      quad('s2', 'p1', 'o1'),
      quad('s2', 'p1', 'o2'),
      quad('s2', 'p2', 'o1'),
      quad('s2', 'p2', 'o2'),
    ]);
  });

  it('should be instantiatable', () => {
    expect(() => new CottasIterator(
      cottasDocument,
      BF,
      DF.namedNode('s1'),
      DF.namedNode('p1'),
      DF.namedNode('o1'),
      { autoStart: false },
    )).not.toThrow();
  });

  it('should return the correct stream for ? ? ?', async() => {
    await expect(new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      {},
    )).toEqualBindingsStream([
      BF.fromRecord({
        s: DF.namedNode('s1'),
        p: DF.namedNode('p1'),
        o: DF.namedNode('o1'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s1'),
        p: DF.namedNode('p1'),
        o: DF.namedNode('o2'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s1'),
        p: DF.namedNode('p2'),
        o: DF.namedNode('o1'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s1'),
        p: DF.namedNode('p2'),
        o: DF.namedNode('o2'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s2'),
        p: DF.namedNode('p1'),
        o: DF.namedNode('o1'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s2'),
        p: DF.namedNode('p1'),
        o: DF.namedNode('o2'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s2'),
        p: DF.namedNode('p2'),
        o: DF.namedNode('o1'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s2'),
        p: DF.namedNode('p2'),
        o: DF.namedNode('o2'),
      }),
    ]);
  });

  it('should return the correct stream for s1 ? ?', async() => {
    await expect(new CottasIterator(
      cottasDocument,
      BF,
      DF.namedNode('s1'),
      DF.variable('p'),
      DF.variable('o'),
      {},
    )).toEqualBindingsStream([
      BF.fromRecord({
        p: DF.namedNode('p1'),
        o: DF.namedNode('o1'),
      }),
      BF.fromRecord({
        p: DF.namedNode('p1'),
        o: DF.namedNode('o2'),
      }),
      BF.fromRecord({
        p: DF.namedNode('p2'),
        o: DF.namedNode('o1'),
      }),
      BF.fromRecord({
        p: DF.namedNode('p2'),
        o: DF.namedNode('o2'),
      }),
    ]);
  });

  it('should return the correct stream for ? p1 ?', async() => {
    await expect(new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.namedNode('p1'),
      DF.variable('o'),
      {},
    )).toEqualBindingsStream([
      BF.fromRecord({
        s: DF.namedNode('s1'),
        o: DF.namedNode('o1'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s1'),
        o: DF.namedNode('o2'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s2'),
        o: DF.namedNode('o1'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s2'),
        o: DF.namedNode('o2'),
      }),
    ]);
  });

  it('should return the correct stream for s1 p1 ?', async() => {
    await expect(new CottasIterator(
      cottasDocument,
      BF,
      DF.namedNode('s1'),
      DF.namedNode('p1'),
      DF.variable('o'),
      {},
    )).toEqualBindingsStream([
      BF.fromRecord({
        o: DF.namedNode('o1'),
      }),
      BF.fromRecord({
        o: DF.namedNode('o2'),
      }),
    ]);
  });

  it('should return the correct stream for ? p1 o1', async() => {
    await expect(new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.namedNode('p1'),
      DF.namedNode('o1'),
      {},
    )).toEqualBindingsStream([
      BF.fromRecord({
        s: DF.namedNode('s1'),
      }),
      BF.fromRecord({
        s: DF.namedNode('s2'),
      }),
    ]);
  });

  it('should return the correct stream for s1 p1 o1', async() => {
    await expect(new CottasIterator(
      cottasDocument,
      BF,
      DF.namedNode('s1'),
      DF.namedNode('p1'),
      DF.namedNode('o1'),
      {},
    )).toEqualBindingsStream([
      BF.fromRecord({}),
    ]);
  });

  it('should enforce repeated-variable equality and expose each variable once', async() => {
    const repeated = DF.variable('term');
    const iterator = new CottasIterator(
      cottasDocument,
      BF,
      repeated,
      DF.namedNode('p1'),
      repeated,
      { maxBufferSize: 2 },
    );
    await expect(iterator).toEqualBindingsStream([]);
    await expect(new Promise(resolve => iterator.getProperty('metadata', resolve))).resolves.toMatchObject({
      variables: [{ variable: repeated, canBeUndef: false }],
    });
  });

  it('should page through results without skipping or duplicating rows', async() => {
    const iterator = new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      { maxBufferSize: 2 },
    );
    await expect(iterator).toEqualBindingsStream([
      BF.fromRecord({ s: DF.namedNode('s1'), p: DF.namedNode('p1'), o: DF.namedNode('o1') }),
      BF.fromRecord({ s: DF.namedNode('s1'), p: DF.namedNode('p1'), o: DF.namedNode('o2') }),
      BF.fromRecord({ s: DF.namedNode('s1'), p: DF.namedNode('p2'), o: DF.namedNode('o1') }),
      BF.fromRecord({ s: DF.namedNode('s1'), p: DF.namedNode('p2'), o: DF.namedNode('o2') }),
      BF.fromRecord({ s: DF.namedNode('s2'), p: DF.namedNode('p1'), o: DF.namedNode('o1') }),
      BF.fromRecord({ s: DF.namedNode('s2'), p: DF.namedNode('p1'), o: DF.namedNode('o2') }),
      BF.fromRecord({ s: DF.namedNode('s2'), p: DF.namedNode('p2'), o: DF.namedNode('o1') }),
      BF.fromRecord({ s: DF.namedNode('s2'), p: DF.namedNode('p2'), o: DF.namedNode('o2') }),
    ]);
  });

  it('should request buffer-sized pages when no page size is configured', async() => {
    const limits: number[] = [];
    const searchBindings = cottasDocument.searchBindings.bind(cottasDocument);
    jest.spyOn(cottasDocument, 'searchBindings').mockImplementation((...args: any[]) => {
      limits.push(args[5].limit);
      return searchBindings(...args);
    });
    const iterator = new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      { maxBufferSize: 2 },
    );
    await arrayifyStream(iterator);
    expect(limits.length).toBeGreaterThan(1);
    expect(Math.max(...limits)).toBeLessThanOrEqual(2);
  });

  it('should request growing pages up to the configured page size', async() => {
    const limits: number[] = [];
    const searchBindings = cottasDocument.searchBindings.bind(cottasDocument);
    jest.spyOn(cottasDocument, 'searchBindings').mockImplementation((...args: any[]) => {
      limits.push(args[5].limit);
      return searchBindings(...args);
    });
    const iterator = new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      { maxBufferSize: 2, pageSize: 8 },
    );
    const bindings = await arrayifyStream(iterator);

    // All eight triples are still returned exactly once.
    expect(bindings).toHaveLength(8);

    // Pages grow instead of staying at the buffer size, and never exceed the configured page size.
    expect(limits[0]).toBeLessThanOrEqual(2);
    expect(limits.at(-1)).toBeGreaterThan(limits[0]);
    expect(Math.max(...limits)).toBeLessThanOrEqual(8);
    for (let i = 1; i < limits.length; i++) {
      expect(limits[i]).toBeGreaterThanOrEqual(limits[i - 1]);
    }
  });

  it('should page correctly when the page size is smaller than the buffer size', async() => {
    await expect(new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.namedNode('p1'),
      DF.variable('o'),
      { maxBufferSize: 4, pageSize: 1 },
    )).toEqualBindingsStream([
      BF.fromRecord({ s: DF.namedNode('s1'), o: DF.namedNode('o1') }),
      BF.fromRecord({ s: DF.namedNode('s1'), o: DF.namedNode('o2') }),
      BF.fromRecord({ s: DF.namedNode('s2'), o: DF.namedNode('o1') }),
      BF.fromRecord({ s: DF.namedNode('s2'), o: DF.namedNode('o2') }),
    ]);
  });

  it('should fall back to a default graph term when no graph is given', () => {
    const iterator = new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      { autoStart: false },
    );
    const graph = (<any> iterator).graph;
    expect(graph.termType).toBe('DefaultGraph');
    expect(graph.value).toBe('');
    expect(graph.equals(DF.defaultGraph())).toBe(true);
    expect(graph.equals(DF.namedNode('urn:g'))).toBe(false);
    expect(graph.equals(undefined)).toBe(false);
  });

  it('should forward the union default graph flag to the document', async() => {
    const seen: (boolean | undefined)[] = [];
    const searchBindings = cottasDocument.searchBindings.bind(cottasDocument);
    jest.spyOn(cottasDocument, 'searchBindings').mockImplementation((...args: any[]) => {
      seen.push(args[5].unionDefaultGraph);
      return searchBindings(...args);
    });
    const countPattern = jest.spyOn(cottasDocument, 'countPattern');
    const iterator = new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      { unionDefaultGraph: true },
    );
    await arrayifyStream(iterator);
    expect(seen.every(flag => flag === true)).toBe(true);
    expect(countPattern).toHaveBeenCalledWith(
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      expect.anything(),
      { unionDefaultGraph: true },
    );
  });

  it('should default the union default graph flag to false', async() => {
    const seen: (boolean | undefined)[] = [];
    const searchBindings = cottasDocument.searchBindings.bind(cottasDocument);
    jest.spyOn(cottasDocument, 'searchBindings').mockImplementation((...args: any[]) => {
      seen.push(args[5].unionDefaultGraph);
      return searchBindings(...args);
    });
    await arrayifyStream(new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      {},
    ));
    expect(seen.every(flag => flag === false)).toBe(true);
  });

  it('should not return anything when the document is closed', async() => {
    cottasDocument.close();
    await expect(new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      {},
    )).toEqualBindingsStream([]);
  });

  it('should resolve to an error if the document emits an error', async() => {
    const e = new Error('CottasIterator-test');
    cottasDocument.setError(e);
    await expect(arrayifyStream(new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      {},
    )))
      .rejects.toBe(e);
  });

  it('should expose the metadata property', async() => {
    const it = new CottasIterator(
      cottasDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      { autoStart: false },
    );
    const metadata = await new Promise(resolve => it.getProperty('metadata', resolve));
    expect(metadata).toEqual({
      state: new MetadataValidationState(),
      cardinality: { type: 'exact', value: 8 },
      variables: [
        { variable: DF.variable('s'), canBeUndef: false },
        { variable: DF.variable('p'), canBeUndef: false },
        { variable: DF.variable('o'), canBeUndef: false },
      ],
    });
  });

  it('should expose exact metadata for a single match', async() => {
    const it = new CottasIterator(
      cottasDocument,
      BF,
      DF.namedNode('s1'),
      DF.namedNode('p1'),
      DF.namedNode('o1'),
      { autoStart: false },
    );
    const metadata = await new Promise(resolve => it.getProperty('metadata', resolve));
    expect(metadata).toEqual({
      state: new MetadataValidationState(),
      cardinality: { type: 'exact', value: 1 },
      variables: [],
    });
  });

  it('should expose estimated metadata when the adapter only has an estimate', async() => {
    const estimatedDocument = new MockedCottasDocument([
      quad('s1', 'p1', 'o1'),
    ], false);
    const it = new CottasIterator(
      estimatedDocument,
      BF,
      DF.variable('s'),
      DF.variable('p'),
      DF.variable('o'),
      { autoStart: false },
    );
    await expect(new Promise(resolve => it.getProperty('metadata', resolve))).resolves.toMatchObject({
      cardinality: { type: 'estimate', value: 1 },
    });
  });
});

describe('CottasJoinIterator', () => {
  let cottasDocument: any;
  const pattern = (s: string, p: string, o: string): any => ({
    subject: DF.variable(s),
    predicate: DF.namedNode(p),
    object: DF.variable(o),
    graph: DF.defaultGraph(),
  });
  const chain = [ pattern('x', 'knows', 'y'), pattern('y', 'knows', 'z') ];
  const variables = [ 'x', 'y', 'z' ].map(name => ({ variable: DF.variable(name), canBeUndef: false }));

  beforeEach(() => {
    cottasDocument = new MockedCottasDocument([
      quad('a', 'knows', 'b'),
      quad('b', 'knows', 'c'),
      quad('c', 'knows', 'd'),
    ]);
  });

  it('should stream the join solutions', async() => {
    await expect(new CottasJoinIterator(cottasDocument, BF, chain, variables, { maxBufferSize: 1 }))
      .toEqualBindingsStream([
        BF.fromRecord({ x: DF.namedNode('a'), y: DF.namedNode('b'), z: DF.namedNode('c') }),
        BF.fromRecord({ x: DF.namedNode('b'), y: DF.namedNode('c'), z: DF.namedNode('d') }),
      ]);
  });

  it('should expose exact cardinality metadata', async() => {
    const it = new CottasJoinIterator(cottasDocument, BF, chain, variables, { autoStart: false });
    await expect(new Promise(resolve => it.getProperty('metadata', resolve))).resolves.toMatchObject({
      cardinality: { type: 'exact', value: 2 },
      variables,
    });
  });

  it('should not return anything when the document is closed', async() => {
    await cottasDocument.close();
    await expect(new CottasJoinIterator(cottasDocument, BF, chain, variables, {}))
      .toEqualBindingsStream([]);
  });

  it('should expose estimated cardinality when the adapter only estimates', async() => {
    const estimating = new MockedCottasDocument([ quad('a', 'knows', 'b'), quad('b', 'knows', 'c') ], false);
    const it = new CottasJoinIterator(estimating, BF, chain, variables, { autoStart: false });
    await expect(new Promise(resolve => it.getProperty('metadata', resolve))).resolves.toMatchObject({
      cardinality: { type: 'estimate', value: 1 },
    });
  });

  it('should count and stream a join in one evaluation where the document can', async() => {
    const count = jest.spyOn(cottasDocument, 'countJoin');
    const open = jest.spyOn(cottasDocument, 'openJoin');
    cottasDocument.openCountedJoin = async(...args: any[]) => ({
      cursor: await cottasDocument.openJoin(...args),
      count: Promise.resolve({ totalCount: 2, hasExactCount: true }),
    });
    const it = new CottasJoinIterator(cottasDocument, BF, chain, variables, {});
    await expect(new Promise(resolve => it.getProperty('metadata', resolve))).resolves.toMatchObject({
      cardinality: { type: 'exact', value: 2 },
    });
    await expect(it).toEqualBindingsStream([
      BF.fromRecord({ x: DF.namedNode('a'), y: DF.namedNode('b'), z: DF.namedNode('c') }),
      BF.fromRecord({ x: DF.namedNode('b'), y: DF.namedNode('c'), z: DF.namedNode('d') }),
    ]);
    expect(count).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('should propagate a failure to open a counted join', async() => {
    const error = new Error('CottasJoinIterator-counted');
    cottasDocument.openCountedJoin = async() => {
      throw error;
    };
    const it = new CottasJoinIterator(cottasDocument, BF, chain, variables, { autoStart: false });
    await expect(new Promise((resolve, reject) => {
      it.on('error', reject);
      it.on('end', resolve);
      it.on('data', () => {
        // Drain.
      });
    })).rejects.toBe(error);
  });

  it('should propagate a cardinality failure', async() => {
    const error = new Error('CottasJoinIterator-count');
    cottasDocument.setError(error);
    const it = new CottasJoinIterator(cottasDocument, BF, chain, variables, { autoStart: false });
    await expect(new Promise((resolve, reject) => {
      it.on('error', reject);
      it.on('end', resolve);
      it.read();
    })).rejects.toBe(error);
  });

  it('should propagate a read failure', async() => {
    const error = new Error('CottasJoinIterator-read');
    const it = new CottasJoinIterator(cottasDocument, BF, chain, variables, {});
    jest.spyOn(cottasDocument, 'openJoin').mockRejectedValue(error);
    await expect(arrayifyStream(it)).rejects.toBe(error);
  });

  it('should release the cursor when the consumer stops early', async() => {
    const it = new CottasJoinIterator(cottasDocument, BF, chain, variables, { maxBufferSize: 1 });
    await new Promise(resolve => it.once('data', resolve));
    it.destroy();
    await new Promise(resolve => setImmediate(resolve));
    expect(cottasDocument.joinClosed).toBe(true);
  });
});
