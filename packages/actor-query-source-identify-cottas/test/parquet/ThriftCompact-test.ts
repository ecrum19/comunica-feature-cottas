import { ThriftCompactReader } from '../../lib/parquet/ThriftCompact';
import { binary, bool, i32, i64, list, struct, writeStruct } from '../mocks/ThriftWriter';

describe('ThriftCompactReader', () => {
  it('reads every field type by id', () => {
    const buffer = writeStruct({
      1: bool(true),
      2: bool(false),
      3: { type: 'byte', value: -2 },
      4: { type: 'i16', value: -300 },
      5: i32(123_456),
      6: i64(2 ** 40 + 1),
      7: { type: 'double', value: 1.5 },
      8: binary('hello'),
      9: list(5, [ i32(1), i32(-1) ]),
      10: { type: 'set', elementType: 8, values: [ binary('a') ]},
      11: struct({ 1: i32(7) }),
    });
    const value = new ThriftCompactReader(buffer).readStruct();
    expect(value[1]).toBe(true);
    expect(value[2]).toBe(false);
    expect(value[3]).toBe(-2);
    expect(value[4]).toBe(-300);
    expect(value[5]).toBe(123_456);
    expect(value[6]).toBe(2 ** 40 + 1);
    expect(value[7]).toBe(1.5);
    expect(Buffer.from(<Uint8Array> value[8]).toString()).toBe('hello');
    expect(value[9]).toEqual([ 1, -1 ]);
    expect((<Uint8Array[]> value[10]).map(item => Buffer.from(item).toString())).toEqual([ 'a' ]);
    expect(value[11]).toEqual({ 1: 7 });
  });

  it('reads field ids that are too far apart for a delta', () => {
    expect(new ThriftCompactReader(writeStruct({ 3: i32(1), 40: i32(2), 41: i32(3) })).readStruct())
      .toEqual({ 3: 1, 40: 2, 41: 3 });
  });

  it('reads long lists, boolean lists, and maps', () => {
    const value = new ThriftCompactReader(writeStruct({
      1: list(5, Array.from({ length: 20 }, (_, index) => i32(index))),
      2: list(1, [ bool(true), bool(false) ]),
      3: { type: 'map', keyType: 5, valueType: 8, entries: [[ i32(1), binary('x') ]]},
      4: { type: 'map', keyType: 5, valueType: 8, entries: []},
    })).readStruct();
    expect(value[1]).toEqual(Array.from({ length: 20 }, (_, index) => index));
    expect(value[2]).toEqual([ true, false ]);
    expect((<unknown[]> value[3])[0]).toBe(1);
    expect(value[4]).toEqual([]);
  });

  it('continues after a struct, from where it ended', () => {
    const first = writeStruct({ 1: i32(1) });
    const reader = new ThriftCompactReader(Buffer.concat([ first, writeStruct({ 1: i32(2) }) ]));
    expect(reader.readStruct()).toEqual({ 1: 1 });
    expect(reader.position).toBe(first.length);
    expect(reader.readStruct()).toEqual({ 1: 2 });
  });

  it('rejects truncated and corrupt input', () => {
    const valid = writeStruct({ 1: binary('hello') });
    expect(() => new ThriftCompactReader(valid.subarray(0, 4)).readStruct()).toThrow('runs past the end');
    expect(() => new ThriftCompactReader(valid.subarray(0, -1)).readStruct())
      .toThrow('runs past the end of its buffer');
    // Type 13 does not exist.
    expect(() => new ThriftCompactReader(Buffer.from([ 0x1D, 0 ])).readStruct())
      .toThrow('Unknown Thrift compact type 13');
  });

  it('rejects structures nested beyond any Parquet structure', () => {
    let nested = struct({});
    for (let depth = 0; depth < 70; depth++) {
      nested = struct({ 1: nested });
    }
    expect(() => new ThriftCompactReader(writeStruct({ 1: nested })).readStruct()).toThrow('nested too deeply');
  });
});
