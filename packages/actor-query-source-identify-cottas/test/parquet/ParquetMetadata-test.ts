import type { IParquetColumnChunk } from '../../lib/parquet/ParquetMetadata';
import { mayContain, parseParquetMetadata } from '../../lib/parquet/ParquetMetadata';
import type { ThriftField } from '../mocks/ThriftWriter';
import { binary, bool, i32, i64, list, struct, structList, writeStruct } from '../mocks/ThriftWriter';

interface IColumnOptions {
  name?: string;
  type?: number;
  repetition?: number;
  converted?: number;
  logicalString?: boolean;
  children?: number;
}

/** A schema leaf, by default an optional UTF-8 byte array. */
function leaf(name: string, options: IColumnOptions = {}): Record<number, ThriftField> {
  const fields: Record<number, ThriftField> = { 4: binary(name) };
  fields[1] = i32(options.type ?? 6);
  if (options.repetition !== -1) {
    fields[3] = i32(options.repetition ?? 1);
  }
  if (options.converted !== -1) {
    fields[6] = i32(options.converted ?? 0);
  }
  if (options.logicalString) {
    fields[10] = struct({ 1: struct({}) });
  }
  if (options.children !== undefined) {
    fields[5] = i32(options.children);
  }
  return fields;
}

/** A column chunk's metadata, by default ZSTD and dictionary encoded, with statistics. */
function chunk(overrides: Record<number, ThriftField> = {}, statistics?: Record<number, ThriftField>):
Record<number, ThriftField> {
  return {
    2: i64(4),
    3: struct({
      1: i32(6),
      2: list(5, [ i32(8), i32(3) ]),
      3: list(8, [ binary('s') ]),
      4: i32(6),
      5: i64(3),
      6: i64(100),
      7: i64(50),
      9: i64(20),
      11: i64(4),
      ...statistics ? { 12: struct(statistics) } : {},
      ...overrides,
    }),
  };
}

/** A footer with columns `s`, `p`, `o` and the given parts replaced. */
function footer(options: {
  leaves?: Record<number, ThriftField>[];
  chunks?: Record<number, ThriftField>[];
  extra?: Record<number, ThriftField>;
} = {}): Buffer {
  const leaves = options.leaves ?? [ leaf('s'), leaf('p'), leaf('o') ];
  const chunks = options.chunks ?? leaves.map(() => chunk());
  return writeStruct({
    1: i32(1),
    2: structList([{ 4: binary('duckdb_schema'), 5: i32(leaves.length) }, ...leaves ]),
    3: i64(3),
    4: structList([{ 1: structList(chunks), 2: i64(100), 3: i64(3) }]),
    5: structList([{ 1: binary('index'), 2: binary('spog') }, { 1: binary('empty') }]),
    ...options.extra,
  });
}

describe('parseParquetMetadata', () => {
  it('reads columns, row groups, offsets and key/value metadata', () => {
    const meta = parseParquetMetadata(footer({
      leaves: [ leaf('s', { repetition: 0 }), leaf('p'), leaf('o'), leaf('g', { logicalString: true, converted: -1 }) ],
    }));
    expect(meta.columns).toEqual([ 's', 'p', 'o', 'g' ]);
    expect(meta.optional).toEqual(new Set([ 'p', 'o', 'g' ]));
    expect(meta.numRows).toBe(3);
    expect(meta.rowGroups).toHaveLength(1);
    expect(meta.rowGroups[0]).toMatchObject({ numRows: 3, firstRow: 0 });
    expect(meta.rowGroups[0].columns.s).toMatchObject({ column: 's', codec: 6, offset: 4, length: 50 });
    expect(meta.keyValue).toEqual(new Map([[ 'index', 'spog' ], [ 'empty', '' ]]));
  });

  it('starts a chunk at its data page when the dictionary offset is missing or zero', () => {
    const meta = parseParquetMetadata(footer({ chunks: [
      chunk({ 11: i64(0) }),
      chunk({ 11: i64(30) }),
      { 2: i64(4), 3: struct({
        1: i32(6),
        2: list(5, [ i32(0) ]),
        3: list(8, []),
        4: i32(0),
        5: i64(3),
        6: i64(1),
        7: i64(1),
        9: i64(20),
      }) },
    ]}));
    expect(meta.rowGroups[0].columns.s!.offset).toBe(20);
    expect(meta.rowGroups[0].columns.p!.offset).toBe(20);
    expect(meta.rowGroups[0].columns.o!.offset).toBe(20);
  });

  it('numbers rows across row groups', () => {
    const buffer = writeStruct({
      2: structList([{ 4: binary('schema'), 5: i32(3) }, leaf('s'), leaf('p'), leaf('o') ]),
      3: i64(10),
      4: structList([
        { 1: structList([ chunk(), chunk(), chunk() ]), 3: i64(4) },
        { 1: structList([ chunk(), chunk(), chunk() ]), 3: i64(6) },
      ]),
    });
    const meta = parseParquetMetadata(buffer);
    expect(meta.rowGroups.map(group => group.firstRow)).toEqual([ 0, 4 ]);
    expect(meta.keyValue.size).toBe(0);
  });

  it.each([
    [ 'missing columns', { leaves: [ leaf('s'), leaf('p') ]}, 'expected exactly the columns' ],
    [ 'unknown columns', { leaves: [ leaf('s'), leaf('p'), leaf('o'), leaf('x') ]}, 'but found s, p, o, x' ],
    [ 'duplicate columns', { leaves: [ leaf('s'), leaf('p'), leaf('o'), leaf('o') ]}, 'expected exactly the columns' ],
    [ 'integer columns', { leaves: [ leaf('s', { type: 1 }), leaf('p'), leaf('o') ]}, 'must be VARCHAR, not INT32' ],
    [ 'binary columns', { leaves: [ leaf('s', { converted: -1 }), leaf('p'), leaf('o') ]}, 'VARCHAR, not BLOB' ],
    [ 'unknown types', { leaves: [ leaf('s', { type: 42 }), leaf('p'), leaf('o') ]}, 'must be VARCHAR, not type 42' ],
    [ 'repeated columns', { leaves: [ leaf('s', { repetition: 2 }), leaf('p'), leaf('o') ]}, 'repeated columns' ],
    [ 'nested columns', { leaves: [ leaf('s', { children: 0 }), leaf('p'), leaf('o') ]}, 'feature nested columns' ],
    [ 'encrypted footers', { extra: { 8: struct({}) }}, 'feature encryption' ],
    [ 'encrypted columns', { chunks: [{ ...chunk(), 8: struct({}) }, chunk(), chunk() ]}, 'feature encryption' ],
    [ 'encrypted metadata', { chunks: [{ ...chunk(), 9: binary('x') }, chunk(), chunk() ]}, 'feature encryption' ],
    [ 'external chunks', { chunks: [{ ...chunk(), 1: binary('other.parquet') }, chunk(), chunk() ]}, 'external files' ],
    [ 'LZ4', { chunks: [ chunk({ 4: i32(7) }), chunk(), chunk() ]}, 'feature compression codec LZ4_RAW' ],
    [ 'unknown codecs', { chunks: [ chunk({ 4: i32(99) }), chunk(), chunk() ]}, 'feature compression codec 99' ],
    [ 'byte stream split', { chunks: [ chunk({ 2: list(5, [ i32(9) ]) }), chunk(), chunk() ]}, 'BYTE_STREAM_SPLIT' ],
    [ 'unknown encodings', { chunks: [ chunk({ 2: list(5, [ i32(99) ]) }), chunk(), chunk() ]}, 'feature encoding 99' ],
    [ 'missing chunks', { chunks: [ chunk(), chunk() ]}, 'row group has 2 column chunks for 3 columns' ],
  ])('rejects %s', (_label, options, message) => {
    expect(() => parseParquetMetadata(footer(options))).toThrow(message);
  });

  it('treats a column without a repetition as required', () => {
    expect(parseParquetMetadata(footer({ leaves: [ leaf('s', { repetition: -1 }), leaf('p'), leaf('o') ]})).optional)
      .toEqual(new Set([ 'p', 'o' ]));
  });

  it('rejects a root without children', () => {
    const buffer = writeStruct({
      2: structList([{ 4: binary('schema') }, leaf('s'), leaf('p'), leaf('o') ]),
      3: i64(0),
      4: list(12, []),
    });
    expect(() => parseParquetMetadata(buffer)).toThrow('feature nested columns');
  });

  it('rejects a schema of the wrong shape', () => {
    const nested = writeStruct({
      2: structList([{ 4: binary('schema'), 5: i32(1) }, leaf('s'), leaf('p'), leaf('o') ]),
      3: i64(0),
      4: list(12, []),
    });
    expect(() => parseParquetMetadata(nested)).toThrow('feature nested columns');
  });

  it.each([
    [ 'a list', { 2: i32(1) }, 'expected a list' ],
    [ 'an integer', { 3: binary('three') }, 'expected an integer' ],
  ])('rejects a footer field that is not %s', (_label, fields, message) => {
    const buffer = writeStruct({
      2: structList([{ 4: binary('schema'), 5: i32(3) }, leaf('s'), leaf('p'), leaf('o') ]),
      3: i64(0),
      4: list(12, []),
      ...fields,
    });
    expect(() => parseParquetMetadata(buffer)).toThrow(message);
  });

  it('rejects a column name that is not a string', () => {
    expect(() => parseParquetMetadata(footer({ leaves: [{ 4: i32(1) }, leaf('p'), leaf('o') ]})))
      .toThrow('expected a string');
  });

  describe('statistics', () => {
    const statsOf = (statistics: Record<number, ThriftField>, extra?: Record<number, ThriftField>):
    IParquetColumnChunk => parseParquetMetadata(footer({
      chunks: [ chunk({}, statistics), chunk(), chunk() ],
      extra,
    })).rowGroups[0].columns.s!;

    it('reads exact bounds in code point order', () => {
      expect(statsOf({ 5: binary('<urn:z>'), 6: binary('<urn:a>'), 7: bool(true), 8: bool(true) }))
        .toMatchObject({ min: '<urn:a>', max: '<urn:z>', maxIsExact: true });
      expect(statsOf({ 5: binary('<urn:z>'), 6: binary('<urn:a>') }))
        .toMatchObject({ min: '<urn:a>', max: '<urn:z>', maxIsExact: false });
    });

    it('ignores the deprecated signed statistics', () => {
      const stats = statsOf({ 1: binary('<urn:z>'), 2: binary('<urn:a>') });
      expect(stats.min).toBeUndefined();
      expect(stats.max).toBeUndefined();
    });

    it('uses statistics only under the type order, when column orders are given', () => {
      const bounds = { 5: binary('b'), 6: binary('a'), 7: bool(true) };
      const typeOrder = list(12, [ struct({ 1: struct({}) }), struct({ 1: struct({}) }), struct({ 1: struct({}) }) ]);
      expect(statsOf(bounds, { 7: typeOrder })).toMatchObject({ min: 'a', max: 'b' });
      const otherOrder = list(12, [ struct({ 2: struct({}) }) ]);
      const ignored = statsOf(bounds, { 7: otherOrder });
      expect(ignored.min).toBeUndefined();
      expect(ignored.max).toBeUndefined();
      expect(ignored.maxIsExact).toBe(false);
    });

    it('drops a UTF-8 sequence cut in half by truncation, and ignores values that are not UTF-8', () => {
      const emoji = Buffer.from('ab\u{1F600}');
      expect(statsOf({ 5: binary(emoji.subarray(0, 4)), 6: binary(emoji.subarray(0, 3)) }))
        .toMatchObject({ min: 'ab', max: 'ab' });
      const euro = Buffer.from('a\u20AC');
      expect(statsOf({ 5: binary(euro.subarray(0, 3)) })).toMatchObject({ max: 'a' });
      const accent = Buffer.from('aé');
      expect(statsOf({ 5: binary(accent.subarray(0, 2)), 6: binary(Buffer.from('é')) }))
        .toMatchObject({ min: 'é', max: 'a' });
      expect(statsOf({ 5: binary(Buffer.from([ 0xFF, 0x41 ])), 6: binary(Buffer.from([ 0x80 ])) }))
        .toMatchObject({ min: undefined, max: undefined });
      expect(statsOf({ 5: i32(1) })).toMatchObject({ max: undefined });
    });
  });
});

describe('mayContain', () => {
  const chunkWith = (min?: string, max?: string, maxIsExact = true): IParquetColumnChunk =>
    ({ column: 's', codec: 0, offset: 0, length: 0, min, max, maxIsExact });

  it('rules out values outside exact bounds', () => {
    const chunk = chunkWith('<urn:b>', '<urn:d>');
    expect(mayContain(chunk, '<urn:a>', true)).toBe(false);
    expect(mayContain(chunk, '<urn:b>', true)).toBe(true);
    expect(mayContain(chunk, '<urn:c>', true)).toBe(true);
    expect(mayContain(chunk, '<urn:d>', true)).toBe(true);
    expect(mayContain(chunk, '<urn:e>', true)).toBe(false);
  });

  it('treats an inexact maximum as a bound on prefixes', () => {
    const chunk = chunkWith('<urn:b>', '<urn:d', false);
    expect(mayContain(chunk, '<urn:d>', true)).toBe(true);
    expect(mayContain(chunk, '<urn:dz', true)).toBe(true);
    expect(mayContain(chunk, '<urn:e', true)).toBe(false);
  });

  it('keeps chunks that may hold values starting with a prefix', () => {
    const chunk = chunkWith('"hi"@en', '"hz"');
    expect(mayContain(chunk, '"hi"@', false)).toBe(true);
    expect(mayContain(chunk, '"ha"@', false)).toBe(false);
    expect(mayContain(chunk, '"hz"', false)).toBe(true);
    expect(mayContain(chunk, '"hzz', false)).toBe(false);
  });

  it('compares astral characters in code point order', () => {
    const chunk = chunkWith('""', '"￿"');
    expect(mayContain(chunk, '"\u{1F600}"', true)).toBe(false);
    expect(mayContain(chunkWith('"\u{1F600}"', '"\u{10FFFF}"'), '"￿"', true)).toBe(false);
  });

  it('keeps everything without statistics', () => {
    expect(mayContain(chunkWith(), 'anything', true)).toBe(true);
  });
});
