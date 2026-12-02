import type { IByteValues } from '../../lib/parquet/Encodings';
import {
  decodeDeltaBinaryPacked,
  decodeDeltaByteArrays,
  decodeDeltaLengthByteArrays,
  decodeHybrid,
  decodePlainByteArrays,
  readVarint,
} from '../../lib/parquet/Encodings';
import {
  bitPackedRun,
  deltaBinaryPacked,
  deltaByteArray,
  deltaLengthByteArray,
  plainByteArray,
  rleRun,
} from '../mocks/ParquetEncoder';

function cursor(bytes: number[], position = 0): { buffer: Buffer; position: number } {
  return { buffer: Buffer.from(bytes), position };
}
function strings(values: IByteValues): string[] {
  return [ ...values.starts ]
    .map((start, index) => values.bytes.toString('utf8', start, values.ends[index]));
}

describe('Encodings', () => {
  describe('PLAIN byte arrays', () => {
    it('decodes values in place', () => {
      const values = [ 'a', '', '<urn:😀>', 'ü' ];
      const input = cursor([ 9, ...plainByteArray(values), 7 ], 1);
      expect(strings(decodePlainByteArrays(input, values.length))).toEqual(values);
      expect(input.position).toBe(input.buffer.length - 1);
    });

    it('rejects values running past the page', () => {
      expect(() => decodePlainByteArrays(cursor([ 4, 0, 0 ]), 1)).toThrow('runs past the end');
      expect(() => decodePlainByteArrays(cursor([ 4, 0, 0, 0, 1 ]), 1)).toThrow('runs past the end');
    });
  });

  describe('the RLE / bit-packed hybrid', () => {
    it('decodes the example from the specification', () => {
      // Values 0 to 7 with bit width 3, bit-packed.
      const output = new Int32Array(8);
      decodeHybrid(cursor([ 3, 0x88, 0xC6, 0xFA ]), 4, 3, 8, output);
      expect([ ...output ]).toEqual([ 0, 1, 2, 3, 4, 5, 6, 7 ]);
    });

    it('decodes alternating runs of every width, stopping at the requested count', () => {
      for (let width = 0; width <= 32; width++) {
        const max = width === 32 ? -1 : (2 ** width) - 1;
        // A bit-packed run holds whole groups of eight; only the last run of a page may be padded.
        const packed = [ 0, max, 1 & max, max >>> 1, 0, 0, max, 3 & max ];
        const bytes = [ ...rleRun(max, 5, width), ...bitPackedRun(packed, width), ...rleRun(1 & max, 3, width) ];
        const output = new Int32Array(20);
        decodeHybrid(cursor(bytes), bytes.length, width, 15, output, 2);
        expect([ ...output ]).toEqual([
          0,
          0,
          ...Array.from<number>({ length: 5 }).fill(max),
          ...new Int32Array(packed),
          ...Array.from<number>({ length: 2 }).fill(1 & max),
          ...Array.from<number>({ length: 3 }).fill(0),
        ]);
      }
    });

    it('rejects runs past the end of the data', () => {
      expect(() => decodeHybrid(cursor(rleRun(1, 2, 1)), 2, 1, 4, new Int32Array(4))).toThrow('runs past the end');
      expect(() => decodeHybrid(cursor(bitPackedRun([ 1, 2, 3 ], 2)), 2, 2, 3, new Int32Array(3)))
        .toThrow('runs past the end');
      expect(() => decodeHybrid(cursor([ 0 ]), 1, 33, 1, new Int32Array(1))).toThrow('invalid RLE bit width');
    });
  });

  describe('DELTA_BINARY_PACKED', () => {
    it('decodes the examples from the specification', () => {
      expect([ ...decodeDeltaBinaryPacked(cursor([ 0x80, 0x01, 0x04, 0x05, 0x02, 0x02, 0, 0, 0, 0 ])) ])
        .toEqual([ 1, 2, 3, 4, 5 ]);
      const values = [ 7, 5, 3, 1, 2, 3, 4, 5 ];
      expect([ ...decodeDeltaBinaryPacked(cursor(deltaBinaryPacked(values))) ]).toEqual(values);
    });

    it('decodes long sequences over several blocks, with wide and negative deltas', () => {
      const values = Array.from({ length: 1000 }, (_, index) => (index * 7919) % 1013 - 500);
      values[100] = 2 ** 31 - 1;
      values[101] = -(2 ** 31);
      const bytes = deltaBinaryPacked(values, 256, 8);
      const input = cursor([ ...bytes, 42 ]);
      expect([ ...decodeDeltaBinaryPacked(input) ]).toEqual(values);
      expect(input.buffer[input.position]).toBe(42);
    });

    it('decodes an empty sequence and a single value', () => {
      expect([ ...decodeDeltaBinaryPacked(cursor(deltaBinaryPacked([]))) ]).toEqual([]);
      expect([ ...decodeDeltaBinaryPacked(cursor(deltaBinaryPacked([ 9 ]))) ]).toEqual([ 9 ]);
    });

    it('rejects invalid blocks and truncated data', () => {
      // 100 values per block in 3 miniblocks.
      expect(() => decodeDeltaBinaryPacked(cursor([ 100, 3, 2, 0, 0 ]))).toThrow('invalid DELTA_BINARY_PACKED block');
      const bytes = deltaBinaryPacked([ 1, 1000, 3 ]);
      expect(() => decodeDeltaBinaryPacked(cursor(bytes.slice(0, -5)))).toThrow('runs past the end');
      // A miniblock of 32-bit deltas cut short reads zeros past the end, then fails.
      const full = deltaBinaryPacked([ 0, 2 ** 30, -(2 ** 30) ]);
      expect(() => decodeDeltaBinaryPacked(cursor(full.slice(0, -40)))).toThrow('runs past the end');
      const wide = deltaBinaryPacked([ 1, 2 ]);
      // The first miniblock's width sits right after the header and the block's minimum delta.
      wide[6] = 33;
      expect(() => decodeDeltaBinaryPacked(cursor(wide))).toThrow('invalid DELTA_BINARY_PACKED bit width 33');
    });
  });

  describe('DELTA_LENGTH_BYTE_ARRAY', () => {
    it('decodes lengths and then all bytes', () => {
      const values = [ '<urn:a>', '', '"x"@en', '<urn:😀>' ];
      expect(strings(decodeDeltaLengthByteArrays(cursor(deltaLengthByteArray(values)), values.length))).toEqual(values);
    });

    it('rejects too few lengths and data past the end of the page', () => {
      expect(() => decodeDeltaLengthByteArrays(cursor(deltaLengthByteArray([ 'a' ])), 2)).toThrow('holds 1 values');
      expect(() => decodeDeltaLengthByteArrays(cursor(deltaLengthByteArray([ 'abc' ]).slice(0, -1)), 1))
        .toThrow('runs past the end');
    });
  });

  describe('DELTA_BYTE_ARRAY', () => {
    it('rebuilds values from shared prefixes and suffixes', () => {
      const values = [ '<urn:a1>', '<urn:a2>', '<urn:b>', '<urn:b>', '', 'x', '<urn:😀1>', '<urn:😀2>' ];
      expect(strings(decodeDeltaByteArrays(cursor(deltaByteArray(values)), values.length))).toEqual(values);
    });

    it('rejects too few prefixes and prefixes longer than the previous value', () => {
      const values = [ 'ab', 'abc' ];
      const short = [ ...deltaBinaryPacked([ 0 ]), ...deltaLengthByteArray([ 'ab', 'c' ]) ];
      expect(() => decodeDeltaByteArrays(cursor(short), 2)).toThrow('holds 1 prefixes');
      const long = [ ...deltaBinaryPacked([ 0, 5 ]), ...deltaLengthByteArray([ 'ab', 'c' ]) ];
      expect(() => decodeDeltaByteArrays(cursor(long), 2)).toThrow('prefix is longer');
      const first = [ ...deltaBinaryPacked([ 1, 0 ]), ...deltaLengthByteArray([ 'ab', 'c' ]) ];
      expect(() => decodeDeltaByteArrays(cursor(first), 2)).toThrow('prefix is longer');
      expect(strings(decodeDeltaByteArrays(cursor(deltaByteArray(values)), 2))).toEqual(values);
    });
  });

  describe('readVarint', () => {
    it('reads up to 32 bits and rejects longer or truncated varints', () => {
      expect(readVarint(cursor([ 0xFF, 0xFF, 0xFF, 0xFF, 0x0F ]))).toBe(2 ** 32 - 1);
      expect(() => readVarint(cursor([ 0x80, 0x80, 0x80, 0x80, 0x80, 0x01 ]))).toThrow('invalid varint');
      expect(() => readVarint(cursor([ 0x80 ]))).toThrow('invalid varint');
    });
  });
});
