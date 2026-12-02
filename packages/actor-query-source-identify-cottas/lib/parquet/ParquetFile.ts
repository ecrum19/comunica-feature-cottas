/* eslint-disable import/no-nodejs-modules -- COTTAS is intentionally Node-only. */
import type { FileHandle } from 'node:fs/promises';
import { open } from 'node:fs/promises';

/* eslint-enable import/no-nodejs-modules */
import type { IColumnChunkData } from './PageDecoder';
import { decodeColumnChunk } from './PageDecoder';
import type { CottasColumn, IParquetFileMeta } from './ParquetMetadata';
import { parseParquetMetadata, UnsupportedParquetFeatureError } from './ParquetMetadata';

const MAGIC = 'PAR1';
const ENCRYPTED_MAGIC = 'PARE';
/** The footer is followed by its 4-byte length and the 4-byte magic. */
const TRAILER_SIZE = 8;

/**
 * One Parquet file, read with positional reads.
 *
 * Only the footer is read on opening. Column chunks are read and decoded on request, each with one
 * read of exactly its byte range, so a lookup touches only the row groups it needs. Caching decoded
 * chunks is left to the caller, which knows how they are used.
 *
 * The file is opened anew for each read rather than held open. Reads are rare once decoded data is
 * cached, and a source that is dropped without being disposed then leaves no file descriptor for the
 * garbage collector to close. Every read checks that the file has not changed since its footer was
 * read, as its offsets would no longer be valid.
 */
export class ParquetFile {
  public readonly path: string;
  public readonly meta: IParquetFileMeta;
  /** Identifies this version of the file, so a cached chunk is never served for a changed file. */
  public readonly identity: string;
  private readonly size: number;
  private readonly modified: number;

  private constructor(path: string, meta: IParquetFileMeta, size: number, modified: number) {
    this.path = path;
    this.meta = meta;
    this.size = size;
    this.modified = modified;
    this.identity = `${path}\u0000${size}\u0000${modified}`;
  }

  /**
   * Open a file and parse its footer.
   *
   * @see https://parquet.apache.org/docs/file-format/
   */
  public static async open(path: string): Promise<ParquetFile> {
    const handle = await open(path, 'r');
    try {
      const { size, mtimeMs } = await handle.stat();
      if (size < TRAILER_SIZE + MAGIC.length) {
        throw new Error('file is too small to be Parquet');
      }
      const trailer = await read(handle, size - TRAILER_SIZE, TRAILER_SIZE);
      const magic = trailer.toString('latin1', 4);
      if (magic === ENCRYPTED_MAGIC) {
        throw new UnsupportedParquetFeatureError('encryption');
      }
      if (magic !== MAGIC) {
        throw new Error('file does not end with the Parquet magic number');
      }
      const footerLength = trailer.readUInt32LE(0);
      if (footerLength > size - TRAILER_SIZE - MAGIC.length) {
        throw new Error('Parquet footer length exceeds the file size');
      }
      const footer = await read(handle, size - TRAILER_SIZE - footerLength, footerLength);
      return new ParquetFile(path, parseParquetMetadata(footer), size, mtimeMs);
    } finally {
      await handle.close();
    }
  }

  /** Read and decode one column of one row group. */
  public async readColumnChunk(rowGroup: number, column: CottasColumn): Promise<IColumnChunkData> {
    const group = this.meta.rowGroups[rowGroup];
    const chunk = group.columns[column]!;
    const handle = await open(this.path, 'r');
    let bytes: Buffer;
    try {
      const { size, mtimeMs } = await handle.stat();
      if (size !== this.size || mtimeMs !== this.modified) {
        throw new Error(`'${this.path}' changed since it was opened`);
      }
      bytes = await read(handle, chunk.offset, chunk.length);
    } finally {
      await handle.close();
    }
    try {
      return decodeColumnChunk(bytes, chunk.codec, this.meta.optional.has(column), group.numRows);
    } catch (error: unknown) {
      throw new Error(`Unable to decode column '${column}' of row group ${rowGroup} in '${this.path}': ${
        (<Error> error).message}`);
    }
  }
}

/** Read exactly `length` bytes at `position`, failing on a file that ends early. */
async function read(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) {
      throw new Error('file ends before the data its footer describes');
    }
    offset += bytesRead;
  }
  return buffer;
}
