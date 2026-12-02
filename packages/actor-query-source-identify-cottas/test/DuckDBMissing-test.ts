import { join } from 'node:path';
import type * as RDF from '@rdfjs/types';
import { DataFactory } from 'rdf-data-factory';

const DF = new DataFactory<RDF.BaseQuad>();
const EXAMPLE = join(__dirname, 'fixtures', 'example.cottas');

describe('openCottasDocument when @duckdb/node-api cannot be loaded', () => {
  afterEach(() => {
    jest.dontMock('@duckdb/node-api');
    jest.resetModules();
  });

  /** Open the example with the DuckDB backend, while loading `@duckdb/node-api` throws `error`. */
  async function openWithout(error: Error): Promise<unknown> {
    let result: Promise<unknown> | undefined;
    await jest.isolateModulesAsync(async() => {
      jest.doMock<typeof import('@duckdb/node-api')>('@duckdb/node-api', () => {
        throw error;
      });
      const { openCottasDocument } = await import('../lib/CottasDocument');
      result = openCottasDocument(EXAMPLE, DF, { backend: 'duckdb' });
      await result.catch(() => {
        // Inspected below.
      });
    });
    return result;
  }

  it('explains how to get the DuckDB backend when the package is not installed', async() => {
    const missing = Object.assign(new Error(`Cannot find module '@duckdb/node-api'`), { code: 'MODULE_NOT_FOUND' });
    await expect(openWithout(missing)).rejects
      .toThrow(`The 'duckdb' COTTAS backend needs the package @duckdb/node-api, which is not installed.`);
  });

  it('passes on a module of DuckDB itself that cannot be found', async() => {
    const missing = Object.assign(new Error(`Cannot find module '@duckdb/node-bindings-linux-x64'`), {
      code: 'MODULE_NOT_FOUND',
    });
    await expect(openWithout(missing)).rejects.toBe(missing);
  });

  it('passes on any other failure to load DuckDB', async() => {
    const broken = new Error(`@duckdb/node-api failed to initialize`);
    await expect(openWithout(broken)).rejects.toBe(broken);
  });

  it('still opens documents with the native backend', async() => {
    await jest.isolateModulesAsync(async() => {
      jest.doMock<typeof import('@duckdb/node-api')>('@duckdb/node-api', () => {
        throw new Error('not installed');
      });
      const { openCottasDocument } = await import('../lib/CottasDocument');
      const document = await openCottasDocument(EXAMPLE, DF);
      const { totalCount } = await document.countPattern(DF.variable('s'), DF.variable('p'), DF.variable('o'));
      expect(totalCount).toBeGreaterThan(0);
      await document.close();
    });
  });
});
