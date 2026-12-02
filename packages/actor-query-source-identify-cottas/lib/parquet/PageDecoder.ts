import { decompress } from './Codecs';
import type { IByteCursor, IByteValues } from './Encodings';
import {
  decodeDeltaByteArrays,
  decodeDeltaLengthByteArrays,
  decodeHybrid,
  decodePlainByteArrays,
} from './Encodings';
import type { ParquetCodec } from './ParquetMetadata';
import { ParquetEncoding, UnsupportedParquetFeatureError } from './ParquetMetadata';
import type { IThriftStruct } from './ThriftCompact';
import { ThriftCompactReader } from './ThriftCompact';

/** Parquet page types, by their Thrift enum value. */
enum PageType {
  DATA_PAGE = 0,
  INDEX_PAGE = 1,
  DICTIONARY_PAGE = 2,
  DATA_PAGE_V2 = 3,
}

/**
 * One column chunk, decoded: its values and, per row, which value it holds.
 *
 * `values` is the chunk's dictionary, with the values of any non-dictionary pages appended. A writer
 * falls back to such pages when the dictionary grows too large, so a chunk may mix both kinds. A
 * value repeated on consecutive rows of a non-dictionary page is stored once, which in a sorted
 * column removes nearly every duplicate at the cost of one byte comparison per row.
 */
export interface IColumnChunkData {
  values: string[];
  /** For each row, the index of its value in `values`, or -1 for null. */
  ids: Int32Array;
}

/**
 * Decode all pages of one column chunk.
 *
 * `bytes` holds the chunk exactly, from its first page header to the end of its last page.
 * `optional` says whether the column carries definition levels, `rows` how many rows it must hold.
 */
export function decodeColumnChunk(
  bytes: Buffer,
  codec: ParquetCodec,
  optional: boolean,
  rows: number,
): IColumnChunkData {
  const ids = new Int32Array(rows);
  const values: string[] = [];
  let dictionarySize: number | undefined;
  let row = 0;
  let position = 0;
  while (position < bytes.length) {
    const reader = new ThriftCompactReader(bytes, position);
    const header = reader.readStruct();
    const compressedSize = <number> header[3];
    const uncompressedSize = <number> header[2];
    const body = bytes.subarray(reader.position, reader.position + compressedSize);
    position = reader.position + compressedSize;
    if (body.length !== compressedSize) {
      throw new Error('page runs past the end of its column chunk');
    }
    switch (<PageType> header[1]) {
      case PageType.DICTIONARY_PAGE: {
        const dictionary = <IThriftStruct> header[7];
        if (dictionarySize !== undefined || row > 0) {
          throw new Error('dictionary page is not the first page of its column chunk');
        }
        const encoding = <number> dictionary[2];
        if (encoding !== ParquetEncoding.PLAIN && encoding !== ParquetEncoding.PLAIN_DICTIONARY) {
          throw new UnsupportedParquetFeatureError(`dictionary encoding ${ParquetEncoding[encoding] ?? encoding}`);
        }
        dictionarySize = <number> dictionary[1];
        const dictionaryValues = decodePlainByteArrays(
          { buffer: decompress(codec, body, uncompressedSize), position: 0 },
          dictionarySize,
        );
        const { bytes: dictionaryBytes, starts, ends } = dictionaryValues;
        for (let index = 0; index < dictionarySize; index++) {
          values.push(dictionaryBytes.toString('utf8', starts[index], ends[index]));
        }
        break;
      }
      case PageType.DATA_PAGE:
      case PageType.DATA_PAGE_V2: {
        const page = decodeDataPage(header, body, codec, optional, uncompressedSize, dictionarySize);
        if (row + page.ids.length > rows) {
          throw new Error(`column chunk holds more than its ${rows} rows`);
        }
        if (page.values) {
          appendValues(page.ids, page.values, values, ids, row);
        } else {
          ids.set(page.ids, row);
        }
        row += page.ids.length;
        break;
      }
      default:
        // Index pages are never read by Parquet readers.
    }
  }
  if (row !== rows) {
    throw new Error(`column chunk holds ${row} rows instead of ${rows}`);
  }
  return { values, ids };
}

/** The rows of one data page: row ids within the page, and the page's own values if it has any. */
interface IDataPage {
  ids: Int32Array;
  values?: IByteValues;
}

/**
 * Decode one data page, version 1 or 2.
 *
 * In version 1 the whole page is compressed, and the definition levels are prefixed by their byte
 * length. In version 2 the levels come first, uncompressed, with their length in the page header.
 *
 * @see https://parquet.apache.org/docs/file-format/data-pages/
 */
function decodeDataPage(
  header: IThriftStruct,
  body: Buffer,
  codec: ParquetCodec,
  optional: boolean,
  uncompressedSize: number,
  dictionarySize: number | undefined,
): IDataPage {
  let cursor: IByteCursor;
  let pageHeader: IThriftStruct;
  let encoding: number;
  let levelCursor: IByteCursor | undefined;
  let levelEnd = 0;
  if (header[1] === PageType.DATA_PAGE) {
    pageHeader = <IThriftStruct> header[5];
    encoding = <number> pageHeader[2];
    cursor = { buffer: decompress(codec, body, uncompressedSize), position: 0 };
    if (optional) {
      if (pageHeader[3] !== ParquetEncoding.RLE) {
        throw new UnsupportedParquetFeatureError(
          `definition level encoding ${ParquetEncoding[<number> pageHeader[3]] ?? pageHeader[3]}`,
        );
      }
      const length = cursor.buffer.readUInt32LE(0);
      levelCursor = { buffer: cursor.buffer, position: 4 };
      levelEnd = 4 + length;
      cursor.position = levelEnd;
    }
  } else {
    pageHeader = <IThriftStruct> header[8];
    encoding = <number> pageHeader[4];
    const levelLength = <number> pageHeader[5];
    if (<number > (pageHeader[6] ?? 0) > 0) {
      throw new UnsupportedParquetFeatureError('repetition levels');
    }
    levelCursor = optional ? { buffer: body, position: 0 } : undefined;
    levelEnd = levelLength;
    const values = body.subarray(levelLength);
    cursor = {
      buffer: pageHeader[7] === false ? values : decompress(codec, values, uncompressedSize - levelLength),
      position: 0,
    };
  }

  const count = <number> pageHeader[1];
  const ids = new Int32Array(count);
  let present = count;
  if (levelCursor) {
    // A top-level optional column has one definition level: 1 for a value, 0 for null.
    decodeHybrid(levelCursor, levelEnd, 1, count, ids);
    present = 0;
    for (let index = 0; index < count; index++) {
      ids[index] = ids[index] === 1 ? present++ : -1;
    }
  } else {
    for (let index = 0; index < count; index++) {
      ids[index] = index;
    }
  }

  let values: IByteValues | undefined;
  switch (encoding) {
    case ParquetEncoding.PLAIN:
      values = decodePlainByteArrays(cursor, present);
      break;
    case ParquetEncoding.DELTA_LENGTH_BYTE_ARRAY:
      values = decodeDeltaLengthByteArrays(cursor, present);
      break;
    case ParquetEncoding.DELTA_BYTE_ARRAY:
      values = decodeDeltaByteArrays(cursor, present);
      break;
    case ParquetEncoding.PLAIN_DICTIONARY:
    case ParquetEncoding.RLE_DICTIONARY: {
      if (dictionarySize === undefined) {
        throw new Error('dictionary-encoded page without a dictionary');
      }
      // Indices are packed with the bit width given in the page's first byte.
      const indices = new Int32Array(present);
      const bitWidth = cursor.buffer[cursor.position++];
      decodeHybrid(cursor, cursor.buffer.length, bitWidth, present, indices);
      for (let index = 0; index < count; index++) {
        const id = ids[index];
        if (id >= 0) {
          const value = indices[id];
          if (value >= dictionarySize) {
            throw new Error(`dictionary index ${value} out of range`);
          }
          ids[index] = value;
        }
      }
      return { ids };
    }
    default:
      throw new UnsupportedParquetFeatureError(`encoding ${ParquetEncoding[encoding] ?? encoding}`);
  }
  return { ids, values };
}

/**
 * Append the values of a non-dictionary page to `values`, and write its rows' ids from `row` on.
 *
 * A value equal to the one before it reuses its id, so each run of equal values becomes one string.
 */
function appendValues(
  pageIds: Int32Array,
  pageValues: IByteValues,
  values: string[],
  ids: Int32Array,
  row: number,
): void {
  const { bytes, starts, ends } = pageValues;
  let previous = -1;
  for (const [ index, id ] of pageIds.entries()) {
    if (id < 0) {
      ids[row + index] = -1;
      continue;
    }
    if (previous < 0 || !rangesEqual(bytes, starts[previous], ends[previous], starts[id], ends[id])) {
      values.push(bytes.toString('utf8', starts[id], ends[id]));
    }
    previous = id;
    ids[row + index] = values.length - 1;
  }
}

/** Whether two byte ranges of one buffer are equal; faster than `Buffer.compare` for short values. */
function rangesEqual(bytes: Buffer, start: number, end: number, otherStart: number, otherEnd: number): boolean {
  if (end - start !== otherEnd - otherStart) {
    return false;
  }
  // Values that share a long prefix, such as IRIs, differ near their end, so compare from there.
  for (let left = end - 1, right = otherEnd - 1; left >= start; left--, right--) {
    if (bytes[left] !== bytes[right]) {
      return false;
    }
  }
  return true;
}
