import { writeVarint } from './ThriftWriter';

/**
 * Reference encoders for the Parquet encodings the reader decodes, written straight from the
 * specification, to test the decoders on inputs DuckDB does not produce.
 */

/** Pack values of `bitWidth` bits, least significant bit first. */
export function packBits(values: number[], bitWidth: number): number[] {
  const bytes: number[] = [];
  let accumulator = 0n;
  let bits = 0n;
  for (const value of values) {
    accumulator |= BigInt(value >>> 0) << bits;
    bits += BigInt(bitWidth);
    while (bits >= 8n) {
      bytes.push(Number(accumulator & 0xFFn));
      accumulator >>= 8n;
      bits -= 8n;
    }
  }
  if (bits > 0n) {
    bytes.push(Number(accumulator & 0xFFn));
  }
  return bytes;
}

/** An RLE run of the hybrid encoding: `count` times `value`. */
export function rleRun(value: number, count: number, bitWidth: number): number[] {
  const bytes: number[] = [];
  writeVarint(bytes, count * 2);
  for (let byte = 0; byte < (bitWidth + 7) >> 3; byte++) {
    bytes.push((value >>> (8 * byte)) & 0xFF);
  }
  return bytes;
}

/** A bit-packed run of the hybrid encoding, padded to whole groups of eight. */
export function bitPackedRun(values: number[], bitWidth: number): number[] {
  const groups = Math.ceil(values.length / 8);
  const bytes: number[] = [];
  writeVarint(bytes, groups * 2 + 1);
  const padding = Array.from<number>({ length: groups * 8 - values.length }).fill(0);
  return [ ...bytes, ...packBits([ ...values, ...padding ], bitWidth) ];
}

/** Encode 32-bit integers as `DELTA_BINARY_PACKED`. */
export function deltaBinaryPacked(values: number[], blockSize = 128, miniblocks = 4): number[] {
  const bytes: number[] = [];
  writeVarint(bytes, blockSize);
  writeVarint(bytes, miniblocks);
  writeVarint(bytes, values.length);
  writeVarint(bytes, zigzag(values[0] ?? 0));
  const perMiniblock = blockSize / miniblocks;
  // Deltas wrap around in 32 bits, as a writer computes them.
  const deltas = values.slice(1).map((value, index) => new Int32Array([ value - values[index] ])[0]);
  for (let start = 0; start < deltas.length; start += blockSize) {
    const block = deltas.slice(start, start + blockSize);
    const minDelta = Math.min(...block);
    writeVarint(bytes, zigzag(minDelta));
    const relative = block.map(delta => (delta - minDelta) >>> 0);
    const widths: number[] = [];
    const bodies: number[][] = [];
    for (let miniblock = 0; miniblock < miniblocks; miniblock++) {
      const part = relative.slice(miniblock * perMiniblock, (miniblock + 1) * perMiniblock);
      if (part.length === 0) {
        widths.push(0);
        continue;
      }
      const width = Math.max(0, ...part.map(value => 32 - Math.clz32(value)));
      widths.push(width);
      bodies.push(packBits([ ...part, ...Array.from<number>({ length: perMiniblock - part.length }).fill(0) ], width));
    }
    bytes.push(...widths, ...bodies.flat());
  }
  return bytes;
}

/** Encode strings as `DELTA_LENGTH_BYTE_ARRAY`. */
export function deltaLengthByteArray(values: string[]): number[] {
  const buffers = values.map(value => Buffer.from(value));
  return [ ...deltaBinaryPacked(buffers.map(buffer => buffer.length)), ...Buffer.concat(buffers) ];
}

/** Encode strings as `DELTA_BYTE_ARRAY`: shared prefixes with the previous value, then suffixes. */
export function deltaByteArray(values: string[]): number[] {
  const buffers = values.map(value => Buffer.from(value));
  const prefixes = buffers.map((buffer, index) => {
    if (index === 0) {
      return 0;
    }
    const previous = buffers[index - 1];
    let length = 0;
    while (length < buffer.length && length < previous.length && buffer[length] === previous[length]) {
      length++;
    }
    return length;
  });
  const suffixes = buffers.map((buffer, index) => buffer.subarray(prefixes[index]));
  return [
    ...deltaBinaryPacked(prefixes),
    ...deltaBinaryPacked(suffixes.map(suffix => suffix.length)),
    ...Buffer.concat(suffixes),
  ];
}

/** Encode strings as `PLAIN` byte arrays. */
export function plainByteArray(values: string[]): number[] {
  return values.flatMap((value) => {
    const buffer = Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(buffer.length);
    return [ ...length, ...buffer ];
  });
}

function zigzag(value: number): number {
  return value >= 0 ? value * 2 : -value * 2 - 1;
}
