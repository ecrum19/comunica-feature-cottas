import type { ComunicaDataFactory } from '@comunica/types';
import type * as RDF from '@rdfjs/types';
import { CardinalityCache } from '../CardinalityCache';
import type {
  CottasBoundRow,
  CottasDocument,
  ICottasBindingsResult,
  ICottasBoundSolution,
  ICottasCountResult,
  ICottasCursor,
  ICottasGraphOptions,
  ICottasJoinCursor,
  ICottasJoinPattern,
} from '../CottasDocument';
import type { CottasTermMatch } from '../CottasTerms';
import { CottasTermCodec } from '../CottasTerms';
import {
  CARDINALITY_CACHE_SIZE,
  cardinalityKey,
  emptyCursor,
  INDEX_ORDERS,
  isReadableFile,
  siblingPath,
} from '../CottasUtil';
import type { IColumnChunkData } from '../parquet/PageDecoder';
import { ParquetFile } from '../parquet/ParquetFile';
import type { CottasColumn } from '../parquet/ParquetMetadata';
import { ChunkCache } from './ChunkCache';
import { JoinExecutor } from './JoinExecutor';
import type { IJoinPlan } from './JoinPlanner';
import { planJoin, variablesOf } from './JoinPlanner';
import type { IIndexChoice, IPreparedPattern, RowColumns, SlotValue } from './PatternMatcher';
import { passes, PatternMatcher, termKey, valueAt } from './PatternMatcher';
import type { IRowRange } from './SortedIndex';
import { SortedIndex, withChunks } from './SortedIndex';
import { TermCache } from './TermCache';

/** Terms kept parsed per document; see {@link TermCache}. */
const TERM_CACHE_SIZE = 100_000;
/** Intermediate solutions an exact `countJoin` may produce before it settles for an estimate. */
const COUNT_BUDGET = 50_000;
/** The default budget of the decoded data cache shared by all native documents, in megabytes. */
export const DEFAULT_CACHE_SIZE = 512;

/** The cache all native documents share unless given another; see {@link sharedChunkCache}. */
let defaultCache: ChunkCache<IColumnChunkData> | undefined;

/**
 * The process-wide cache of decoded column chunks, resized to `megabytes`.
 *
 * One cache serves every document, so a federation over many files stays within one budget.
 */
export function sharedChunkCache(megabytes = DEFAULT_CACHE_SIZE): ChunkCache<IColumnChunkData> {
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
  private readonly files: ParquetFile[];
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
    this.files = files;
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
    cache: ChunkCache<IColumnChunkData> = sharedChunkCache(),
  ): Promise<NativeCottasDocument> {
    const files = [ await ParquetFile.open(cottasPath) ];
    try {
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
    } catch (error: unknown) {
      await Promise.all(files.map(file => file.close()));
      throw error;
    }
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
    // Rows that constrain the join's variables to the same terms share one evaluation.
    const groups = new Map<string, { constraints: Map<number, CottasTermMatch>; rows: number[] }>();
    for (const [ position, row ] of rows.entries()) {
      const constraints = new Map<number, CottasTermMatch>();
      const key: string[] = [];
      for (const [ variable, term ] of row) {
        const slot = slotOf.get(variable);
        if (slot !== undefined) {
          constraints.set(slot, this.matcher.match(term));
          key[slot] = termKey(term);
        }
      }
      const groupKey = key.join('\u0000');
      const group = groups.get(groupKey);
      if (group) {
        group.rows.push(position);
      } else {
        groups.set(groupKey, { constraints, rows: [ position ]});
      }
    }
    const pending = [ ...groups.values() ];
    let current: { cursor: ICottasJoinCursor; rows: number[] } | undefined;
    let closed = false;
    return {
      read: async(count: number): Promise<ICottasBoundSolution[]> => {
        const result: ICottasBoundSolution[] = [];
        while (result.length < count) {
          if (closed) {
            break;
          }
          if (!current) {
            const group = pending.shift();
            if (!group) {
              break;
            }
            const plan = await planJoin(this.matcher, patterns, options, slotOf, group.constraints);
            const decode = (solutions: SlotValue[][]): RDF.Bindings[] =>
              this.toBindings(bindingsFactory, variables, slots, solutions);
            const cursor = plan ? this.cursor(plan, slotOf.size, decode) : emptyCursor<RDF.Bindings>();
            current = { cursor, rows: group.rows };
          }
          // Every solution extends each row of its group, so a page may run over `count` by a group.
          const solutions = await current.cursor.read(Math.ceil((count - result.length) / current.rows.length));
          if (solutions.length === 0) {
            await current.cursor.close();
            current = undefined;
            continue;
          }
          for (const bindings of solutions) {
            for (const row of current.rows) {
              result.push({ row, bindings });
            }
          }
        }
        return result;
      },
      close: async(): Promise<void> => {
        closed = true;
        await current?.cursor.close();
      },
    };
  }

  public async openFilterJoin(
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    rows: CottasBoundRow[],
    options: ICottasGraphOptions = {},
  ): Promise<ICottasJoinCursor> {
    this.assertOpen();
    const slotOf = slotsOf(patterns);
    const filter = this.rowFilter(slotOf, rows);
    if (filter === true) {
      // A row that binds none of the join's variables is compatible with every solution.
      return this.openJoin(bindingsFactory, patterns, options);
    }
    const plan = filter ? await planJoin(this.matcher, patterns, options, slotOf) : undefined;
    if (!plan || !filter) {
      return emptyCursor();
    }
    const variables = this.joinVariables(slotOf);
    const slots = [ ...slotOf.values() ];
    // A semi-join: the pattern is evaluated once, and each solution is kept once, however many rows
    // it is compatible with.
    return this.cursor(plan, slotOf.size, solutions =>
      this.toBindings(bindingsFactory, variables, slots, solutions.filter(filter)));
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
    await Promise.all(this.files.map(file => file.close()));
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
      const value = valueAt(columns[column]!, row);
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
    this.executors.add(executor);
    const batches = executor.solutions();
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

  /**
   * A test for the solutions compatible with at least one of `rows`.
   *
   * Returns true when a row binds none of the join's variables, which every solution is compatible
   * with, and false when there are no rows. Rows are grouped by the variables they bind, and each
   * group by every combination of the spellings of its terms, so most solutions are tested with one
   * hash lookup per group. Language-tagged literals match case-insensitively, so groups holding one
   * are tested row by row instead.
   */
  private rowFilter(
    slotOf: Map<string, number>,
    rows: CottasBoundRow[],
  ): ((solution: SlotValue[]) => boolean) | boolean {
    if (rows.length === 0) {
      return false;
    }
    const groups = new Map<string, { slots: number[]; keys: Set<string>; matches: CottasTermMatch[][] }>();
    for (const row of rows) {
      const slots: number[] = [];
      const matches: CottasTermMatch[] = [];
      for (const [ variable, term ] of row) {
        const slot = slotOf.get(variable);
        if (slot !== undefined) {
          slots.push(slot);
          matches.push(this.matcher.match(term));
        }
      }
      if (slots.length === 0) {
        return true;
      }
      const order = slots.map((_slot, index) => index).sort((left, right) => slots[left] - slots[right]);
      const sortedSlots = order.map(index => slots[index]);
      const sortedMatches = order.map(index => matches[index]);
      const groupKey = sortedSlots.join(',');
      let group = groups.get(groupKey);
      if (!group) {
        group = { slots: sortedSlots, keys: new Set(), matches: []};
        groups.set(groupKey, group);
      }
      if (sortedMatches.every(match => match.kind === 'exact')) {
        let keys: string[][] = [[]];
        for (const match of sortedMatches) {
          keys = keys.flatMap(prefix => (<{ encodings: string[] }> match).encodings.map(value => [ ...prefix, value ]));
        }
        for (const key of keys) {
          group.keys.add(key.join('\u0000'));
        }
      } else {
        group.matches.push(sortedMatches);
      }
    }
    const tests = [ ...groups.values() ];
    return (solution: SlotValue[]): boolean => tests.some(({ slots, keys, matches }) => {
      const values = slots.map(slot => solution[slot]);
      if (values.some(value => typeof value !== 'string')) {
        return false;
      }
      return keys.has(values.join('\u0000')) || matches.some(row => row.every((match, index) =>
        matchesValue(match, <string> values[index])));
    });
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

/** Whether a stored value matches a term, by any of its spellings. */
function matchesValue(match: CottasTermMatch, value: string): boolean {
  return match.kind === 'exact' ?
    match.encodings.includes(value) :
    match.spellings.some(({ lexical, folded }) => value.startsWith(lexical) && value.toLowerCase() === folded);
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
