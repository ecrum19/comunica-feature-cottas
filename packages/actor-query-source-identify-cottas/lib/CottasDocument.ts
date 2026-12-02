import type { ComunicaDataFactory } from '@comunica/types';
import type * as RDF from '@rdfjs/types';
import { errorMessage } from './CottasTerms';
import { validateLocalPath } from './CottasUtil';
import type { ChunkCache } from './native/ChunkCache';
import { NativeCottasDocument } from './native/NativeCottasDocument';
import type { ColumnChunk } from './parquet/ColumnChunk';

/** Cardinality information returned by a COTTAS pattern scan. */
export interface ICottasCountResult {
  totalCount: number;
  hasExactCount: boolean;
}

/** Graph-matching options shared by the COTTAS read operations. */
export interface ICottasGraphOptions {
  /**
   * Whether the default graph is the union of all graphs, as set by
   * Comunica's `KeysQueryOperation.unionDefaultGraph` context entry.
   */
  unionDefaultGraph?: boolean;
}

/** One triple pattern taking part in a pushed-down join. */
export interface ICottasJoinPattern {
  subject: RDF.Term;
  predicate: RDF.Term;
  object: RDF.Term;
  graph: RDF.Term;
}

/**
 * A live cursor over a pushed-down query.
 *
 * The query runs once, streaming its results, so consuming it page by page never re-executes it.
 */
export interface ICottasCursor<T> {
  read: (count: number) => Promise<T[]>;
  close: () => Promise<void>;
}

/** A live cursor over a pushed-down join. */
export type ICottasJoinCursor = ICottasCursor<RDF.Bindings>;

/** A join opened together with its count; see {@link CottasDocument.openCountedJoin}. */
export interface ICottasCountedJoin {
  cursor: ICottasJoinCursor;
  count: Promise<ICottasCountResult>;
}

/**
 * One binding pushed into a bound join, as the values it gives the join's variables by name.
 *
 * Only variables the join mentions are listed; a variable missing from the map is unbound, which
 * matches anything. The terms must already be local to this document: a blank node here is one of
 * the document's own blank nodes.
 */
export type CottasBoundRow = Map<string, RDF.Term>;

/** One solution of a bound join, tagged with the position of the pushed binding it extends. */
export interface ICottasBoundSolution {
  row: number;
  bindings: RDF.Bindings;
}

/** A bounded page of COTTAS bindings. */
export interface ICottasBindingsResult {
  bindings: RDF.Bindings[];
}

/** The narrow adapter contract between Comunica and the COTTAS runtime. */
export interface CottasDocument {
  readonly closed?: boolean;
  readonly hasGraphColumn: boolean;

  countPattern: (
    subject: RDF.Term,
    predicate: RDF.Term,
    object: RDF.Term,
    graph?: RDF.Term,
    options?: ICottasGraphOptions,
  ) => Promise<ICottasCountResult>;

  searchBindings: (
    bindingsFactory: RDF.BindingsFactory,
    subject: RDF.Term,
    predicate: RDF.Term,
    object: RDF.Term,
    graph: RDF.Term | undefined,
    options: ICottasGraphOptions & { offset: number; limit: number },
  ) => Promise<ICottasBindingsResult>;

  /**
   * Look up a pattern's solutions without waiting, if the document can answer it that way: undefined
   * when that would mean reading the file, or producing more solutions than is reasonable at once.
   * Engines use this for index nested-loop joins, falling back to `searchBindings`.
   */
  searchBindingsSynchronous?: (
    bindingsFactory: RDF.BindingsFactory,
    subject: RDF.Term,
    predicate: RDF.Term,
    object: RDF.Term,
    graph: RDF.Term,
    options: ICottasGraphOptions,
  ) => RDF.Bindings[] | undefined;

  countJoin: (
    patterns: ICottasJoinPattern[],
    options?: ICottasGraphOptions,
  ) => Promise<ICottasCountResult>;

  openJoin: (
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    options?: ICottasGraphOptions,
  ) => Promise<ICottasJoinCursor>;

  /**
   * Open a join and count it in one evaluation, where a backend can: the same as {@link countJoin}
   * followed by {@link openJoin}, without evaluating the join twice when it is small enough to count.
   */
  openCountedJoin?: (
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    options?: ICottasGraphOptions,
  ) => Promise<ICottasCountedJoin>;

  /**
   * Join a block of bindings with a basic graph pattern in one query.
   *
   * Every solution is tagged with the row it extends, so the caller can merge it with the full
   * binding, including variables the pattern does not mention.
   */
  openBoundJoin: (
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    rows: CottasBoundRow[],
    options?: ICottasGraphOptions,
  ) => Promise<ICottasCursor<ICottasBoundSolution>>;

  /** Return the solutions of a basic graph pattern that are compatible with at least one row. */
  openFilterJoin: (
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    rows: CottasBoundRow[],
    options?: ICottasGraphOptions,
  ) => Promise<ICottasJoinCursor>;

  close: () => Promise<void>;
}

/** The engines that can answer queries over a COTTAS file. */
export type CottasBackend = 'native' | 'duckdb';

/** How a COTTAS document is opened. */
export interface ICottasDocumentOptions {
  /**
   * `native` reads the Parquet pages directly; `duckdb` translates every operation into SQL for
   * DuckDB, which must then be installed.
   */
  backend?: CottasBackend;
  /** The cache of decoded column chunks the native backend shares across documents. */
  cache?: ChunkCache<ColumnChunk>;
}

/** The backend used when none is given. */
export const DEFAULT_COTTAS_BACKEND: CottasBackend = 'native';

/** Open and validate one local COTTAS document. */
export async function openCottasDocument(
  inputPath: string,
  dataFactory: ComunicaDataFactory,
  options: ICottasDocumentOptions = {},
): Promise<CottasDocument> {
  const cottasPath = await validateLocalPath(inputPath);
  const backend = options.backend ?? DEFAULT_COTTAS_BACKEND;
  if (backend === 'native') {
    try {
      return await NativeCottasDocument.open(cottasPath, dataFactory, options.cache);
    } catch (error: unknown) {
      throw new Error(`Unable to open COTTAS file '${cottasPath}': ${errorMessage(error)}`);
    }
  }
  const { openDuckDBCottasDocument } = await loadDuckDBBackend();
  return openDuckDBCottasDocument(cottasPath, dataFactory);
}

/**
 * Load the DuckDB backend, which is loaded only when asked for: its native module takes most of a
 * second to load. `@duckdb/node-api` is an optional peer dependency, so that installing this package
 * does not download a native binary nobody uses by default.
 */
async function loadDuckDBBackend(): Promise<typeof import('./DuckDBCottasDocument')> {
  try {
    return await import('./DuckDBCottasDocument');
  } catch (error: unknown) {
    if ((<NodeJS.ErrnoException> error).code === 'MODULE_NOT_FOUND' &&
      errorMessage(error).includes('@duckdb/node-api')) {
      throw new Error(`The 'duckdb' COTTAS backend needs the package @duckdb/node-api, which is not installed. ` +
        `Install it next to Comunica, or use the 'native' backend.`);
    }
    throw error;
  }
}
