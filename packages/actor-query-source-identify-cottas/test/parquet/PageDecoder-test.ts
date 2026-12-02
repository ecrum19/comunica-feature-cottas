import { gzipSync } from 'node:zlib';
import type { ColumnChunk } from '../../lib/parquet/ColumnChunk';
import { decodeColumnChunk } from '../../lib/parquet/PageDecoder';
import { ParquetCodec } from '../../lib/parquet/ParquetMetadata';
import { bitPackedRun, deltaByteArray, plainByteArray, rleRun } from '../mocks/ParquetEncoder';
import type { ThriftField } from '../mocks/ThriftWriter';
import { bool, i32, struct, writeStruct } from '../mocks/ThriftWriter';

/** One page: its Thrift header, sized for `body`, followed by `body`. */
function page(type: number, body: Buffer, fields: Record<number, ThriftField>, uncompressed = body.length): Buffer {
  return Buffer.concat([ writeStruct({ 1: i32(type), 2: i32(uncompressed), 3: i32(body.length), ...fields }), body ]);
}

function dictionaryPage(values: string[], encoding = 0): Buffer {
  return page(2, Buffer.from(plainByteArray(values)), { 7: struct({ 1: i32(values.length), 2: i32(encoding) }) });
}

/** A version 1 data page; `levels` are definition levels, for an optional column. */
function dataPageV1(count: number, encoding: number, values: number[], levels?: number[], levelEncoding = 3): Buffer {
  let body = Buffer.from(values);
  if (levels) {
    const encoded = Buffer.from(bitPackedRun(levels, 1));
    const length = Buffer.alloc(4);
    length.writeUInt32LE(encoded.length);
    body = Buffer.concat([ length, encoded, body ]);
  }
  return page(0, body, { 5: struct({ 1: i32(count), 2: i32(encoding), 3: i32(levelEncoding), 4: i32(3) }) });
}

/** The rows of a decoded chunk as strings, null for null. */
const rows = (data: ColumnChunk): (string | null)[] => [ ...data.ids ].map((_id, row) => data.valueAt(row));

describe('decodeColumnChunk', () => {
  it('decodes a dictionary, dictionary-encoded rows, and rows a writer fell back to plain values for', () => {
    const chunk = Buffer.concat([
      dictionaryPage([ '<urn:a>', '<urn:b>' ]),
      // Four rows, one null: indices 1, 0, 1 with bit width 1.
      dataPageV1(4, 8, [ 1, ...bitPackedRun([ 1, 0, 1 ], 1) ], [ 1, 0, 1, 1 ]),
      // A fallback page repeating a value on consecutive rows, with a null between two others.
      dataPageV1(5, 0, plainByteArray([ '<urn:c>', '<urn:c>', '<urn:d>', '<urn:d>' ]), [ 1, 1, 1, 0, 1 ]),
    ]);
    const data = decodeColumnChunk(chunk, ParquetCodec.UNCOMPRESSED, true, 9);
    expect(rows(data)).toEqual([
      '<urn:b>',
      null,
      '<urn:a>',
      '<urn:b>',
      '<urn:c>',
      '<urn:c>',
      '<urn:d>',
      null,
      '<urn:d>',
    ]);
    // Equal consecutive values of the fallback page are stored once.
    expect(Array.from({ length: data.count }, (_, id) => data.value(id)))
      .toEqual([ '<urn:a>', '<urn:b>', '<urn:c>', '<urn:d>' ]);
  });

  it('decodes required columns, which have no definition levels', () => {
    const chunk = Buffer.concat([
      dictionaryPage([ '<urn:a>', '<urn:b>' ], 2),
      dataPageV1(3, 2, [ 1, ...rleRun(1, 3, 1) ]),
      dataPageV1(2, 7, deltaByteArray([ '<urn:prefix1>', '<urn:prefix2>' ])),
    ]);
    expect(rows(decodeColumnChunk(chunk, ParquetCodec.UNCOMPRESSED, false, 5)))
      .toEqual([ '<urn:b>', '<urn:b>', '<urn:b>', '<urn:prefix1>', '<urn:prefix2>' ]);
  });

  it('decodes version 2 data pages, whose levels stay uncompressed', () => {
    const levels = Buffer.from(bitPackedRun([ 1, 0, 1 ], 1));
    const values = Buffer.from(plainByteArray([ '"x"', '"y"' ]));
    const header = (compressed?: boolean): Record<number, ThriftField> => ({ 8: struct({
      1: i32(3),
      2: i32(1),
      3: i32(3),
      4: i32(0),
      5: i32(levels.length),
      6: i32(0),
      ...compressed === undefined ? {} : { 7: bool(compressed) },
    }) });
    const compressed = page(3, Buffer.concat([ levels, gzipSync(values) ]), header(), levels.length + values.length);
    const raw = page(3, Buffer.concat([ levels, values ]), header(false));
    for (const chunk of [ compressed, raw ]) {
      expect(rows(decodeColumnChunk(chunk, ParquetCodec.GZIP, true, 3))).toEqual([ '"x"', null, '"y"' ]);
    }
    const levelsFree = page(3, values, { 8: struct({ 1: i32(2), 2: i32(0), 3: i32(2), 4: i32(0), 5: i32(0) }) });
    expect(rows(decodeColumnChunk(levelsFree, ParquetCodec.UNCOMPRESSED, false, 2))).toEqual([ '"x"', '"y"' ]);
  });

  it('skips index pages', () => {
    const chunk = Buffer.concat([
      page(1, Buffer.from([ 1, 2, 3 ]), { 6: struct({}) }),
      dataPageV1(1, 0, plainByteArray([ 'a' ])),
    ]);
    expect(rows(decodeColumnChunk(chunk, ParquetCodec.UNCOMPRESSED, false, 1))).toEqual([ 'a' ]);
  });

  it.each([
    [
      'a dictionary after data',
      Buffer.concat([ dataPageV1(1, 0, plainByteArray([ 'a' ])), dictionaryPage([ 'b' ]) ]),
      'dictionary page is not the first page',
    ],
    [ 'two dictionaries', Buffer.concat([ dictionaryPage([ 'a' ]), dictionaryPage([ 'b' ]) ]), 'not the first page' ],
    [ 'a run-length encoded dictionary', dictionaryPage([ 'a' ], 3), 'feature dictionary encoding RLE' ],
    [ 'an unknown dictionary encoding', dictionaryPage([ 'a' ], 99), 'feature dictionary encoding 99' ],
    [ 'dictionary indices without a dictionary', dataPageV1(1, 8, [ 1, 2, 0 ]), 'without a dictionary' ],
    [
      'dictionary indices out of range',
      Buffer.concat([ dictionaryPage([ 'a' ]), dataPageV1(1, 8, [ 1, ...rleRun(1, 1, 1) ]) ]),
      'dictionary index 1 out of range',
    ],
    [ 'byte stream split values', dataPageV1(1, 9, []), 'feature encoding BYTE_STREAM_SPLIT' ],
    [ 'unknown encodings', dataPageV1(1, 99, []), 'feature encoding 99' ],
    [ 'too many rows', dataPageV1(2, 0, plainByteArray([ 'a', 'b' ])), 'holds more than its 1 rows' ],
    [ 'a page past the end', dataPageV1(1, 0, plainByteArray([ 'a' ])).subarray(0, -1), 'page runs past the end' ],
  ])('rejects %s', (_label, chunk, message) => {
    expect(() => decodeColumnChunk(chunk, ParquetCodec.UNCOMPRESSED, false, 1)).toThrow(message);
  });

  it('rejects too few rows', () => {
    expect(() => decodeColumnChunk(dataPageV1(1, 0, plainByteArray([ 'a' ])), ParquetCodec.UNCOMPRESSED, false, 2))
      .toThrow('holds 1 rows instead of 2');
  });

  it('rejects bit-packed definition levels and repetition levels', () => {
    const levelsEncodedAs = (encoding: number): Buffer => dataPageV1(1, 0, plainByteArray([ 'a' ]), [ 1 ], encoding);
    expect(() => decodeColumnChunk(levelsEncodedAs(4), ParquetCodec.UNCOMPRESSED, true, 1))
      .toThrow('feature definition level encoding BIT_PACKED');
    expect(() => decodeColumnChunk(levelsEncodedAs(99), ParquetCodec.UNCOMPRESSED, true, 1))
      .toThrow('feature definition level encoding 99');
    const repeated = page(3, Buffer.from([ 0, 0 ]), { 8: struct({
      1: i32(1),
      2: i32(0),
      3: i32(1),
      4: i32(0),
      5: i32(0),
      6: i32(2),
    }) });
    expect(() => decodeColumnChunk(repeated, ParquetCodec.UNCOMPRESSED, false, 1)).toThrow('feature repetition levels');
  });
});
