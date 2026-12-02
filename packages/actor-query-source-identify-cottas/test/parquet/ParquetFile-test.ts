import * as fsPromises from 'node:fs/promises';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { ParquetFile } from '../../lib/parquet/ParquetFile';
import type { CottasColumn } from '../../lib/parquet/ParquetMetadata';
import { mayContain } from '../../lib/parquet/ParquetMetadata';

const CODECS = [ 'uncompressed', 'snappy', 'gzip', 'zstd', 'brotli' ];
const VERSIONS = [ 'V1', 'V2' ];
const LAYOUTS: Record<string, string> = {
  'one row group': '',
  'no dictionary': ', DICTIONARY_SIZE_LIMIT 1',
  // DuckDB writes row groups of at least 2048 rows; the fixture is padded to make several.
  'several row groups': ', ROW_GROUP_SIZE 2048',
};
const PADDED = `SELECT * FROM data UNION ALL SELECT '<urn:gen' || (i // 3) || '>', '<urn:p>', '"' || i || '"',
  CASE WHEN i % 5 = 0 THEN NULL ELSE '<urn:g>' END FROM range(5000) r(i)`;

/** Rows exercising every kind of term, odd characters, long values, and null graphs. */
function fixtureRows(): (string | null)[][] {
  const long = `"${'x'.repeat(100)}\u{1F600}${'y'.repeat(100)}"`;
  const rows: (string | null)[][] = [
    [ '<urn:s1>', '<urn:p>', '"hello"@en', null ],
    [ '<urn:s1>', '<urn:p>', '"hello"@en', '<urn:g1>' ],
    [ '_:b0', '<urn:p>', '"42"^^<http://www.w3.org/2001/XMLSchema#integer>', '_:g' ],
    [ '<urn:s2>', '<urn:q>', '"a \u{1F600}"', null ],
    [ '<urn:s2>', '<urn:q>', '"a \\U0001f600"', null ],
    [ '<urn:s3>', '<urn:r>', '"x\u007F"', '<urn:g1>' ],
    [ '<urn:s3>', '<urn:r>', '" private"', null ],
    [ `<urn:${'long'.repeat(40)}>`, '<urn:r>', long, null ],
    [ '<urn:\u{10FFFF}>', '<urn:r>', '"line\\n\\"quote"', null ],
  ];
  for (let index = 0; index < 40; index++) {
    rows.push([ `<urn:s${index % 7}>`, `<urn:p${index % 3}>`, `"v${index}"`, index % 4 === 0 ? null : '<urn:g2>' ]);
  }
  return rows;
}

describe('ParquetFile', () => {
  let directory: string;
  let instance: DuckDBInstance;

  beforeAll(async() => {
    directory = await mkdtemp(join(tmpdir(), 'comunica-cottas-parquet-test-'));
    instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    await connection.run('CREATE TABLE data (s VARCHAR, p VARCHAR, o VARCHAR, g VARCHAR)');
    for (const row of fixtureRows()) {
      await connection.run('INSERT INTO data VALUES ($s, $p, $o, $g)', { s: row[0], p: row[1], o: row[2], g: row[3] });
    }
    connection.closeSync();
  });

  afterAll(async() => {
    instance.closeSync();
    await rm(directory, { recursive: true });
  });

  /** Write the fixture rows with DuckDB, as DuckDB's `COPY` options say. */
  async function write(name: string, options: string, query = 'SELECT * FROM data'): Promise<string> {
    const path = join(directory, name);
    const connection = await instance.connect();
    await connection.run(`COPY (${query}) TO '${path}' (FORMAT PARQUET${options})`);
    connection.closeSync();
    return path;
  }

  /** The rows of a file as DuckDB reads them, in file order. */
  async function expected(path: string): Promise<(string | null)[][]> {
    const connection = await instance.connect();
    const reader = await connection.runAndReadAll(`SELECT * FROM read_parquet('${path}')`);
    connection.closeSync();
    return <(string | null)[][]> reader.getRows();
  }

  /** The rows of a file as the native reader decodes them, in file order. */
  async function decoded(path: string): Promise<(string | null)[][]> {
    const file = await ParquetFile.open(path);
    expect(file.meta.rowGroups).toHaveLength(path.includes('several') ? 3 : 1);
    const rows: (string | null)[][] = [];
    for (const [ group, rowGroup ] of file.meta.rowGroups.entries()) {
      const chunks = await Promise.all(file.meta.columns.map(column => file.readColumnChunk(group, column)));
      for (let row = 0; row < rowGroup.numRows; row++) {
        rows.push(chunks.map(chunk => chunk.valueAt(row)));
      }
      // Statistics are bounds: every value of a chunk must be one it may contain.
      for (const [ index, column ] of file.meta.columns.entries()) {
        const chunk = rowGroup.columns[column]!;
        for (const value of Array.from({ length: chunks[index].count }, (_, id) => chunks[index].value(id))) {
          expect(mayContain(chunk, value, true)).toBe(true);
        }
      }
    }
    return rows;
  }

  describe.each(CODECS)('with %s compression', (codec) => {
    it.each(VERSIONS.flatMap(version => Object.entries(LAYOUTS).map(([ label, options ]) =>
      <[string, string, string]> [ version, label, options ])))(
      'decodes Parquet %s with %s exactly as DuckDB reads it',
      async(version, label, options) => {
        const path = await write(`${codec}-${version}-${label.replaceAll(' ', '-')}.parquet`, `, COMPRESSION ${
          codec}, PARQUET_VERSION ${version}${options}`, label === 'several row groups' ? PADDED : undefined);
        await expect(decoded(path)).resolves.toEqual(await expected(path));
      },
    );
  });

  it('decodes the cottas-rs reference fixture', async() => {
    const path = resolve(__dirname, '../fixtures/example.cottas');
    const file = await ParquetFile.open(path);
    expect(file.meta.columns).toEqual([ 's', 'p', 'o' ]);
    await expect(decoded(path)).resolves.toEqual(await expected(path));
  });

  it('reads the index order and other key/value metadata', async() => {
    const path = await write('metadata.parquet', ', KV_METADATA { index: \'posg\' }');
    const file = await ParquetFile.open(path);
    expect(file.meta.keyValue.get('index')).toBe('posg');
    expect(file.meta.numRows).toBe(fixtureRows().length);
    expect(file.meta.optional).toEqual(new Set<CottasColumn>([ 's', 'p', 'o', 'g' ]));
    expect(file.identity).toContain(path);
  });

  it('holds no file open between reads', async() => {
    const path = await write('handles.parquet', '');
    const opened: { close: jest.Mock }[] = [];
    const real = fsPromises.open;
    const open = jest.spyOn(fsPromises, 'open').mockImplementation(async(...args) => {
      const handle = await real(...args);
      const close = jest.fn(handle.close.bind(handle));
      opened.push({ close });
      handle.close = close;
      return handle;
    });
    const file = await ParquetFile.open(path);
    await file.readColumnChunk(0, 's');
    open.mockRestore();
    expect(opened).toHaveLength(2);
    expect(opened.every(handle => handle.close.mock.calls.length === 1)).toBe(true);
  });

  it('rejects reads from a file that changed since it was opened', async() => {
    const path = await write('changing.parquet', '');
    const file = await ParquetFile.open(path);
    await writeFile(path, Buffer.concat([ await readFile(path), Buffer.from('PAR1') ]));
    await expect(file.readColumnChunk(0, 's')).rejects.toThrow('changed since it was opened');
  });

  it('rejects a codec it cannot decompress, naming the feature', async() => {
    const path = await write('lz4.parquet', ', COMPRESSION lz4_raw');
    await expect(ParquetFile.open(path)).rejects.toThrow('unsupported Parquet feature compression codec LZ4_RAW');
  });

  it('rejects files that are not Parquet', async() => {
    const path = join(directory, 'not-parquet');
    await writeFile(path, 'definitely not a Parquet file');
    await expect(ParquetFile.open(path)).rejects.toThrow('does not end with the Parquet magic number');
    await writeFile(path, 'PAR1');
    await expect(ParquetFile.open(path)).rejects.toThrow('too small to be Parquet');
    await writeFile(path, Buffer.from([ 0x50, 0x41, 0x52, 0x31, 0xFF, 0xFF, 0, 0, 0x50, 0x41, 0x52, 0x31 ]));
    await expect(ParquetFile.open(path)).rejects.toThrow('footer length exceeds the file size');
  });

  it('rejects encrypted files, naming the feature', async() => {
    const path = join(directory, 'encrypted.parquet');
    await writeFile(path, Buffer.from('PAR1\u0000\u0000\u0000\u0000PARE'));
    await expect(ParquetFile.open(path)).rejects.toThrow('unsupported Parquet feature encryption');
  });

  it('reports a file that ends before its data, and data that does not decode', async() => {
    const path = await write('truncated.parquet', ', COMPRESSION uncompressed');
    const bytes = await readFile(path);
    const file = await ParquetFile.open(path);
    const chunk = file.meta.rowGroups[0].columns.o!;

    // Shift everything after the chunk's start one byte later; the footer still points at the old offsets.
    const shifted = join(directory, 'shifted.parquet');
    await writeFile(shifted, Buffer.concat([
      bytes.subarray(0, chunk.offset),
      Buffer.from([ 0xFF ]),
      bytes.subarray(chunk.offset),
    ]));
    const corrupt = await ParquetFile.open(shifted);
    await expect(corrupt.readColumnChunk(0, 'o')).rejects.toThrow(`Unable to decode column 'o' of row group 0`);

    const short = await ParquetFile.open(path);
    // Pretend the chunk extends to the end of the file and beyond.
    short.meta.rowGroups[0].columns.o!.length = bytes.length;
    await expect(short.readColumnChunk(0, 'o')).rejects.toThrow('file ends before the data its footer describes');
  });
});
