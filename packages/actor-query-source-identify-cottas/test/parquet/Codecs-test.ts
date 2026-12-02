import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { decompress, snappyDecompress } from '../../lib/parquet/Codecs';
import { ParquetCodec } from '../../lib/parquet/ParquetMetadata';

const TEXT = Buffer.from('<urn:a> <urn:b> "c" .\n'.repeat(20));

describe('decompress', () => {
  it.each([
    [ ParquetCodec.UNCOMPRESSED, TEXT ],
    [ ParquetCodec.GZIP, gzipSync(TEXT) ],
    [ ParquetCodec.BROTLI, brotliCompressSync(TEXT) ],
    [ ParquetCodec.ZSTD, zstdCompressSync(TEXT) ],
  ])('decompresses codec %s', (codec, input) => {
    expect(decompress(codec, input, TEXT.length)).toEqual(TEXT);
  });

  it('rejects output of the wrong size and codecs it does not know', () => {
    expect(() => decompress(ParquetCodec.GZIP, gzipSync(TEXT), 3)).toThrow(`decompressed to ${TEXT.length} bytes instead of 3`);
    expect(() => decompress(ParquetCodec.LZ4_RAW, TEXT, TEXT.length)).toThrow('Unsupported compression codec LZ4_RAW');
    expect(() => decompress(<ParquetCodec> 42, TEXT, TEXT.length)).toThrow('Unsupported compression codec 42');
  });
});

describe('snappyDecompress', () => {
  it('decodes literals and copies of every offset size, overlapping ones included', () => {
    const literal = Buffer.from('abcd');
    const input = Buffer.from([
      // Uncompressed length 4 + 8 + 4 + 4 + 3 = 23.
      23,
      // A literal of four bytes.
      (4 - 1) << 2,
      ...literal,
      // Copy eight bytes from four back, a one-byte offset: it overlaps its own output.
      ((8 - 4) << 2) | 1,
      4,
      // Copy four bytes from twelve back, with a two-byte offset.
      ((4 - 1) << 2) | 2,
      12,
      0,
      // Copy four bytes from four back, with a four-byte offset.
      ((4 - 1) << 2) | 3,
      4,
      0,
      0,
      0,
      // A literal of three bytes.
      (3 - 1) << 2,
      120,
      121,
      122,
    ]);
    expect(snappyDecompress(input).toString()).toBe('abcdabcdabcdabcdabcdxyz');
  });

  it('decodes literals whose length needs extra bytes', () => {
    const literal = Buffer.from('x'.repeat(300));
    const input = Buffer.concat([ Buffer.from([ 0xAC, 0x02, 61 << 2, (300 - 1) & 0xFF, (300 - 1) >> 8 ]), literal ]);
    expect(snappyDecompress(input)).toEqual(literal);
  });

  it('rejects copies from before the start and data of the wrong length', () => {
    expect(() => snappyDecompress(Buffer.from([ 4, ((4 - 4) << 2) | 1, 1 ]))).toThrow('invalid Snappy data');
    expect(() => snappyDecompress(Buffer.from([ 4, 0, 97, ((4 - 4) << 2) | 1, 0 ]))).toThrow('invalid Snappy data');
    expect(() => snappyDecompress(Buffer.from([ 2, 0, 97, ((4 - 4) << 2) | 1, 1 ]))).toThrow('invalid Snappy data');
    expect(() => snappyDecompress(Buffer.from([ 3, 0, 97 ]))).toThrow('invalid Snappy data');
  });
});
