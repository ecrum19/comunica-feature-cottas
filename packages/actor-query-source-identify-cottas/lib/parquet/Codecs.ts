// eslint-disable-next-line import/no-nodejs-modules -- COTTAS is intentionally Node-only.
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib';
import { ParquetCodec } from './ParquetMetadata';

/** The smallest output chunk `node:zlib` accepts. */
const MIN_CHUNK_SIZE = 64;

/**
 * Decompress one page body.
 *
 * Everything except Snappy goes through `node:zlib`, which is native: ZSTD, the codec COTTAS writers
 * use, decompresses at well over 1 GB/s there, where a JavaScript decoder would be several times
 * slower. Snappy has no zlib binding, but is simple enough to decode in a few lines.
 *
 * Codecs outside this set are rejected when the file is opened; see {@link parseParquetMetadata}.
 */
export function decompress(codec: ParquetCodec, input: Buffer, uncompressedSize: number): Buffer {
  // With an output chunk as large as the page, zlib writes into one buffer instead of concatenating
  // many small ones, which copied every decompressed byte once more.
  const options = { chunkSize: Math.max(MIN_CHUNK_SIZE, uncompressedSize) };
  let output: Buffer;
  switch (codec) {
    case ParquetCodec.UNCOMPRESSED:
      output = input;
      break;
    case ParquetCodec.ZSTD:
      output = zstdDecompressSync(input, options);
      break;
    case ParquetCodec.GZIP:
      output = gunzipSync(input, options);
      break;
    case ParquetCodec.BROTLI:
      output = brotliDecompressSync(input, options);
      break;
    case ParquetCodec.SNAPPY:
      output = snappyDecompress(input);
      break;
    default:
      throw new Error(`Unsupported compression codec ${ParquetCodec[codec] ?? codec}`);
  }
  if (output.length !== uncompressedSize) {
    throw new Error(`page decompressed to ${output.length} bytes instead of ${uncompressedSize}`);
  }
  return output;
}

/**
 * Decompress a raw Snappy block, the form Parquet stores (no framing format).
 *
 * @see https://github.com/google/snappy/blob/main/format_description.txt
 */
export function snappyDecompress(input: Buffer): Buffer {
  let position = 0;
  let length = 0;
  for (let shift = 0; ; shift += 7) {
    const byte = input[position++];
    length += (byte & 0x7F) * 2 ** shift;
    if (byte < 0x80) {
      break;
    }
  }
  const output = Buffer.allocUnsafe(length);
  let written = 0;
  while (position < input.length) {
    const tag = input[position++];
    let size: number;
    let offset: number;
    switch (tag & 0x03) {
      case 0: {
        // A literal: its length minus one is in the tag, or in up to four bytes after it.
        size = tag >> 2;
        if (size >= 60) {
          const bytes = size - 59;
          size = input.readUIntLE(position, bytes);
          position += bytes;
        }
        size++;
        input.copy(output, written, position, position + size);
        position += size;
        written += size;
        continue;
      }
      case 1:
        size = ((tag >> 2) & 0x07) + 4;
        offset = ((tag >> 5) << 8) | input[position++];
        break;
      case 2:
        size = (tag >> 2) + 1;
        offset = input.readUInt16LE(position);
        position += 2;
        break;
      default:
        size = (tag >> 2) + 1;
        offset = input.readUInt32LE(position);
        position += 4;
    }
    if (offset === 0 || offset > written || written + size > length) {
      throw new Error('invalid Snappy data');
    }
    // A copy may overlap its own output, repeating a short run, so it goes byte by byte.
    for (let end = written + size; written < end; written++) {
      output[written] = output[written - offset];
    }
  }
  if (written !== length) {
    throw new Error('invalid Snappy data');
  }
  return output;
}
