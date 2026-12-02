/**
 * A decoded Thrift value. Structs are decoded generically, keyed by field id, and given types by the
 * caller; see {@link ParquetMetadata}.
 */
export type ThriftValue = boolean | number | Uint8Array | ThriftValue[] | IThriftStruct;

/** A Thrift struct as its present fields, keyed by field id. */
// eslint-disable-next-line ts/consistent-indexed-object-style -- a Record cannot refer to ThriftValue recursively.
export interface IThriftStruct {
  [fieldId: number]: ThriftValue;
}

/**
 * Element types of the Thrift compact protocol.
 *
 * @see https://github.com/apache/thrift/blob/master/doc/specs/thrift-compact-protocol.md
 */
enum CompactType {
  Stop = 0,
  BooleanTrue = 1,
  BooleanFalse = 2,
  Byte = 3,
  I16 = 4,
  I32 = 5,
  I64 = 6,
  Double = 7,
  Binary = 8,
  List = 9,
  Set = 10,
  Map = 11,
  Struct = 12,
}

/**
 * Structs nest this deep at most. Parquet metadata nests about five levels, so the limit only stops a
 * corrupt file from exhausting the stack.
 */
const MAX_DEPTH = 64;

/**
 * Reads Thrift structs in the compact protocol, which Parquet uses for its footer and page headers.
 *
 * Every struct is decoded completely and generically, unknown fields included, so the reader needs
 * no generated code and silently tolerates fields added by newer Parquet versions.
 */
export class ThriftCompactReader {
  public position: number;
  private readonly buffer: Uint8Array;

  public constructor(buffer: Uint8Array, position = 0) {
    this.buffer = buffer;
    this.position = position;
  }

  /** Read one struct, starting at the current position. */
  public readStruct(depth = 0): IThriftStruct {
    if (depth > MAX_DEPTH) {
      throw new Error('Thrift structure nested too deeply');
    }
    const struct: IThriftStruct = {};
    let fieldId = 0;
    for (;;) {
      const header = this.readByte();
      const type = header & 0x0F;
      if (type === CompactType.Stop) {
        return struct;
      }
      // A non-zero high nibble is the delta from the previous field id; zero means the id follows.
      const delta = header >> 4;
      fieldId = delta === 0 ? this.readZigzag() : fieldId + delta;
      struct[fieldId] = this.readValue(type, depth);
    }
  }

  private readValue(type: number, depth: number): ThriftValue {
    switch (type) {
      // Inside a struct, a boolean's value is its type.
      case CompactType.BooleanTrue:
        return true;
      case CompactType.BooleanFalse:
        return false;
      case CompactType.Byte:
        return (this.readByte() << 24) >> 24;
      case CompactType.I16:
      case CompactType.I32:
      case CompactType.I64:
        return this.readZigzag();
      case CompactType.Double: {
        const value = new DataView(this.buffer.buffer, this.buffer.byteOffset + this.position, 8)
          .getFloat64(0, true);
        this.position += 8;
        return value;
      }
      case CompactType.Binary: {
        const length = this.readVarint();
        const end = this.position + length;
        if (end > this.buffer.length) {
          throw new Error('Thrift binary field runs past the end of its buffer');
        }
        const value = this.buffer.subarray(this.position, end);
        this.position = end;
        return value;
      }
      case CompactType.List:
      case CompactType.Set:
        return this.readList(depth);
      case CompactType.Map:
        return this.readMap(depth);
      case CompactType.Struct:
        return this.readStruct(depth + 1);
      default:
        throw new Error(`Unknown Thrift compact type ${type}`);
    }
  }

  private readList(depth: number): ThriftValue[] {
    const header = this.readByte();
    const elementType = header & 0x0F;
    const size = header >> 4 === 0x0F ? this.readVarint() : header >> 4;
    const list: ThriftValue[] = [];
    for (let index = 0; index < size; index++) {
      // Booleans in a list are a byte each, as they have no field header to carry their value.
      list.push(elementType === CompactType.BooleanTrue || elementType === CompactType.BooleanFalse ?
        this.readByte() === 1 :
        this.readValue(elementType, depth + 1));
    }
    return list;
  }

  /** Maps do not occur in Parquet metadata; one is read as a flat list of keys and values. */
  private readMap(depth: number): ThriftValue[] {
    const size = this.readVarint();
    if (size === 0) {
      return [];
    }
    const types = this.readByte();
    const entries: ThriftValue[] = [];
    for (let index = 0; index < size; index++) {
      entries.push(this.readValue(types >> 4, depth + 1), this.readValue(types & 0x0F, depth + 1));
    }
    return entries;
  }

  private readByte(): number {
    if (this.position >= this.buffer.length) {
      throw new Error('Thrift structure runs past the end of its buffer');
    }
    return this.buffer[this.position++];
  }

  /**
   * Read an unsigned LEB128 varint.
   *
   * Values are accumulated as doubles, so they are exact up to 2^53. Parquet only stores sizes,
   * offsets and counts in its 64-bit fields, which stay far below that.
   */
  private readVarint(): number {
    let value = 0;
    let scale = 1;
    for (;;) {
      const byte = this.readByte();
      value += (byte & 0x7F) * scale;
      if (byte < 0x80) {
        return value;
      }
      scale *= 128;
    }
  }

  /** Read a zigzag-encoded signed varint, which maps 0, -1, 1, -2, … to 0, 1, 2, 3, …. */
  private readZigzag(): number {
    const value = this.readVarint();
    return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
  }
}
