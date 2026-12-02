import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { ChunkCache } from '../../lib/native/ChunkCache';
import type { IIndexKey } from '../../lib/native/SortedIndex';
import { MissingChunk, SortedIndex, withChunks } from '../../lib/native/SortedIndex';
import type { ColumnChunk } from '../../lib/parquet/ColumnChunk';
import { ParquetFile } from '../../lib/parquet/ParquetFile';

/** Triples with repeated subjects and predicates, odd characters, and language tags in every case. */
function triples(): string[][] {
  const rows: string[][] = [];
  const subjects = [ '<urn:a>', '<urn:b>', '<urn:\u{1F600}>', '<urn:>', '_:b1' ];
  const predicates = [ '<urn:p1>', '<urn:p2>' ];
  const objects = [ '"hi"@en', '"hi"@EN', '"hi"@en-gb', '"hi"', '"hip"@en', '<urn:o>', '"\u{1F600}"' ];
  for (const [ s, subject ] of subjects.entries()) {
    for (const [ p, predicate ] of predicates.entries()) {
      for (const [ o, object ] of objects.entries()) {
        if ((s + p + o) % 3 !== 0) {
          rows.push([ subject, predicate, object ]);
        }
      }
    }
  }
  return rows;
}

describe('SortedIndex', () => {
  let directory: string;
  let instance: DuckDBInstance;
  let sortedPath: string;
  let shuffledPath: string;
  let objectsPath: string;

  beforeAll(async() => {
    directory = await mkdtemp(join(tmpdir(), 'comunica-cottas-index-test-'));
    instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    await connection.run('CREATE TABLE data (s VARCHAR, p VARCHAR, o VARCHAR)');
    for (const [ s, p, o ] of triples()) {
      await connection.run('INSERT INTO data VALUES ($s, $p, $o)', { s, p, o });
    }
    // DuckDB writes row groups of at least 2048 rows, so it takes a few thousand rows to get several.
    await connection.run(`INSERT INTO data SELECT '<urn:g' || (i // 9) || '>', '<urn:p' || (i % 3) || '>',
      '"' || i || '"' FROM range(6000) r(i)`);
    sortedPath = join(directory, 'sorted.cottas');
    shuffledPath = join(directory, 'shuffled.cottas');
    objectsPath = join(directory, 'objects.cottas');
    // Several row groups, so runs cross their boundaries.
    await connection.run(`COPY (SELECT * FROM data ORDER BY s, p, o) TO '${sortedPath}' (FORMAT PARQUET, ROW_GROUP_SIZE 2048)`);
    await connection.run(`COPY (SELECT * FROM data ORDER BY o, s, p) TO '${objectsPath}' (FORMAT PARQUET, ROW_GROUP_SIZE 2048)`);
    await connection.run(`SELECT setseed(0.5)`);
    await connection.run(`COPY (SELECT * FROM data ORDER BY random()) TO '${shuffledPath}' (FORMAT PARQUET, ROW_GROUP_SIZE 2048)`);
    connection.closeSync();
  });

  afterAll(async() => {
    instance.closeSync();
    await rm(directory, { recursive: true });
  });

  async function index(path: string, order: ('s' | 'p' | 'o')[] = [ 's', 'p', 'o' ]): Promise<SortedIndex> {
    return new SortedIndex(await ParquetFile.open(path), order, new ChunkCache<ColumnChunk>(1024 * 1024));
  }

  /** The rows a lookup finds, read back as values of the index order's columns. */
  async function lookup(target: SortedIndex, keys: IIndexKey[][]): Promise<string[]> {
    const found: string[] = [];
    for (const range of await target.ranges(keys)) {
      const columns = await Promise.all(target.order.map(column => target.load(range.group, column)));
      for (let row = range.start; row < range.end; row++) {
        const values = columns.map(chunk => chunk.valueAt(row)!);
        if (range.exact || keys.every((alternatives, depth) => alternatives.some(key =>
          key.prefix ? values[depth].startsWith(key.value) : values[depth] === key.value))) {
          found.push(values.join(' '));
        }
      }
    }
    return found;
  }

  /** The rows DuckDB finds for the same lookup. */
  async function reference(path: string, columns: string[], keys: IIndexKey[][]): Promise<string[]> {
    const connection = await instance.connect();
    const conditions = keys.map((alternatives, depth) => `(${alternatives.map(key => key.prefix ?
      `starts_with(${columns[depth]}, '${key.value.replaceAll('\'', '\'\'')}')` :
      `${columns[depth]} = '${key.value.replaceAll('\'', '\'\'')}'`).join(' OR ')})`);
    const reader = await connection.runAndReadAll(`SELECT ${columns.join(', ')} FROM read_parquet('${path}')${
      conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''}`);
    connection.closeSync();
    return reader.getRows().map(row => row.join(' '));
  }

  const exact = (...values: string[]): IIndexKey[] => values.map(value => ({ value, prefix: false }));
  const SHAPES: [string, IIndexKey[][]][] = [
    [ 'nothing bound', []],
    [ 'a subject', [ exact('<urn:b>') ]],
    [ 'a subject spanning row groups', [ exact('<urn:g227>') ]],
    [ 'an astral subject', [ exact('<urn:\u{1F600}>') ]],
    [ 'a private use subject', [ exact('<urn:>') ]],
    [ 'a missing subject', [ exact('<urn:zzz>') ]],
    [ 'a subject before all others', [ exact('<urn:') ]],
    [ 'two spellings of a subject', [ exact('<urn:a>', '_:b1') ]],
    [ 'a subject and a predicate', [ exact('<urn:a>'), exact('<urn:p2>') ]],
    [ 'a full triple', [ exact('<urn:a>'), exact('<urn:p1>'), exact('"hi"@en-gb') ]],
    [ 'two alternatives at each level', [ exact('<urn:a>', '<urn:b>'), exact('<urn:p1>', '<urn:p2>') ]],
  ];

  describe('on a sorted file', () => {
    it.each(SHAPES)('finds exactly the rows with %s', async(_label, keys) => {
      const target = await index(sortedPath);
      expect((await lookup(target, keys)).sort())
        .toEqual((await reference(sortedPath, [ 's', 'p', 'o' ], keys)).sort());
      expect((await target.ranges(keys)).every(range => range.exact)).toBe(true);
    });

    it('finds the run of values starting with a prefix', async() => {
      const target = await index(objectsPath, [ 'o', 's', 'p' ]);
      for (const prefix of [ '"hi"@', '"hi', '<urn:', '"\u{1F600}', '"zzz' ]) {
        const keys = [[{ value: prefix, prefix: true }]];
        expect((await lookup(target, keys)).sort())
          .toEqual((await reference(objectsPath, [ 'o', 's', 'p' ], keys)).sort());
      }
    });

    it('skips row groups whose statistics rule a key out', async() => {
      const target = await index(sortedPath);
      const load = jest.spyOn(target, 'load');
      await target.ranges([ exact('<urn:a>') ]);
      const groups = new Set(load.mock.calls.map(([ group ]) => group));
      expect(groups.size).toBeLessThan(target.file.meta.rowGroups.length);
    });

    it('answers synchronously once its data is loaded', async() => {
      const target = await index(sortedPath);
      const keys = [ exact('<urn:b>'), exact('<urn:p1>') ];
      expect(target.tryRanges(keys, new Map())).toBeInstanceOf(MissingChunk);
      const ranges = await target.ranges(keys);
      expect(target.tryRanges(keys, new Map())).toEqual(ranges);
      await expect(target.isSorted(0)).resolves.toBe(true);
    });

    it('reports data it needs again after the cache dropped it', async() => {
      const cache = new ChunkCache<ColumnChunk>(1024 * 1024);
      const target = new SortedIndex(await ParquetFile.open(sortedPath), [ 's', 'p', 'o' ], cache);
      const keys = [ exact('<urn:b>'), exact('<urn:p1>') ];
      await target.ranges(keys);
      cache.clear();
      // The row groups are known to be sorted, so the lookup itself is what needs the data.
      expect(target.tryRanges(keys, new Map())).toBeInstanceOf(MissingChunk);
      expect(target.tryRanges([ exact('<urn:a>') ], new Map())).toBeInstanceOf(MissingChunk);
    });

    it('keeps the data it loaded for one lookup even if the cache cannot hold it', async() => {
      const file = await ParquetFile.open(sortedPath);
      const target = new SortedIndex(file, [ 's', 'p', 'o' ], new ChunkCache<ColumnChunk>(1));
      await expect(withChunks(loaded => target.tryRanges([ exact('<urn:b>') ], loaded))).resolves.not.toHaveLength(0);
    });
  });

  describe('on a shuffled file', () => {
    it.each(SHAPES)('still finds exactly the rows with %s, by scanning', async(_label, keys) => {
      const target = await index(shuffledPath);
      expect((await lookup(target, keys)).sort())
        .toEqual((await reference(shuffledPath, [ 's', 'p', 'o' ], keys)).sort());
    });

    it('marks its row groups unsorted', async() => {
      const target = await index(shuffledPath);
      const sorted = await Promise.all(target.file.meta.rowGroups.map((_group, group) => target.isSorted(group)));
      expect(sorted).toContain(false);
      expect((await target.ranges([ exact('<urn:a>') ])).some(range => !range.exact)).toBe(true);
    });
  });

  it('treats a run whose second component is out of order as unsorted', async() => {
    // Sorted by subject, but not by predicate within a subject.
    const path = join(directory, 'half-sorted.cottas');
    const connection = await instance.connect();
    await connection.run(`COPY (SELECT * FROM data ORDER BY s, p DESC) TO '${path}' (FORMAT PARQUET)`);
    connection.closeSync();
    const target = await index(path);
    await expect(target.isSorted(0)).resolves.toBe(true);
    const [ run ] = await target.ranges([ exact('<urn:a>') ]);
    await expect(target.isRunSorted(run, 1)).resolves.toBe(false);
    await expect(target.isRunSorted(run, 1)).resolves.toBe(false);
    const keys = [ exact('<urn:a>'), exact('<urn:p1>') ];
    expect((await target.ranges(keys)).every(range => !range.exact)).toBe(true);
    expect((await lookup(target, keys)).sort()).toEqual((await reference(path, [ 's', 'p', 'o' ], keys)).sort());
  });

  it('checks a run only once it is searched, and remembers runs found sorted', async() => {
    // Sorted, except for the predicates of one subject.
    const path = join(directory, 'one-run-unsorted.cottas');
    const connection = await instance.connect();
    await connection.run(`COPY (SELECT * FROM data ORDER BY s, CASE WHEN s = '<urn:a>' THEN p END DESC, p, o)
      TO '${path}' (FORMAT PARQUET)`);
    connection.closeSync();
    const cache = new ChunkCache<ColumnChunk>(1024 * 1024);
    const target = new SortedIndex(await ParquetFile.open(path), [ 's', 'p', 'o' ], cache);
    for (const keys of [[ exact('<urn:b>'), exact('<urn:p1>') ], [ exact('<urn:a>'), exact('<urn:p1>') ]]) {
      expect((await lookup(target, keys)).sort()).toEqual((await reference(path, [ 's', 'p', 'o' ], keys)).sort());
    }
    const [ sorted ] = await target.ranges([ exact('<urn:b>') ]);
    await expect(target.isRunSorted(sorted, 1)).resolves.toBe(true);
    expect((await target.ranges([ exact('<urn:b>'), exact('<urn:p1>') ])).every(range => range.exact)).toBe(true);
    expect((await target.ranges([ exact('<urn:a>'), exact('<urn:p1>') ])).every(range => !range.exact)).toBe(true);
    // A remembered run needs no data to be checked again, unlike a run never searched.
    const [ other ] = await target.ranges([ exact('<urn:g1>') ]);
    cache.clear();
    expect(target.tryIsRunSorted(sorted, 1, new Map())).toBe(true);
    expect(target.tryIsRunSorted(other, 1, new Map())).toBeInstanceOf(MissingChunk);
  });

  it('skips row groups whose statistics rule out a later key, before loading their data', async() => {
    // One subject over three row groups, each holding other predicates.
    const path = join(directory, 'one-subject.cottas');
    const connection = await instance.connect();
    await connection.run(`COPY (SELECT '<urn:s>' AS s, '<urn:p' || (i // 2048) || '>' AS p, '"' || i || '"' AS o
      FROM range(6144) r(i) ORDER BY s, p, o) TO '${path}' (FORMAT PARQUET, ROW_GROUP_SIZE 2048)`);
    connection.closeSync();
    const target = await index(path);
    expect(target.file.meta.rowGroups).toHaveLength(3);
    const load = jest.spyOn(target, 'load');
    const keys = [ exact('<urn:s>'), exact('<urn:p1>', '<urn:p9>') ];
    const ranges = await target.ranges(keys);
    expect(load.mock.calls.filter(([ , column ]) => column === 'p').map(([ group ]) => group)).toEqual([ 1 ]);
    expect(ranges).toEqual([{ group: 1, start: 0, end: 2048, exact: true }]);
    expect((await lookup(target, keys)).sort()).toEqual((await reference(path, [ 's', 'p', 'o' ], keys)).sort());
    // Once the data is loaded, it is searched instead.
    await target.load(0, 'p');
    expect(target.tryRanges(keys, new Map())).toEqual(ranges);
  });

  it('treats a run with a null value as unsorted', async() => {
    const path = join(directory, 'null-predicate.cottas');
    const connection = await instance.connect();
    await connection.run(`COPY (SELECT * FROM (VALUES ('<urn:a>', NULL, '<urn:o>'), ('<urn:b>', '<urn:p>', '<urn:o>'),
      ('<urn:b>', NULL, '<urn:o>')) t(s, p, o)) TO '${path}' (FORMAT PARQUET)`);
    connection.closeSync();
    const target = await index(path);
    await expect(target.isSorted(0)).resolves.toBe(true);
    for (const subject of [ '<urn:a>', '<urn:b>' ]) {
      const [ run ] = await target.ranges([ exact(subject) ]);
      await expect(target.isRunSorted(run, 1)).resolves.toBe(false);
    }
    const keys = [ exact('<urn:a>', '<urn:b>'), exact('<urn:p>') ];
    expect((await lookup(target, keys)).sort()).toEqual((await reference(path, [ 's', 'p', 'o' ], keys)).sort());
  });

  it('treats a row group with nulls as unsorted', async() => {
    const path = join(directory, 'nulls.cottas');
    const connection = await instance.connect();
    await connection.run(`COPY (SELECT * FROM (VALUES ('<urn:a>', '<urn:p>', '<urn:o>'), (NULL, '<urn:p>', '<urn:o>'),
      ('<urn:b>', NULL, '<urn:o>')) t(s, p, o)) TO '${path}' (FORMAT PARQUET)`);
    await connection.run(`COPY (SELECT * FROM (VALUES (NULL::VARCHAR, '<urn:p>', '<urn:o>'))
      t(s, p, o)) TO '${path}.first' (FORMAT PARQUET)`);
    connection.closeSync();
    for (const file of [ path, `${path}.first` ]) {
      const target = await index(file);
      await expect(target.isSorted(0)).resolves.toBe(false);
    }
  });

  it('forgets the runs of values once it has remembered too many', async() => {
    const target = await index(sortedPath);
    const known = await withChunks(loaded => target.tryLeadingRuns(exact('<urn:b>')[0], loaded));
    expect(target.tryLeadingRuns(exact('<urn:b>')[0], new Map())).toBe(known);
    for (let value = 0; value < 65_536; value++) {
      await withChunks(loaded => target.tryLeadingRuns(exact(`<urn:missing${value}>`)[0], loaded));
    }
    expect(target.tryLeadingRuns(exact('<urn:b>')[0], new Map())).not.toBe(known);
  });

  it('reports its row groups', async() => {
    const target = await index(sortedPath);
    expect(target.groupSize(0)).toBe(2048);
    expect(target.firstRow(1)).toBe(2048);
    expect(target.allRows()).toHaveLength(target.file.meta.rowGroups.length);
  });
});
