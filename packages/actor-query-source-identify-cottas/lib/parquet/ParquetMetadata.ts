// eslint-disable-next-line import/no-nodejs-modules -- COTTAS is intentionally Node-only.
import { isUtf8 } from 'node:buffer';
import { compareCodePoints } from '../native/CodePointOrder';
import type { IThriftStruct, ThriftValue } from './ThriftCompact';
import { ThriftCompactReader } from './ThriftCompact';

/** The columns a COTTAS file may have, in their canonical order. */
export type CottasColumn = 's' | 'p' | 'o' | 'g';

/** Parquet's compression codecs, by their Thrift enum value. */
export enum ParquetCodec {
  UNCOMPRESSED = 0,
  SNAPPY = 1,
  GZIP = 2,
  LZO = 3,
  BROTLI = 4,
  LZ4 = 5,
  ZSTD = 6,
  LZ4_RAW = 7,
}

/** Parquet's value encodings, by their Thrift enum value. */
export enum ParquetEncoding {
  PLAIN = 0,
  PLAIN_DICTIONARY = 2,
  RLE = 3,
  BIT_PACKED = 4,
  DELTA_BINARY_PACKED = 5,
  DELTA_LENGTH_BYTE_ARRAY = 6,
  DELTA_BYTE_ARRAY = 7,
  RLE_DICTIONARY = 8,
  BYTE_STREAM_SPLIT = 9,
}

/** The codecs this reader decompresses; see {@link decompress}. */
const SUPPORTED_CODECS = new Set([
  ParquetCodec.UNCOMPRESSED,
  ParquetCodec.SNAPPY,
  ParquetCodec.GZIP,
  ParquetCodec.BROTLI,
  ParquetCodec.ZSTD,
]);

/** The encodings this reader decodes for byte array values and their definition levels. */
const SUPPORTED_ENCODINGS = new Set([
  ParquetEncoding.PLAIN,
  ParquetEncoding.PLAIN_DICTIONARY,
  ParquetEncoding.RLE,
  ParquetEncoding.DELTA_BINARY_PACKED,
  ParquetEncoding.DELTA_LENGTH_BYTE_ARRAY,
  ParquetEncoding.DELTA_BYTE_ARRAY,
  ParquetEncoding.RLE_DICTIONARY,
]);

/** Parquet's physical types, named for error messages. */
const PHYSICAL_TYPES = [
  'BOOLEAN',
  'INT32',
  'INT64',
  'INT96',
  'FLOAT',
  'DOUBLE',
  'BYTE_ARRAY',
  'FIXED_LEN_BYTE_ARRAY',
];
const BYTE_ARRAY = 6;
const CONVERTED_TYPE_UTF8 = 0;
const REPETITION_REQUIRED = 0;
const REPETITION_OPTIONAL = 1;
const COTTAS_COLUMNS = new Set<string>([ 's', 'p', 'o', 'g' ]);
const REQUIRED_COLUMNS = [ 's', 'p', 'o' ];

/** Where one column of one row group lives in the file, and what its statistics say about it. */
export interface IParquetColumnChunk {
  column: CottasColumn;
  codec: ParquetCodec;
  /** The byte offset of the chunk's first page: its dictionary page if it has one. */
  offset: number;
  /** The byte length of all of the chunk's pages, headers included. */
  length: number;
  /** A lower bound on the chunk's non-null values in code point order, if the file records one. */
  min?: string;
  /**
   * An upper bound on the chunk's non-null values, if the file records one. Unless `maxIsExact`,
   * it may be a truncated prefix of the real maximum; see {@link mayContain}.
   */
  max?: string;
  maxIsExact: boolean;
}

/** One row group: a horizontal slice of the file, with one chunk per column. */
export interface IParquetRowGroup {
  numRows: number;
  /** The position of the group's first row in the file. */
  firstRow: number;
  columns: Partial<Record<CottasColumn, IParquetColumnChunk>>;
}

/** The parts of a Parquet footer that a COTTAS reader needs. */
export interface IParquetFileMeta {
  numRows: number;
  /** The file's columns, in schema order. */
  columns: CottasColumn[];
  /** Columns that may hold nulls, and so carry definition levels. */
  optional: Set<CottasColumn>;
  rowGroups: IParquetRowGroup[];
  keyValue: Map<string, string>;
}

/** Thrown for valid Parquet that uses a feature outside the subset COTTAS files are read with. */
export class UnsupportedParquetFeatureError extends Error {
  public constructor(feature: string) {
    super(`unsupported Parquet feature ${feature}`);
    this.name = 'UnsupportedParquetFeatureError';
  }
}

/**
 * Parse a Parquet footer into the metadata of a COTTAS file, validating its schema.
 *
 * `footer` is the Thrift-encoded `FileMetaData` that precedes the trailing length and magic.
 *
 * @see https://github.com/apache/parquet-format/blob/master/src/main/thrift/parquet.thrift
 */
export function parseParquetMetadata(footer: Uint8Array): IParquetFileMeta {
  const meta = new ThriftCompactReader(footer).readStruct();
  if (meta[8] !== undefined) {
    throw new UnsupportedParquetFeatureError('encryption');
  }
  const { columns, optional } = parseSchema(structList(meta[2]));
  // Statistics in `min_value` and `max_value` follow the column order, and for strings the only one
  // defined is unsigned byte order, which equals code point order for UTF-8. Writers that compared
  // signed bytes only filled the deprecated `min` and `max` fields, which are never read. DuckDB
  // writes no column orders at all, so a missing list means the type order; a column whose listed
  // order is not the type order keeps no statistics.
  const orders = meta[7] === undefined ? undefined : structList(meta[7]);
  const ordered = columns.map((_column, index) => !orders || orders[index]?.[1] !== undefined);

  let firstRow = 0;
  const rowGroups = structList(meta[4]).map((group): IParquetRowGroup => {
    const chunks = structList(group[1]);
    if (chunks.length !== columns.length) {
      throw new Error(`row group has ${chunks.length} column chunks for ${columns.length} columns`);
    }
    const rowGroup: IParquetRowGroup = { numRows: integer(group[3]), firstRow, columns: {}};
    firstRow += rowGroup.numRows;
    for (const [ index, chunk ] of chunks.entries()) {
      rowGroup.columns[columns[index]] = parseColumnChunk(chunk, columns[index], ordered[index]);
    }
    return rowGroup;
  });

  const keyValue = new Map<string, string>();
  for (const entry of meta[5] === undefined ? [] : structList(meta[5])) {
    keyValue.set(text(entry[1]), entry[2] === undefined ? '' : text(entry[2]));
  }
  return { numRows: integer(meta[3]), columns, optional, rowGroups, keyValue };
}

/**
 * Whether a column chunk may hold a value that starts with `prefix`, judging by its statistics.
 *
 * With `exact`, the question is whether it may hold `prefix` itself. A truncated maximum is still a
 * bound on the prefixes of the chunk's values: every value either sorts before it or starts with it.
 */
export function mayContain(chunk: IParquetColumnChunk, prefix: string, exact: boolean): boolean {
  if (chunk.min !== undefined && compareCodePoints(prefix, chunk.min) < 0 &&
    (exact || !chunk.min.startsWith(prefix))) {
    return false;
  }
  if (chunk.max !== undefined && compareCodePoints(prefix, chunk.max) > 0 &&
    (chunk.maxIsExact || !prefix.startsWith(chunk.max))) {
    return false;
  }
  return true;
}

function parseSchema(schema: IThriftStruct[]): { columns: CottasColumn[]; optional: Set<CottasColumn> } {
  const [ root, ...fields ] = schema;
  if (fields.length !== integer(root[5] ?? 0)) {
    throw new UnsupportedParquetFeatureError('nested columns');
  }
  const names = fields.map(field => text(field[4]));
  if (REQUIRED_COLUMNS.some(name => !names.includes(name)) || names.some(name => !COTTAS_COLUMNS.has(name)) ||
    new Set(names).size !== names.length) {
    throw new Error(`expected exactly the columns 's', 'p', 'o', and optional 'g', but found ${names.join(', ')}`);
  }
  const optional = new Set<CottasColumn>();
  for (const [ index, field ] of fields.entries()) {
    if (field[5] !== undefined) {
      throw new UnsupportedParquetFeatureError('nested columns');
    }
    const type = integer(field[1]);
    // A string column says so through its converted type, its logical type, or both.
    const isString = field[6] === CONVERTED_TYPE_UTF8 || (<IThriftStruct | undefined> field[10])?.[1] !== undefined;
    if (type !== BYTE_ARRAY || !isString) {
      throw new Error(`column '${names[index]}' must be VARCHAR, not ${
        type === BYTE_ARRAY ? 'BLOB' : PHYSICAL_TYPES[type] ?? `type ${type}`}`);
    }
    const repetition = integer(field[3] ?? REPETITION_REQUIRED);
    if (repetition === REPETITION_OPTIONAL) {
      optional.add(<CottasColumn> names[index]);
    } else if (repetition !== REPETITION_REQUIRED) {
      throw new UnsupportedParquetFeatureError('repeated columns');
    }
  }
  return { columns: <CottasColumn[]> names, optional };
}

function parseColumnChunk(chunk: IThriftStruct, column: CottasColumn, ordered: boolean): IParquetColumnChunk {
  if (chunk[1] !== undefined) {
    throw new UnsupportedParquetFeatureError('column chunks in external files');
  }
  if (chunk[8] !== undefined || chunk[9] !== undefined) {
    throw new UnsupportedParquetFeatureError('encryption');
  }
  const meta = <IThriftStruct> chunk[3];
  const codec = integer(meta[4]);
  if (!SUPPORTED_CODECS.has(codec)) {
    throw new UnsupportedParquetFeatureError(`compression codec ${ParquetCodec[codec] ?? codec}`);
  }
  for (const encoding of <number[]> meta[2]) {
    if (!SUPPORTED_ENCODINGS.has(encoding)) {
      throw new UnsupportedParquetFeatureError(`encoding ${ParquetEncoding[encoding] ?? encoding}`);
    }
  }
  const dataPageOffset = integer(meta[9]);
  const dictionaryPageOffset = meta[11] === undefined ? undefined : integer(meta[11]);
  // Some writers record a zero dictionary offset for chunks without a dictionary.
  const offset = dictionaryPageOffset !== undefined && dictionaryPageOffset > 0 &&
    dictionaryPageOffset < dataPageOffset ?
    dictionaryPageOffset :
    dataPageOffset;
  const result: IParquetColumnChunk = {
    column,
    codec,
    offset,
    length: integer(meta[7]),
    maxIsExact: false,
  };
  const statistics = <IThriftStruct | undefined> meta[12];
  if (ordered && statistics) {
    result.min = statistic(statistics[6]);
    result.max = statistic(statistics[5]);
    result.maxIsExact = statistics[7] === true && result.max !== undefined;
  }
  return result;
}

/**
 * Decode a statistics value as a bound in code point order.
 *
 * Writers truncate long statistics by bytes, which may cut a UTF-8 sequence in half. Dropping the
 * incomplete sequence keeps a valid prefix bound; a value that is not UTF-8 otherwise is ignored.
 */
function statistic(value: ThriftValue | undefined): string | undefined {
  if (!(value instanceof Uint8Array)) {
    return undefined;
  }
  let end = value.length;
  for (let back = 1; back <= Math.min(4, value.length); back++) {
    const byte = value[value.length - back];
    if (byte < 0x80) {
      break;
    }
    if (byte >= 0xC0) {
      // A lead byte announces how long its sequence is.
      const length = byte >= 0xF0 ? 4 : (byte >= 0xE0 ? 3 : 2);
      if (length > back) {
        end = value.length - back;
      }
      break;
    }
  }
  const bytes = value.subarray(0, end);
  return isUtf8(bytes) ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('utf8') : undefined;
}

function structList(value: ThriftValue | undefined): IThriftStruct[] {
  if (!Array.isArray(value)) {
    throw new TypeError('invalid Parquet footer: expected a list');
  }
  return <IThriftStruct[]> value;
}

function integer(value: ThriftValue | undefined): number {
  if (typeof value !== 'number') {
    throw new TypeError('invalid Parquet footer: expected an integer');
  }
  return value;
}

function text(value: ThriftValue | undefined): string {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError('invalid Parquet footer: expected a string');
  }
  return Buffer.from(value.buffer, value.byteOffset, value.length).toString('utf8');
}
