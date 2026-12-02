import type { ComunicaDataFactory } from '@comunica/types';
import type * as RDF from '@rdfjs/types';
import { CardinalityCache } from '../CardinalityCache';
import type {
  CottasBoundRow,
  CottasDocument,
  ICottasBindingsResult,
  ICottasBoundSolution,
  ICottasCountedJoin,
  ICottasCountResult,
  ICottasCursor,
  ICottasGraphOptions,
  ICottasJoinCursor,
  ICottasJoinPattern,
} from '../CottasDocument';
import { CottasTermCodec } from '../CottasTerms';
import {
  CARDINALITY_CACHE_SIZE,
  cardinalityKey,
  emptyCursor,
  INDEX_ORDERS,
  isReadableFile,
  siblingPath,
} from '../CottasUtil';
import type { ColumnChunk } from '../parquet/ColumnChunk';
import { ParquetFile } from '../parquet/ParquetFile';
import type { CottasColumn } from '../parquet/ParquetMetadata';
import { BoundRowGroup } from './BoundRowGroup';
import { ChunkCache } from './ChunkCache';
import { JoinExecutor } from './JoinExecutor';
import type { IJoinPlan } from './JoinPlanner';
import { planJoin, variablesOf } from './JoinPlanner';
import type { IIndexChoice, IPreparedPattern, RowColumns, SlotValue } from './PatternMatcher';
import { passes, PatternMatcher } from './PatternMatcher';
import type { IRowRange, LoadedChunks } from './SortedIndex';
import { MissingChunk, SortedIndex, withChunks } from './SortedIndex';
import { TermCache } from './TermCache';

/** Terms kept parsed per document; see {@link TermCache}. */
const TERM_CACHE_SIZE = 100_000;
/** The most rows a synchronous lookup scans; larger patterns are streamed instead. */
const SYNCHRONOUS_LIMIT = 10_000;
/** Passed to synchronous lookups, which never load anything. */
const NOTHING_LOADED: LoadedChunks = new Map();
/** Intermediate solutions an exact `countJoin` may produce before it settles for an estimate. */
const COUNT_BUDGET = 50_000;
/** The default budget of the decoded data cache shared by all native documents, in megabytes. */
export const DEFAULT_CACHE_SIZE = 512;

/** The cache all native documents share unless given another; see {@link sharedChunkCache}. */
let defaultCache: ChunkCache<ColumnChunk> | undefined;

/**
 * The process-wide cache of decoded column chunks, resized to `megabytes`.
 *
 * One cache serves every document, so a federation over many files stays within one budget.
 */
export function sharedChunkCache(megabytes = DEFAULT_CACHE_SIZE): ChunkCache<ColumnChunk> {
  const budget = megabytes * 1024 * 1024;
  if (defaultCache) {
    defaultCache.resize(budget);
  } else {
    defaultCache = new ChunkCache(budget);
  }
  return defaultCache;
}

/**
 * A COTTAS document read directly from its Parquet files, without a database.
 *
 * Patterns are answered by binary search over the sorted index files, and basic graph patterns by an
 * index nested-loop join over them; see {@link PatternMatcher} and {@link JoinExecutor}. Decoded
 * column chunks live in a cache shared with every other document, and terms are parsed once per
 * document. Joins compare the strings stored in the files and only build RDF terms for the
 * solutions they return, so they behave exactly like the SQL the DuckDB backend generates.
 */
export class NativeCottasDocument implements CottasDocument {
  public closed = false;
  public readonly hasGraphColumn: boolean;

  private readonly cottasPath: string;
  private readonly dataFactory: ComunicaDataFactory;
  private readonly matcher: PatternMatcher;
  private readonly terms: TermCache;
  private readonly cardinalities = new CardinalityCache<ICottasCountResult>(CARDINALITY_CACHE_SIZE);
  private readonly executors = new Set<JoinExecutor>();

  private constructor(
    cottasPath: string,
    files: ParquetFile[],
    indexes: IIndexChoice[],
    dataFactory: ComunicaDataFactory,
  ) {
    this.cottasPath = cottasPath;
    this.dataFactory = dataFactory;
    this.hasGraphColumn = files[0].meta.columns.includes('g');
    const codec = new CottasTermCodec(dataFactory, cottasPath);
    this.matcher = new PatternMatcher(indexes, this.hasGraphColumn, codec);
    this.terms = new TermCache(codec, TERM_CACHE_SIZE);
  }

  /**
   * Open a COTTAS file and its sibling index files, reading only their footers.
   *
   * @param cottasPath The absolute path of the primary file.
   * @param dataFactory Creates the terms of solutions.
   * @param cache The decoded data cache, by default the one shared by all documents.
   */
  public static async open(
    cottasPath: string,
    dataFactory: ComunicaDataFactory,
    cache: ChunkCache<ColumnChunk> = sharedChunkCache(),
  ): Promise<NativeCottasDocument> {
    const files = [ await ParquetFile.open(cottasPath) ];
    // The file name tells the order when the file does not; the primary file is assumed `spog`.
    const named: CottasColumn[][] = [ INDEX_ORDERS[0].components ];
    const columns = files[0].meta.columns;
    // Sibling files holding the same data in another row order are optional; a source with only
    // the primary file keeps working, scanning where it cannot search.
    for (const order of INDEX_ORDERS.slice(1)) {
      const sibling = siblingPath(cottasPath, order.name);
      if (await isReadableFile(sibling)) {
        const file = await ParquetFile.open(sibling);
        files.push(file);
        named.push(order.components);
        if (file.meta.columns.join(',') !== columns.join(',')) {
          throw new Error(`index '${sibling}' has columns ${file.meta.columns.join(', ')} but the primary file has ${
            columns.join(', ')}`);
        }
      }
    }
    const indexes: IIndexChoice[] = [];
    for (const [ position, file ] of files.entries()) {
      const components = indexOrder(file, named[position]);
      // Two files claiming one order are the same index; the first, the primary file, is used.
      if (!indexes.some(index => index.components.join('') === components.join(''))) {
        indexes.push({ components, index: new SortedIndex(file, components, cache) });
      }
    }
    return new NativeCottasDocument(cottasPath, files, indexes, dataFactory);
  }

  public async countPattern(
    subject: RDF.Term,
    predicate: RDF.Term,
    object: RDF.Term,
    graph: RDF.Term = this.dataFactory.defaultGraph(),
    options: ICottasGraphOptions = {},
  ): Promise<ICottasCountResult> {
    this.assertOpen();
    const key = cardinalityKey(subject, predicate, object, graph, options);
    const cached = this.cardinalities.get(key);
    if (cached) {
      return cached;
    }
    const pending = this.countPrepared(this.preparePattern({ subject, predicate, object, graph }, options));
    this.cardinalities.set(key, pending);
    return pending;
  }

  public async searchBindings(
    bindingsFactory: RDF.BindingsFactory,
    subject: RDF.Term,
    predicate: RDF.Term,
    object: RDF.Term,
    graph: RDF.Term = this.dataFactory.defaultGraph(),
    options: ICottasGraphOptions & { offset: number; limit: number },
  ): Promise<ICottasBindingsResult> {
    if (!Number.isSafeInteger(options.offset) || options.offset < 0 ||
      !Number.isSafeInteger(options.limit) || options.limit <= 0) {
      throw new TypeError('COTTAS page offset must be non-negative and its limit must be positive.');
    }
    this.assertOpen();
    const pattern = { subject, predicate, object, graph };
    const prepared = this.preparePattern(pattern, options);
    if (!prepared) {
      return { bindings: []};
    }
    const solutions: SlotValue[][] = [];
    let skip = options.offset;
    for (const range of await this.patternRanges(prepared)) {
      if (solutions.length >= options.limit) {
        break;
      }
      const checks = range.exact ? prepared.residual : prepared.checks;
      // A run that needs no checks is sliced, not scanned.
      if (checks.length === 0 && skip >= range.end - range.start) {
        skip -= range.end - range.start;
        continue;
      }
      const columns = await withChunks(loaded => this.matcher.tryColumns(prepared, range, loaded));
      for (let row = range.start; row < range.end && solutions.length < options.limit; row++) {
        if (checks.length > 0 && !passes(checks, columns, row, [])) {
          continue;
        }
        if (skip > 0) {
          if (checks.length === 0) {
            row += skip - 1;
            skip = 0;
          } else {
            skip--;
          }
          continue;
        }
        solutions.push(this.patternSolution(prepared, columns, range, row));
      }
    }
    const variables = prepared.outputs.map(({ slot }) => slot);
    return { bindings: this.toBindings(bindingsFactory, this.slotVariables(pattern), variables, solutions) };
  }

  public searchBindingsSynchronous(
    bindingsFactory: RDF.BindingsFactory,
    subject: RDF.Term,
    predicate: RDF.Term,
    object: RDF.Term,
    graph: RDF.Term,
    options: ICottasGraphOptions,
  ): RDF.Bindings[] | undefined {
    if (this.closed) {
      return undefined;
    }
    const pattern = { subject, predicate, object, graph };
    const prepared = this.preparePattern(pattern, options);
    if (!prepared) {
      return [];
    }
    const ranges = this.matcher.tryRanges(prepared, [], NOTHING_LOADED);
    if (ranges instanceof MissingChunk ||
      ranges.reduce((rows, range) => rows + range.end - range.start, 0) > SYNCHRONOUS_LIMIT) {
      return undefined;
    }
    const solutions: SlotValue[][] = [];
    for (const range of ranges) {
      const columns = this.matcher.tryColumns(prepared, range, NOTHING_LOADED);
      if (columns instanceof MissingChunk) {
        return undefined;
      }
      const checks = range.exact ? prepared.residual : prepared.checks;
      for (let row = range.start; row < range.end; row++) {
        if (checks.length === 0 || passes(checks, columns, row, [])) {
          solutions.push(this.patternSolution(prepared, columns, range, row));
        }
      }
    }
    const variables = prepared.outputs.map(({ slot }) => slot);
    return this.toBindings(bindingsFactory, this.slotVariables(pattern), variables, solutions);
  }

  public async countJoin(
    patterns: ICottasJoinPattern[],
    options: ICottasGraphOptions = {},
  ): Promise<ICottasCountResult> {
    this.assertOpen();
    const slotOf = slotsOf(patterns);
    const plan = await planJoin(this.matcher, patterns, options, slotOf);
    if (!plan) {
      return { totalCount: 0, hasExactCount: true };
    }
    const { count, exact } = await new JoinExecutor(this.matcher, plan, slotOf.size).count(COUNT_BUDGET);
    return { totalCount: count, hasExactCount: exact };
  }

  public async openJoin(
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    options: ICottasGraphOptions = {},
  ): Promise<ICottasJoinCursor> {
    this.assertOpen();
    const slotOf = slotsOf(patterns);
    const plan = await planJoin(this.matcher, patterns, options, slotOf);
    if (!plan) {
      return emptyCursor();
    }
    const variables = this.joinVariables(slotOf);
    const slots = [ ...slotOf.values() ];
    return this.cursor(plan, slotOf.size, solutions => this.toBindings(bindingsFactory, variables, slots, solutions));
  }

  /**
   * Open a join and count it in the same evaluation.
   *
   * The engine asks for the count of every join it opens, before it reads the join. Counting
   * separately evaluated every join up to the counting budget twice, which cost a seventh of a warm
   * WatDiv C3. Instead the join is evaluated ahead, its solutions kept, until it either ends, giving
   * the exact count, or has done more than `budget` intermediate or final solutions of work, giving an
   * estimate from its progress, as {@link countJoin} would. The cursor then returns the kept solutions
   * and continues the same evaluation. At most about `budget` solutions are held at once.
   *
   * @param bindingsFactory Makes the bindings returned.
   * @param patterns The join.
   * @param options How graphs are matched.
   * @param budget The work after which the count becomes an estimate.
   */
  public async openCountedJoin(
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    options: ICottasGraphOptions = {},
    budget = COUNT_BUDGET,
  ): Promise<ICottasCountedJoin> {
    this.assertOpen();
    const slotOf = slotsOf(patterns);
    const plan = await planJoin(this.matcher, patterns, options, slotOf);
    if (!plan) {
      return { cursor: emptyCursor(), count: Promise.resolve({ totalCount: 0, hasExactCount: true }) };
    }
    const variables = this.joinVariables(slotOf);
    const slots = [ ...slotOf.values() ];
    const executor = new JoinExecutor(this.matcher, plan, slotOf.size);
    const solutions = executor.solutions();
    const ahead: SlotValue[][][] = [];
    const count = (async(): Promise<ICottasCountResult> => {
      const { progress } = executor;
      while (progress.intermediate <= budget && progress.count <= budget) {
        const batch = await solutions.next();
        if (batch.done) {
          // A cursor closed early ends the evaluation too, which leaves the count unfinished.
          return executor.stopped ?
              { totalCount: executor.estimate(), hasExactCount: false } :
              { totalCount: progress.count, hasExactCount: true };
        }
        ahead.push(batch.value);
      }
      return { totalCount: executor.estimate(), hasExactCount: false };
    })();
    // The cursor only reads on once the count is known, so the two never advance the evaluation together.
    async function* batches(): AsyncGenerator<SlotValue[][]> {
      try {
        await count;
        for (let batch = ahead.shift(); batch; batch = ahead.shift()) {
          yield batch;
        }
        for (let batch = await solutions.next(); !batch.done; batch = await solutions.next()) {
          yield batch.value;
        }
      } finally {
        // eslint-disable-next-line unicorn/no-useless-undefined -- the generator returns nothing.
        await solutions.return(undefined);
      }
    }
    const cursor = this.executorCursor(executor, batches(), batch =>
      this.toBindings(bindingsFactory, variables, slots, batch));
    return { cursor, count };
  }

  public async openBoundJoin(
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    rows: CottasBoundRow[],
    options: ICottasGraphOptions = {},
  ): Promise<ICottasCursor<ICottasBoundSolution>> {
    this.assertOpen();
    const slotOf = slotsOf(patterns);
    const variables = this.joinVariables(slotOf);
    const slots = [ ...slotOf.values() ];
    // Each group is evaluated once, and every solution extends each of its rows it is compatible with.
    return this.groupCursor(BoundRowGroup.group(slotOf, rows, term => this.matcher.match(term)), async(group) => {
      const plan = await planJoin(this.matcher, patterns, options, slotOf, group.constraints);
      return plan && this.cursor(plan, slotOf.size, (solutions) => {
        const tagged = solutions.map(solution => group.rowsOf(solution));
        const compatible = solutions.filter((_solution, index) => tagged[index].length > 0);
        const bindings = this.toBindings(bindingsFactory, variables, slots, compatible);
        return tagged.filter(matches => matches.length > 0)
          .flatMap((matches, index) => matches.map(row => ({ row, bindings: bindings[index] })));
      });
    });
  }

  public async openFilterJoin(
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    rows: CottasBoundRow[],
    options: ICottasGraphOptions = {},
  ): Promise<ICottasJoinCursor> {
    this.assertOpen();
    const slotOf = slotsOf(patterns);
    const groups = BoundRowGroup.group(slotOf, rows, term => this.matcher.match(term));
    if (groups.some(group => group.slots.length === 0)) {
      // A row that binds none of the join's variables is compatible with every solution.
      return this.openJoin(bindingsFactory, patterns, options);
    }
    const variables = this.joinVariables(slotOf);
    const slots = [ ...slotOf.values() ];
    const evaluate = async(group: BoundRowGroup): Promise<ICottasCursor<SlotValue[]> | undefined> => {
      const plan = await planJoin(this.matcher, patterns, options, slotOf, group.constraints);
      return plan && this.cursor(plan, slotOf.size, solutions =>
        solutions.filter(solution => group.rowsOf(solution).length > 0));
    };
    const decode = (solutions: SlotValue[][]): RDF.Bindings[] =>
      this.toBindings(bindingsFactory, variables, slots, solutions);
    if (groups.length < 2) {
      // A semi-join: each solution is returned once, however many rows it is compatible with.
      const cursor = groups.length === 0 ? undefined : await evaluate(groups[0]);
      return cursor ? mapCursor(cursor, decode) : emptyCursor();
    }
    // A solution compatible with rows of several groups is found once per group. Every match that
    // produces a solution is compatible with the same rows, so each group finds all of a solution's
    // matches or none: keeping, per solution, the most copies any group found keeps every match once.
    const copies = new Map<string, { solution: SlotValue[]; count: number }>();
    for (const group of groups) {
      const cursor = await evaluate(group);
      const found = new Map<string, { solution: SlotValue[]; count: number }>();
      for (const solution of cursor ? await drainCursor(cursor) : []) {
        const key = JSON.stringify(solution);
        const entry = found.get(key);
        if (entry) {
          entry.count++;
        } else {
          found.set(key, { solution, count: 1 });
        }
      }
      for (const [ key, entry ] of found) {
        if (entry.count > (copies.get(key)?.count ?? 0)) {
          copies.set(key, entry);
        }
      }
    }
    const solutions = [ ...copies.values() ].flatMap(({ solution, count }) =>
      Array.from<SlotValue[]>({ length: count }).fill(solution));
    let position = 0;
    return {
      read: async(count: number): Promise<RDF.Bindings[]> => {
        const page = solutions.slice(position, position + count);
        position += page.length;
        return decode(page);
      },
      close: async(): Promise<void> => {
        position = solutions.length;
      },
    };
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.cardinalities.clear();
    for (const executor of this.executors) {
      executor.close();
    }
  }

  /**
   * Stream the results of several evaluations one after the other, each started when the previous one
   * is exhausted. An evaluation that cannot match returns undefined.
   */
  private groupCursor<G, T>(
    groups: G[],
    evaluate: (group: G) => Promise<ICottasCursor<T> | undefined>,
  ): ICottasCursor<T> {
    const pending = [ ...groups ];
    let current: ICottasCursor<T> | undefined;
    let closed = false;
    return {
      read: async(count: number): Promise<T[]> => {
        const result: T[] = [];
        while (result.length < count) {
          if (closed) {
            break;
          }
          if (!current) {
            const group = pending.shift();
            if (group === undefined) {
              break;
            }
            current = await evaluate(group) ?? emptyCursor<T>();
          }
          const page = await current.read(count - result.length);
          if (page.length === 0) {
            await current.close();
            current = undefined;
          }
          result.push(...page);
        }
        return result;
      },
      close: async(): Promise<void> => {
        closed = true;
        await current?.close();
      },
    };
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`The COTTAS document '${this.cottasPath}' is closed.`);
    }
  }

  /** Compile a single pattern, numbering its variables in order. */
  private preparePattern(pattern: ICottasJoinPattern, options: ICottasGraphOptions): IPreparedPattern | undefined {
    return this.matcher.prepare(pattern, options, slotsOf([ pattern ]));
  }

  private async patternRanges(prepared: IPreparedPattern): Promise<IRowRange[]> {
    return withChunks(loaded => this.matcher.tryRanges(prepared, [], loaded));
  }

  private async countPrepared(prepared: IPreparedPattern | undefined): Promise<ICottasCountResult> {
    let totalCount = 0;
    for (const range of prepared ? await this.patternRanges(prepared) : []) {
      const checks = range.exact ? prepared!.residual : prepared!.checks;
      if (checks.length === 0) {
        totalCount += range.end - range.start;
      } else {
        const columns = await withChunks(loaded => this.matcher.tryColumns(prepared!, range, loaded));
        for (let row = range.start; row < range.end; row++) {
          if (passes(checks, columns, row, [])) {
            totalCount++;
          }
        }
      }
    }
    return { totalCount, hasExactCount: true };
  }

  /** The values a single pattern's row binds its variables to. */
  private patternSolution(prepared: IPreparedPattern, columns: RowColumns, range: IRowRange, row: number): SlotValue[] {
    const solution: SlotValue[] = [];
    for (const { column, slot } of prepared.outputs) {
      const value = columns[column]!.valueAt(row);
      if (value === null && column !== 'g') {
        throw new TypeError(`COTTAS row ${prepared.index.firstRow(range.group) + row} has a non-string or null '${
          column}' value.`);
      }
      solution[slot] = value;
    }
    return solution;
  }

  /** Stream a planned join through `decode`, closing it with the document. */
  private cursor<T>(plan: IJoinPlan, slotCount: number, decode: (solutions: SlotValue[][]) => T[]): ICottasCursor<T> {
    const executor = new JoinExecutor(this.matcher, plan, slotCount);
    return this.executorCursor(executor, executor.solutions(), decode);
  }

  /** Stream the solutions of an executor through `decode`, closing it with the document. */
  private executorCursor<T>(
    executor: JoinExecutor,
    batches: AsyncGenerator<SlotValue[][]>,
    decode: (solutions: SlotValue[][]) => T[],
  ): ICottasCursor<T> {
    this.executors.add(executor);
    let pending: T[] = [];
    let exhausted = false;
    let closed = false;
    const close = async(): Promise<void> => {
      if (!closed) {
        closed = true;
        pending = [];
        executor.close();
        this.executors.delete(executor);
        // eslint-disable-next-line unicorn/no-useless-undefined -- the generator returns nothing.
        await batches.return(undefined);
      }
    };
    return {
      read: async(count: number): Promise<T[]> => {
        while (!exhausted && pending.length < count) {
          if (closed) {
            break;
          }
          const batch = await batches.next();
          if (batch.done) {
            exhausted = true;
          } else {
            pending.push(...decode(batch.value));
          }
        }
        return pending.splice(0, count);
      },
      close,
    };
  }

  /**
   * Turn solutions into bindings of `variables`, held in `slots`.
   *
   * Terms are parsed for the whole batch at once, each distinct one once.
   */
  private toBindings(
    bindingsFactory: RDF.BindingsFactory,
    variables: RDF.Variable[],
    slots: number[],
    solutions: SlotValue[][],
  ): RDF.Bindings[] {
    const values: string[] = [];
    for (const solution of solutions) {
      for (const slot of slots) {
        const value = solution[slot];
        if (typeof value === 'string') {
          values.push(value);
        }
      }
    }
    const terms = this.terms.terms(values);
    const defaultGraph = this.dataFactory.defaultGraph();
    let next = 0;
    return solutions.map(solution => bindingsFactory.bindings(slots.map((slot, index): [RDF.Variable, RDF.Term] =>
      [ variables[index], typeof solution[slot] === 'string' ? terms[next++] : defaultGraph ])));
  }

  /** The variables of one pattern, in the order of its outputs. */
  private slotVariables(pattern: ICottasJoinPattern): RDF.Variable[] {
    return variablesOf(pattern).map(name => this.dataFactory.variable(name));
  }

  /** The variables of a join, in slot order. */
  private joinVariables(slotOf: Map<string, number>): RDF.Variable[] {
    return [ ...slotOf.keys() ].map(name => this.dataFactory.variable(name));
  }
}

/** Number the variables of a basic graph pattern by first occurrence, which is also their output order. */
function slotsOf(patterns: ICottasJoinPattern[]): Map<string, number> {
  const slotOf = new Map<string, number>();
  for (const pattern of patterns) {
    for (const variable of variablesOf(pattern)) {
      if (!slotOf.has(variable)) {
        slotOf.set(variable, slotOf.size);
      }
    }
  }
  return slotOf;
}

/**
 * The index order a file declares in its `index` key/value metadata, such as `spog`, or `fallback`.
 * Only `s`, `p` and `o` matter for lookups; a graph component sorts last in every known order.
 */
function indexOrder(file: ParquetFile, fallback: CottasColumn[]): CottasColumn[] {
  const declared = file.meta.keyValue.get('index')?.toLowerCase();
  if (declared && /^(?:([spo])(?!.*\1)){3}g?$/u.test(declared)) {
    return [ 0, 1, 2 ].map(index => <CottasColumn> declared[index]);
  }
  return fallback;
}

/** A cursor whose pages are mapped by `map`. */
function mapCursor<S, T>(cursor: ICottasCursor<S>, map: (page: S[]) => T[]): ICottasCursor<T> {
  return {
    read: async(count: number): Promise<T[]> => map(await cursor.read(count)),
    close: cursor.close,
  };
}

/** Read a cursor to its end. */
async function drainCursor<T>(cursor: ICottasCursor<T>): Promise<T[]> {
  const all: T[] = [];
  for (let page = await cursor.read(1024); page.length > 0; page = await cursor.read(1024)) {
    all.push(...page);
  }
  await cursor.close();
  return all;
}
