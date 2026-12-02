/**
 * Byte array values, as ranges of one buffer: value `i` is `bytes[starts[i]..ends[i])`.
 *
 * Values are left as bytes rather than decoded into strings. Most rows of a column are never looked
 * at, the ones that are can be compared in UTF-8 byte order without decoding, and a string per row
 * would cost far more memory and time than the bytes themselves.
 */
export interface IByteValues {
  bytes: Buffer;
  starts: Int32Array;
  ends: Int32Array;
}

/** A read position within a buffer, advanced by the decoders. */
export interface IByteCursor {
  buffer: Buffer;
  position: number;
}

/**
 * Decode `count` `PLAIN` byte arrays: each is a 4-byte little-endian length followed by its bytes.
 *
 * @see https://parquet.apache.org/docs/file-format/data-pages/encodings/#plain-plain--0
 */
export function decodePlainByteArrays(cursor: IByteCursor, count: number): IByteValues {
  const { buffer } = cursor;
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);
  let position = cursor.position;
  for (let index = 0; index < count; index++) {
    if (position + 4 > buffer.length) {
      throw new Error('PLAIN byte array runs past the end of its page');
    }
    const length = buffer.readUInt32LE(position);
    starts[index] = position + 4;
    position += 4 + length;
    ends[index] = position;
  }
  if (position > buffer.length) {
    throw new Error('PLAIN byte array runs past the end of its page');
  }
  cursor.position = position;
  return { bytes: buffer, starts, ends };
}

/**
 * Decode `count` values of the RLE / bit-packed hybrid encoding into `output`, from `offset` on.
 *
 * Parquet uses it for definition levels and dictionary indices. Runs alternate between one value
 * repeated (an RLE run) and groups of eight values packed `bitWidth` bits each, least significant bit
 * first (a bit-packed run). Values beyond `count` in the last group are padding.
 *
 * @see https://parquet.apache.org/docs/file-format/data-pages/encodings/#run-length-encoding--bit-packing-hybrid-rle--3
 */
export function decodeHybrid(
  cursor: IByteCursor,
  end: number,
  bitWidth: number,
  count: number,
  output: Int32Array,
  offset = 0,
): void {
  if (bitWidth > 32) {
    throw new Error(`invalid RLE bit width ${bitWidth}`);
  }
  const { buffer } = cursor;
  const valueBytes = (bitWidth + 7) >> 3;
  let index = offset;
  const last = offset + count;
  while (index < last) {
    if (cursor.position >= end) {
      throw new Error('RLE data runs past the end of its page');
    }
    const header = readVarint(cursor);
    if ((header & 1) === 0) {
      const runLength = Math.min(header >>> 1, last - index);
      const value = valueBytes === 0 ? 0 : buffer.readUIntLE(cursor.position, valueBytes);
      cursor.position += valueBytes;
      output.fill(value, index, index + runLength);
      index += runLength;
    } else {
      const values = (header >>> 1) * 8;
      const byteLength = (header >>> 1) * bitWidth;
      if (cursor.position + byteLength > end) {
        throw new Error('RLE data runs past the end of its page');
      }
      unpackBits(buffer, cursor.position, bitWidth, Math.min(values, last - index), output, index);
      index += values;
      cursor.position += byteLength;
    }
  }
}

/**
 * Decode a `DELTA_BINARY_PACKED` sequence of 32-bit integers.
 *
 * The values come as a first value and blocks of deltas. Each block stores its smallest delta, and
 * each of its miniblocks packs the deltas above that minimum with its own bit width.
 *
 * @see https://parquet.apache.org/docs/file-format/data-pages/encodings/#delta-encoding-delta_binary_packed--5
 */
export function decodeDeltaBinaryPacked(cursor: IByteCursor): Int32Array {
  const blockSize = readVarint(cursor);
  const miniblocks = readVarint(cursor);
  const count = readVarint(cursor);
  const values = new Int32Array(count);
  if (count === 0) {
    // The first value is still written.
    readZigzag(cursor);
    return values;
  }
  const perMiniblock = blockSize / miniblocks;
  if (!Number.isInteger(perMiniblock) || perMiniblock % 32 !== 0) {
    throw new Error(`invalid DELTA_BINARY_PACKED block of ${blockSize} values in ${miniblocks} miniblocks`);
  }
  values[0] = readZigzag(cursor);
  const deltas = new Int32Array(perMiniblock);
  let index = 1;
  while (index < count) {
    const minDelta = readZigzag(cursor);
    const widths = cursor.position;
    cursor.position += miniblocks;
    // Bit widths of miniblocks past the last value are present, but those miniblocks are not.
    for (let miniblock = 0; miniblock < miniblocks && index < count; miniblock++) {
      const width = cursor.buffer[widths + miniblock];
      if (width > 32) {
        throw new Error(`invalid DELTA_BINARY_PACKED bit width ${width}`);
      }
      unpackBits(cursor.buffer, cursor.position, width, perMiniblock, deltas, 0);
      cursor.position += (perMiniblock * width) >> 3;
      const take = Math.min(perMiniblock, count - index);
      for (let delta = 0; delta < take; delta++) {
        // Deltas wrap around in 32 bits, as the writer computed them.
        values[index] = values[index - 1] + minDelta + deltas[delta];
        index++;
      }
    }
  }
  if (cursor.position > cursor.buffer.length) {
    throw new Error('DELTA_BINARY_PACKED data runs past the end of its page');
  }
  return values;
}

/**
 * Decode `DELTA_LENGTH_BYTE_ARRAY` values: all lengths first, delta binary packed, then all bytes.
 *
 * @see https://parquet.apache.org/docs/file-format/data-pages/encodings/#delta-length-byte-array-delta_length_byte_array--6
 */
export function decodeDeltaLengthByteArrays(cursor: IByteCursor, count: number): IByteValues {
  const lengths = decodeDeltaBinaryPacked(cursor);
  if (lengths.length < count) {
    throw new Error(`DELTA_LENGTH_BYTE_ARRAY holds ${lengths.length} values instead of ${count}`);
  }
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);
  let position = cursor.position;
  for (let index = 0; index < count; index++) {
    starts[index] = position;
    position += lengths[index];
    ends[index] = position;
  }
  if (position > cursor.buffer.length) {
    throw new Error('DELTA_LENGTH_BYTE_ARRAY data runs past the end of its page');
  }
  cursor.position = position;
  return { bytes: cursor.buffer, starts, ends };
}

/**
 * Decode `DELTA_BYTE_ARRAY` values: each one shares a prefix with the previous value and adds a
 * suffix. Prefix lengths come first, then the suffixes as `DELTA_LENGTH_BYTE_ARRAY`.
 *
 * The values are rebuilt into one new buffer, since they do not exist whole in the page.
 *
 * @see https://parquet.apache.org/docs/file-format/data-pages/encodings/#delta-strings-delta_byte_array--7
 */
export function decodeDeltaByteArrays(cursor: IByteCursor, count: number): IByteValues {
  const prefixes = decodeDeltaBinaryPacked(cursor);
  const suffixes = decodeDeltaLengthByteArrays(cursor, count);
  if (prefixes.length < count) {
    throw new Error(`DELTA_BYTE_ARRAY holds ${prefixes.length} prefixes instead of ${count}`);
  }
  let size = 0;
  for (let index = 0; index < count; index++) {
    size += prefixes[index] + suffixes.ends[index] - suffixes.starts[index];
  }
  const bytes = Buffer.allocUnsafe(size);
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);
  let position = 0;
  for (let index = 0; index < count; index++) {
    const prefix = prefixes[index];
    if (prefix > 0) {
      if (index === 0 || prefix > ends[index - 1] - starts[index - 1]) {
        throw new Error('DELTA_BYTE_ARRAY prefix is longer than the previous value');
      }
      bytes.copy(bytes, position, starts[index - 1], starts[index - 1] + prefix);
    }
    starts[index] = position;
    position += prefix;
    position += suffixes.bytes.copy(bytes, position, suffixes.starts[index], suffixes.ends[index]);
    ends[index] = position;
  }
  return { bytes, starts, ends };
}

/** Read an unsigned LEB128 varint of at most 32 bits. */
export function readVarint(cursor: IByteCursor): number {
  let value = 0;
  for (let shift = 0; ; shift += 7) {
    if (cursor.position >= cursor.buffer.length || shift > 28) {
      throw new Error('invalid varint');
    }
    const byte = cursor.buffer[cursor.position++];
    value |= (byte & 0x7F) << shift;
    if (byte < 0x80) {
      return value >>> 0;
    }
  }
}

/** Read a zigzag-encoded varint of at most 32 bits. */
function readZigzag(cursor: IByteCursor): number {
  const value = readVarint(cursor);
  return (value >>> 1) ^ -(value & 1);
}

/**
 * Unpack `count` values of `bitWidth` bits, least significant bit first, into `output`.
 *
 * Each value up to 24 bits wide is read from the three or four bytes holding it, at most 7 bits into
 * the first of them, so no value straddling a byte boundary needs special handling. This is three
 * times as fast as gathering bits one byte at a time, and dictionary indices of every row go through
 * it. Bytes past the end of the buffer read as zero, which covers padding a writer may leave out after
 * the last value.
 */
function unpackBits(
  buffer: Buffer,
  position: number,
  bitWidth: number,
  count: number,
  output: Int32Array,
  offset: number,
): void {
  if (bitWidth === 0) {
    output.fill(0, offset, offset + count);
    return;
  }
  // A 32-bit accumulator overflows once more than 24 bits wait in it, so wide values are assembled
  // from two halves instead.
  if (bitWidth > 24) {
    for (let index = 0; index < count; index++) {
      const bit = index * bitWidth;
      let value = 0;
      for (let read = 0; read < bitWidth;) {
        const byte = buffer[position + ((bit + read) >> 3)] ?? 0;
        const shift = (bit + read) & 7;
        const take = Math.min(8 - shift, bitWidth - read);
        value |= ((byte >> shift) & ((1 << take) - 1)) << read;
        read += take;
      }
      output[offset + index] = value;
    }
    return;
  }
  const mask = (1 << bitWidth) - 1;
  const end = offset + count;
  let bit = position * 8;
  // A byte past the end reads as undefined, which a bitwise operator takes as zero.
  if (bitWidth <= 17) {
    for (let index = offset; index < end; index++, bit += bitWidth) {
      const byte = bit >>> 3;
      output[index] = ((buffer[byte] | (buffer[byte + 1] << 8) | (buffer[byte + 2] << 16)) >>> (bit & 7)) & mask;
    }
  } else {
    for (let index = offset; index < end; index++, bit += bitWidth) {
      const byte = bit >>> 3;
      const word = buffer[byte] | (buffer[byte + 1] << 8) | (buffer[byte + 2] << 16) | (buffer[byte + 3] << 24);
      output[index] = (word >>> (bit & 7)) & mask;
    }
  }
}
