import type { IJoinPlan } from './JoinPlanner';
import type { IPreparedPattern, PatternMatcher, RowCheck, RowColumns, SlotValue } from './PatternMatcher';
import { passes } from './PatternMatcher';
import type { IIndexKey, IRowRange, LoadedChunks } from './SortedIndex';
import { MissingChunk, withChunks } from './SortedIndex';

/** Intermediate solutions are passed from one step to the next in batches of this many. */
const BATCH_SIZE = 1024;
/** The most solutions of the first step sorted at once; see {@link JoinExecutor}. */
const SORT_SIZE = 262_144;
/** A step that no index can look up by its bound variables is hashed if it matches at most this many rows. */
const HASH_LIMIT = 1_000_000;
/** The longest the executor runs without giving other work on the event loop a turn, in milliseconds. */
const YIELD_INTERVAL = 10;
/** Passed to synchronous lookups on the fast path, where nothing needs to be loaded. */
const NOTHING_LOADED: LoadedChunks = new Map();

/** The rows of a step that no index can look up by its bound variables, by the values they join on. */
interface IHashTable {
  /** The checks the keys stand for, in key order. */
  keyChecks: RowCheck[];
  /** The values of the step's outputs, per row, by key. */
  rows: Map<string, SlotValue[][]>;
}

/** The result of counting a join, which stops early once it has done more work than a budget allows. */
export interface IJoinCount {
  count: number;
  exact: boolean;
}

/** How far an evaluation or a count got; see {@link JoinExecutor.estimate}. */
export interface IJoinProgress {
  /** The solutions found so far. */
  count: number;
  /** The solutions handed from one step to the next so far, a measure of the work done. */
  intermediate: number;
  /** Rows of the first step, and how many of them were looked at. */
  firstRows: number;
  firstProcessed: number;
  /** The count and the first step's rows looked at, when its last batch was fully processed. */
  completedCount: number;
  completedFirst: number;
}

/**
 * Evaluates a planned basic graph pattern as a pipelined index nested-loop join.
 *
 * Solutions are arrays of stored strings, one slot per variable, and flow from step to step in
 * batches, depth first, so memory stays bounded by a few batches per step however large the join.
 * Every step substitutes the bound variables of a solution into its pattern and looks the result up
 * by binary search. A step whose bound variables lead no index would need a scan per solution; it is
 * scanned once instead, into a hash table on the values it joins on.
 *
 * Lookups run synchronously as long as the data they need is cached, and wait only to load it. The
 * executor gives the event loop a turn every few milliseconds, so one long join cannot stall other
 * cursors or a SPARQL endpoint.
 *
 * The solutions of the first step are sorted, up to {@link SORT_SIZE} at a time, by the value the
 * second step looks up first. The first step comes in the order of its own index, which is rarely
 * the order of the next one: the users of a star come out of `posg` grouped by age, and looked up in
 * that order, every batch swept all row groups of `spog` holding users. Once those no longer fit in
 * the cache, every batch decoded them all again (WatDiv-100 C3: 43 GB of decoded chunks for 658 MB
 * of data). Sorted, the lookups of all later steps of a star sweep the index once. Results are a
 * multiset, so their order does not matter.
 */
export class JoinExecutor {
  private readonly matcher: PatternMatcher;
  private readonly steps: IPreparedPattern[];
  private readonly alternatives: (IPreparedPattern | undefined)[];
  private readonly slotCount: number;
  private readonly hashTables: (IHashTable | null | undefined)[];
  /** How far the evaluation got, tracked whether it counts or produces solutions. */
  public readonly progress: IJoinProgress = {
    count: 0,
    intermediate: 0,
    firstRows: 0,
    firstProcessed: 0,
    completedCount: 0,
    completedFirst: 0,
  };

  /** Set while counting: the intermediate solutions after which counting stops. */
  private budget: number | undefined;
  /** The slot whose value the second step looks up first, by which the first step's solutions are sorted. */
  private readonly sortSlot: number | undefined;
  /** The first step's rows looked at when its sorted solutions handed on so far were found. */
  private sortedProcessed = 0;
  private lastYield = performance.now();
  private closed = false;

  public constructor(matcher: PatternMatcher, plan: IJoinPlan, slotCount: number) {
    this.matcher = matcher;
    this.steps = plan.steps;
    this.alternatives = plan.alternatives;
    this.slotCount = slotCount;
    this.hashTables = Array.from({ length: plan.steps.length });
    this.sortSlot = plan.steps[1]?.keys.find((key): key is number => typeof key === 'number');
  }

  /** Stop producing solutions. */
  public close(): void {
    this.closed = true;
  }

  /** Whether the executor was closed, or stopped counting, before it produced every solution. */
  public get stopped(): boolean {
    return this.closed;
  }

  /** All solutions, in batches. */
  public async* solutions(): AsyncGenerator<SlotValue[][]> {
    yield* this.extend(0, [ Array.from<SlotValue>({ length: this.slotCount }) ]);
  }

  /**
   * Count the solutions, giving up on an exact count once more than `budget` intermediate solutions
   * were produced.
   *
   * The last step is not enumerated where its runs need no checks: their lengths are summed. When
   * the budget runs out, the count seen so far is extrapolated from the share of the first step's
   * rows that was processed, and reported as an estimate. It is at least one, since the join may
   * still have solutions.
   */
  public async count(budget: number): Promise<IJoinCount> {
    this.budget = budget;
    for await (const _ of this.solutions()) {
      // Nothing is yielded while counting.
    }
    return this.progress.intermediate <= budget ?
        { count: this.progress.count, exact: true } :
        { count: this.estimate(), exact: false };
  }

  /**
   * Estimate the number of solutions of the whole join from the progress of an evaluation that
   * stopped early, by extrapolating from the share of the first step's rows it processed. It is at
   * least one, since the join may still have solutions.
   */
  public estimate(): number {
    const { progress } = this;
    // Only batches of the first step that were processed to the end give a fair rate of solutions per row.
    const [ count, processed ] = progress.completedFirst > 0 ?
        [ progress.completedCount, progress.completedFirst ] :
        [ progress.count, Math.max(1, progress.firstProcessed) ];
    return Math.max(1, Math.round(count * progress.firstRows / processed));
  }

  /**
   * Extend a batch of solutions with one step, and pass the results on to the next.
   *
   * The scan of each run is written inline rather than through callbacks, so that a batch can be
   * handed on in the middle of a run without materializing the rest of it.
   */
  private async* extend(step: number, inputs: SlotValue[][]): AsyncGenerator<SlotValue[][]> {
    const prepared = this.choose(step, inputs);
    const last = step === this.steps.length - 1;
    const batchSize = step === 0 && this.sortSlot !== undefined ? SORT_SIZE : BATCH_SIZE;
    const counting = this.budget !== undefined;
    const progress = this.progress;
    let output: SlotValue[][] = [];
    for (const input of inputs) {
      if (this.closed) {
        return;
      }
      const table = step > 0 ? await this.hashTable(step) : undefined;
      if (table) {
        const key = probeKey(table.keyChecks, input);
        const rows = key === undefined ? undefined : table.rows.get(key);
        if (rows && counting && last) {
          progress.count += rows.length;
        } else if (rows) {
          for (const values of rows) {
            const solution = [ ...input ];
            // An indexed loop: this runs for every row a hash table returns.
            const outputs = prepared.outputs.length;
            for (let index = 0; index < outputs; index++) {
              solution[prepared.outputs[index].slot] = values[index];
            }
            output.push(solution);
          }
        }
      } else {
        const ranges = await this.ranges(prepared, input);
        for (const range of ranges) {
          if (step === 0) {
            progress.firstRows += range.end - range.start;
          }
          const checks = range.exact ? prepared.residual : prepared.checks;
          if (counting && last && checks.length === 0) {
            progress.count += range.end - range.start;
            progress.firstProcessed += step === 0 ? range.end - range.start : 0;
            continue;
          }
          const columns = await this.columns(prepared, range);
          for (let row = range.start; row < range.end; row++) {
            if (step === 0) {
              progress.firstProcessed++;
            }
            if (checks.length > 0 && !passes(checks, columns, row, input)) {
              continue;
            }
            if (counting && last) {
              progress.count++;
              continue;
            }
            output.push(this.extendSolution(prepared, input, columns, range, row));
            if (output.length >= batchSize) {
              yield* this.handOnSorted(step, output);
              output = [];
              if (this.closed) {
                return;
              }
            }
          }
        }
      }
      if (output.length >= batchSize) {
        yield* this.handOnSorted(step, output);
        output = [];
      }
      await this.yieldControl();
    }
    if (output.length > 0) {
      yield* this.handOnSorted(step, output);
    }
  }

  /** Pass solutions of a step on, first sorting those of the first step if they are sorted. */
  private async* handOnSorted(step: number, output: SlotValue[][]): AsyncGenerator<SlotValue[][]> {
    const slot = this.sortSlot;
    if (step > 0 || slot === undefined) {
      yield* this.handOn(step, output);
      return;
    }
    output.sort((left, right) => compareSlotValues(left[slot], right[slot]));
    // Every row behind these solutions was looked at before the first is handed on, so the rows
    // processed are attributed to the batches in proportion, for the estimate of a count.
    const before = this.sortedProcessed;
    const after = this.progress.firstProcessed;
    for (let start = 0; start < output.length && !this.closed; start += BATCH_SIZE) {
      const end = Math.min(output.length, start + BATCH_SIZE);
      this.sortedProcessed = before + Math.round((after - before) * end / output.length);
      yield* this.handOn(step, output.slice(start, end));
    }
  }

  /** Pass a batch of a step's solutions on: out of the join after the last step, else to the next. */
  private async* handOn(step: number, output: SlotValue[][]): AsyncGenerator<SlotValue[][]> {
    const { progress } = this;
    if (step === this.steps.length - 1) {
      progress.count += output.length;
      yield output;
    } else {
      progress.intermediate += output.length;
      if (this.budget !== undefined && progress.intermediate > this.budget) {
        this.closed = true;
        return;
      }
      yield* this.extend(step + 1, output);
      if (step === 0 && !this.closed) {
        progress.completedCount = progress.count;
        progress.completedFirst = this.sortSlot === undefined ? progress.firstProcessed : this.sortedProcessed;
      }
    }
    await this.yieldControl();
  }

  /** A copy of `input` with the variables a step binds set from one row. */
  private extendSolution(
    prepared: IPreparedPattern,
    input: SlotValue[],
    columns: RowColumns,
    range: IRowRange,
    row: number,
  ): SlotValue[] {
    const solution = [ ...input ];
    for (const { column, slot } of prepared.outputs) {
      solution[slot] = outputValue(prepared, columns, range, row, column);
    }
    return solution;
  }

  /** The runs a step matches for one solution, loading what the lookup needs. */
  private async ranges(prepared: IPreparedPattern, input: SlotValue[]): Promise<IRowRange[]> {
    const ranges = this.matcher.tryRanges(prepared, input, NOTHING_LOADED);
    return ranges instanceof MissingChunk ?
      withChunks(loaded => this.matcher.tryRanges(prepared, input, loaded)) :
      ranges;
  }

  /**
   * The way a step looks up one batch: the index the planner chose, or the alternative led by the
   * step's constants, whichever decodes fewer bytes not cached yet.
   *
   * Looking a step's bound values up in one index reaches a row group per value, scattered over the
   * file, while its constants may form one run in another index, in which the values are looked up.
   * Which is cheaper depends on what is decoded already: the run when the values spread over many row
   * groups no other step needs (the users of one nationality on WatDiv-100), the values when their row
   * groups are cached anyway, as when a star's other steps read them (BSBM's products). Once every
   * chunk is cached, both cost about the same and the planner's choice stands.
   */
  private choose(step: number, inputs: SlotValue[][]): IPreparedPattern {
    return cheaperToRead(this.steps[step], this.alternatives[step], inputs);
  }

  /** The columns a run is read with, loading them if needed. */
  private async columns(prepared: IPreparedPattern, range: IRowRange): Promise<RowColumns> {
    const columns = this.matcher.tryColumns(prepared, range, NOTHING_LOADED);
    return columns instanceof MissingChunk ?
      withChunks(loaded => this.matcher.tryColumns(prepared, range, loaded)) :
      columns;
  }

  /**
   * The hash table of a step that no index can look up by its bound variables, built on first use,
   * or undefined if the step can be looked up, or matches too many rows to hash.
   */
  private async hashTable(step: number): Promise<IHashTable | undefined> {
    const prepared = this.steps[step];
    let table = this.hashTables[step];
    if (table === undefined) {
      table = null;
      const ranges = prepared.keys.some(key => typeof key === 'number') ? [] : await this.ranges(prepared, []);
      if (ranges.length > 0 && ranges.reduce((sum, range) => sum + range.end - range.start, 0) <= HASH_LIMIT) {
        table = await this.buildHashTable(prepared, ranges);
      }
      this.hashTables[step] = table;
    }
    return table ?? undefined;
  }

  private async buildHashTable(prepared: IPreparedPattern, ranges: IRowRange[]): Promise<IHashTable> {
    const keyChecks = prepared.checks.filter(check => check.kind === 'slot');
    const rows = new Map<string, SlotValue[][]>();
    for (const range of ranges) {
      const rowChecks = (range.exact ? prepared.residual : prepared.checks).filter(check => check.kind !== 'slot');
      const columns = await this.columns(prepared, range);
      for (let row = range.start; row < range.end; row++) {
        const key = rowKey(keyChecks, columns, row);
        if (key !== undefined && (rowChecks.length === 0 || passes(rowChecks, columns, row, []))) {
          const values = prepared.outputs.map(({ column }) => outputValue(prepared, columns, range, row, column));
          const entry = rows.get(key);
          if (entry) {
            entry.push(values);
          } else {
            rows.set(key, [ values ]);
          }
        }
      }
      await this.yieldControl();
    }
    return { keyChecks, rows };
  }

  /** Give the event loop a turn if this executor has held it for too long. */
  private async yieldControl(): Promise<void> {
    if (performance.now() - this.lastYield > YIELD_INTERVAL) {
      await new Promise(resolve => setImmediate(resolve));
      this.lastYield = performance.now();
    }
  }
}

/**
 * The value a row binds a variable to. Only the graph may be null, as the default graph; COTTAS
 * files hold a term in every other column, so a null there is reported like an unparseable term.
 */
function outputValue(
  prepared: IPreparedPattern,
  columns: RowColumns,
  range: IRowRange,
  row: number,
  column: keyof RowColumns,
): SlotValue {
  const value = columns[column]!.valueAt(row);
  if (value === null && column !== 'g') {
    throw new TypeError(`COTTAS row ${prepared.index.firstRow(range.group) + row} has a non-string or null '${
      column}' value.`);
  }
  return value;
}

/** The key a row is hashed under: the values of the columns the step joins on. A null joins with nothing. */
function rowKey(keyChecks: RowCheck[], columns: RowColumns, row: number): string | undefined {
  const values: string[] = [];
  for (const check of keyChecks) {
    const value = columns[check.column]!.valueAt(row);
    if (value === null) {
      return undefined;
    }
    values.push(value);
  }
  return joinKey(values);
}

/** The key a solution probes a hash table with: the values of the slots the step joins on. */
function probeKey(keyChecks: RowCheck[], input: SlotValue[]): string | undefined {
  const values: string[] = [];
  for (const check of keyChecks) {
    const value = input[(<{ slot: number }> check).slot];
    if (typeof value !== 'string') {
      return undefined;
    }
    values.push(value);
  }
  return joinKey(values);
}

/** Combine values into one unambiguous key; a single value is its own key. */
function joinKey(values: string[]): string {
  return values.length === 1 ? values[0] : values.map(value => `${value.length}:${value}`).join('');
}

/**
 * Order slot values for locality. Any consistent order serves, so a value left unbound compares as
 * its name.
 */
function compareSlotValues(left: SlotValue, right: SlotValue): number {
  const leftText = String(left);
  const rightText = String(right);
  return leftText < rightText ? -1 : Number(leftText > rightText);
}

/**
 * Of a step and its alternative led by its constants, the one that decodes fewer bytes not cached yet
 * for a batch; see {@link JoinExecutor}. The planner counts patterns whose chunks are not cached this
 * way, as counting reads the chunks a lookup would.
 */
export function cheaperToRead(
  prepared: IPreparedPattern,
  alternative: IPreparedPattern | undefined,
  inputs: SlotValue[][],
): IPreparedPattern {
  if (!alternative) {
    return prepared;
  }
  // The run of constants is cheap to estimate; the scattered values are only estimated as far as needed.
  const run = uncachedBytes(alternative, inputs, Number.POSITIVE_INFINITY);
  return uncachedBytes(prepared, inputs, run) > run ? alternative : prepared;
}

/** The most distinct values of a batch whose row groups are estimated; see {@link uncachedBytes}. */
const ESTIMATE_VALUES = 64;

/**
 * The bytes, as stored, of the chunks a step would read for a batch and that are not cached: in every
 * row group its first key may be found in, as far as the statistics tell, narrowed by its further
 * constant keys. Only the first {@link ESTIMATE_VALUES} distinct keys are looked at, which bounds the
 * cost of estimating per batch, and counting stops once more than `limit` bytes are found.
 */
function uncachedBytes(prepared: IPreparedPattern, inputs: SlotValue[][], limit: number): number {
  const { index, keys } = prepared;
  // Only steps with a bound component have an alternative index, so there is a first key.
  const first = keys[0];
  let leading: IIndexKey[];
  if (typeof first === 'number') {
    // A slot holding the default graph is never looked up.
    leading = [ ...new Set(inputs.map(input => input[first])) ]
      .filter((value): value is string => typeof value === 'string')
      .map(value => ({ value, prefix: false }));
  } else {
    leading = first;
  }
  leading = leading.slice(0, ESTIMATE_VALUES);
  let groups = new Set<number>();
  for (const key of leading) {
    for (const group of index.candidateGroups(key)) {
      groups.add(group);
    }
  }
  for (let depth = 1; depth < keys.length; depth++) {
    const key = keys[depth];
    if (typeof key === 'number') {
      break;
    }
    groups = new Set([ ...groups ].filter(group => index.mayHold(group, depth, key)));
  }
  const columns = new Set([ ...index.order.slice(0, keys.length), ...prepared.residualColumns ]);
  let bytes = 0;
  for (const group of groups) {
    for (const column of columns) {
      if (!index.isCached(group, column)) {
        bytes += index.file.meta.rowGroups[group].columns[column]!.length;
        if (bytes > limit) {
          return bytes;
        }
      }
    }
  }
  return bytes;
}
