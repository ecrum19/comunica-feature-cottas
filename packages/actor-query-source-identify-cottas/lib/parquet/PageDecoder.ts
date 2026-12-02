import { decompress } from './Codecs';
import { ColumnChunk } from './ColumnChunk';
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
 * Decode all pages of one column chunk.
 *
 * `bytes` holds the chunk exactly, from its first page header to the end of its last page.
 * `optional` says whether the column carries definition levels, `rows` how many rows it must hold.
 *
 * The chunk's values are its dictionary, with the values of any non-dictionary pages appended: a
 * writer falls back to such pages when the dictionary grows too large, so a chunk may mix both kinds.
 * A value repeated on consecutive rows of a non-dictionary page is kept once, which in a sorted column
 * removes nearly every duplicate at the cost of one byte comparison per row.
 */
export function decodeColumnChunk(
  bytes: Buffer,
  codec: ParquetCodec,
  optional: boolean,
  rows: number,
): ColumnChunk {
  const ids = new Int32Array(rows);
  const parts: IByteValues[] = [];
  let dictionarySize: number | undefined;
  let valueCount = 0;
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
        parts.push(decodePlainByteArrays(
          { buffer: decompress(codec, body, uncompressedSize), position: 0 },
          dictionarySize,
        ));
        valueCount = dictionarySize;
        break;
      }
      case PageType.DATA_PAGE:
      case PageType.DATA_PAGE_V2: {
        const page = decodeDataPage(header, body, codec, optional, uncompressedSize, dictionarySize, ids, row);
        if (page.values) {
          const distinct = appendValues(page.ids, page.values, valueCount);
          parts.push(distinct);
          valueCount += distinct.starts.length;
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
  const values = concatenateValues(parts);
  return new ColumnChunk(values.bytes, values.starts, values.ends, ids);
}

/**
 * The rows of one data page, as a view on the chunk's ids: the ids of the dictionary values they hold,
 * or if the page has its own values, the indices of those values.
 */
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
 * The page's rows are decoded in place into the chunk's `ids` from `row` on: a column chunk of
 * 122,880 rows takes half a megabyte per array, and an array per step plus copies made garbage
 * collection a visible share of a cold query.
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
  chunkIds: Int32Array,
  row: number,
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
  if (row + count > chunkIds.length) {
    throw new Error(`column chunk holds more than its ${chunkIds.length} rows`);
  }
  // First the position of each row's value among the page's values, or -1 for null.
  const ids = chunkIds.subarray(row, row + count);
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
      const bitWidth = cursor.buffer[cursor.position++];
      if (present === count) {
        decodeHybrid(cursor, cursor.buffer.length, bitWidth, count, ids);
        for (let index = 0; index < count; index++) {
          checkDictionaryIndex(ids[index], dictionarySize);
        }
      } else {
        const indices = new Int32Array(present);
        decodeHybrid(cursor, cursor.buffer.length, bitWidth, present, indices);
        for (let index = 0; index < count; index++) {
          const id = ids[index];
          if (id >= 0) {
            ids[index] = checkDictionaryIndex(indices[id], dictionarySize);
          }
        }
      }
      return { ids };
    }
    default:
      throw new UnsupportedParquetFeatureError(`encoding ${ParquetEncoding[encoding] ?? encoding}`);
  }
  return { ids, values };
}

/** A dictionary index, if it names a value of the dictionary. */
function checkDictionaryIndex(value: number, dictionarySize: number): number {
  // Unsigned, so that an index of 32 bits that reads as negative is out of range too.
  if ((value >>> 0) >= dictionarySize) {
    throw new Error(`dictionary index ${value >>> 0} out of range`);
  }
  return value;
}

/**
 * Number the values of a non-dictionary page after the `first` values already in the chunk, turn its
 * rows' positions in the page into those numbers in place, and return its distinct values.
 *
 * A value equal to the one before it reuses its id, so each run of equal values is kept once.
 */
function appendValues(
  ids: Int32Array,
  pageValues: IByteValues,
  first: number,
): IByteValues {
  const { bytes, starts, ends } = pageValues;
  const distinctStarts = new Int32Array(starts.length);
  const distinctEnds = new Int32Array(starts.length);
  let distinct = 0;
  let previousStart = 0;
  let previousEnd = -1;
  // An indexed loop: iterating a typed array with for...of is ten times slower on this hot path.
  const count = ids.length;
  for (let index = 0; index < count; index++) {
    const id = ids[index];
    if (id < 0) {
      continue;
    }
    const start = starts[id];
    const end = ends[id];
    // Equal lengths are rare between different values, and values sharing a long prefix, such as
    // IRIs, differ near their end, so the comparison starts there.
    let equal = end - start === previousEnd - previousStart;
    for (let left = end - 1, right = previousEnd - 1; equal && left >= start; left--, right--) {
      equal = bytes[left] === bytes[right];
    }
    if (!equal) {
      distinctStarts[distinct] = start;
      distinctEnds[distinct] = end;
      distinct++;
      previousStart = start;
      previousEnd = end;
    }
    ids[index] = first + distinct - 1;
  }
  return { bytes, starts: distinctStarts.subarray(0, distinct), ends: distinctEnds.subarray(0, distinct) };
}

/**
 * Join the values of several pages into one set of ranges over one buffer. A chunk usually has one
 * source of values, its dictionary or its only data page, whose buffer is then kept as it is.
 */
function concatenateValues(parts: IByteValues[]): IByteValues {
  if (parts.length === 1) {
    return parts[0];
  }
  let size = 0;
  let count = 0;
  for (const part of parts) {
    count += part.starts.length;
    for (let index = 0; index < part.starts.length; index++) {
      size += part.ends[index] - part.starts[index];
    }
  }
  const bytes = Buffer.allocUnsafe(size);
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);
  let position = 0;
  let value = 0;
  for (const part of parts) {
    for (let index = 0; index < part.starts.length; index++) {
      starts[value] = position;
      position += part.bytes.copy(bytes, position, part.starts[index], part.ends[index]);
      ends[value++] = position;
    }
  }
  return { bytes, starts, ends };
}
