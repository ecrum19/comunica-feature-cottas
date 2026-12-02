/**
 * A minimal Thrift compact-protocol writer, to build Parquet footers and page headers that DuckDB
 * never writes, such as version 2 data pages or invalid schemas.
 */
export type ThriftField =
  | { type: 'bool'; value: boolean }
  | { type: 'byte'; value: number }
  | { type: 'i16' | 'i32' | 'i64'; value: number }
  | { type: 'double'; value: number }
  | { type: 'binary'; value: Uint8Array | string }
  | { type: 'list' | 'set'; elementType: number; values: ThriftField[] }
  | { type: 'map'; keyType: number; valueType: number; entries: [ThriftField, ThriftField][] }
  | { type: 'struct'; fields: Record<number, ThriftField> };

const TYPE_IDS: Record<ThriftField['type'], number> = {
  bool: 1,
  byte: 3,
  i16: 4,
  i32: 5,
  i64: 6,
  double: 7,
  binary: 8,
  list: 9,
  set: 10,
  map: 11,
  struct: 12,
};

export const i32 = (value: number): ThriftField => ({ type: 'i32', value });
export const i64 = (value: number): ThriftField => ({ type: 'i64', value });
export const bool = (value: boolean): ThriftField => ({ type: 'bool', value });
export const binary = (value: Uint8Array | string): ThriftField => ({ type: 'binary', value });
export const struct = (fields: Record<number, ThriftField>): ThriftField => ({ type: 'struct', fields });
export function list(elementType: number, values: ThriftField[]): ThriftField {
  return { type: 'list', elementType, values };
}
export const structList = (values: Record<number, ThriftField>[]): ThriftField => list(12, values.map(struct));

/** Encode a struct's fields, as {@link ThriftCompactReader.readStruct} reads them. */
export function writeStruct(fields: Record<number, ThriftField>): Buffer {
  const bytes: number[] = [];
  writeFields(bytes, fields);
  return Buffer.from(bytes);
}

function writeFields(bytes: number[], fields: Record<number, ThriftField>): void {
  let previous = 0;
  for (const id of Object.keys(fields).map(Number).sort((left, right) => left - right)) {
    const field = fields[id];
    const type = field.type === 'bool' ? (field.value ? 1 : 2) : TYPE_IDS[field.type];
    const delta = id - previous;
    if (delta > 0 && delta <= 15) {
      bytes.push((delta << 4) | type);
    } else {
      bytes.push(type);
      writeVarint(bytes, zigzag(id));
    }
    previous = id;
    if (field.type !== 'bool') {
      writeValue(bytes, field);
    }
  }
  bytes.push(0);
}

function writeValue(bytes: number[], field: ThriftField): void {
  switch (field.type) {
    case 'bool':
      bytes.push(field.value ? 1 : 2);
      break;
    case 'byte':
      bytes.push(field.value & 0xFF);
      break;
    case 'i16':
    case 'i32':
    case 'i64':
      writeVarint(bytes, zigzag(field.value));
      break;
    case 'double': {
      const buffer = Buffer.alloc(8);
      buffer.writeDoubleLE(field.value);
      bytes.push(...buffer);
      break;
    }
    case 'binary': {
      const value = typeof field.value === 'string' ? Buffer.from(field.value) : field.value;
      writeVarint(bytes, value.length);
      bytes.push(...value);
      break;
    }
    case 'list':
    case 'set':
      if (field.values.length < 15) {
        bytes.push((field.values.length << 4) | field.elementType);
      } else {
        bytes.push(0xF0 | field.elementType);
        writeVarint(bytes, field.values.length);
      }
      for (const value of field.values) {
        writeValue(bytes, value);
      }
      break;
    case 'map':
      writeVarint(bytes, field.entries.length);
      if (field.entries.length > 0) {
        bytes.push((field.keyType << 4) | field.valueType);
        for (const [ key, value ] of field.entries) {
          writeValue(bytes, key);
          writeValue(bytes, value);
        }
      }
      break;
    case 'struct':
      writeFields(bytes, field.fields);
  }
}

function zigzag(value: number): number {
  return value >= 0 ? value * 2 : -value * 2 - 1;
}

export function writeVarint(bytes: number[], value: number): void {
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining % 0x80) | 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  bytes.push(remaining);
}
