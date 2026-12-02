import type { IJoinPlan } from './JoinPlanner';
import type { IPreparedPattern, PatternMatcher, RowCheck, RowColumns, SlotValue } from './PatternMatcher';
import { passes } from './PatternMatcher';
import type { IRowRange, LoadedChunks } from './SortedIndex';
import { MissingChunk, withChunks } from './SortedIndex';

/** Intermediate solutions are passed from one step to the next in batches of this many. */
const BATCH_SIZE = 1024;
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

/** Progress of a count; see {@link JoinExecutor.count}. */
interface ICountState {
  budget: number;
  count: number;
  intermediate: number;
  /** Rows of the first step, and how many of them were looked at. */
  firstRows: number;
  firstProcessed: number;
  /** The count and the first step's rows looked at, when its last batch was fully counted. */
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
 */
export class JoinExecutor {
  private readonly matcher: PatternMatcher;
  private readonly steps: IPreparedPattern[];
  private readonly slotCount: number;
  private readonly hashTables: (IHashTable | null | undefined)[];
  private counting: ICountState | undefined;
  private lastYield = performance.now();
  private closed = false;

  public constructor(matcher: PatternMatcher, plan: IJoinPlan, slotCount: number) {
    this.matcher = matcher;
    this.steps = plan.steps;
    this.slotCount = slotCount;
    this.hashTables = Array.from({ length: plan.steps.length });
  }

  /** Stop producing solutions. */
  public close(): void {
    this.closed = true;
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
    const state: ICountState = {
      budget,
      count: 0,
      intermediate: 0,
      firstRows: 0,
      firstProcessed: 0,
      completedCount: 0,
      completedFirst: 0,
    };
    this.counting = state;
    for await (const _ of this.solutions()) {
      // Nothing is yielded while counting.
    }
    if (state.intermediate <= budget) {
      return { count: state.count, exact: true };
    }
    // Only batches of the first step that were counted to the end give a fair rate of solutions per row.
    const [ count, processed ] = state.completedFirst > 0 ?
        [ state.completedCount, state.completedFirst ] :
        [ state.count, Math.max(1, state.firstProcessed) ];
    return { count: Math.max(1, Math.round(count * state.firstRows / processed)), exact: false };
  }

  /**
   * Extend a batch of solutions with one step, and pass the results on to the next.
   *
   * The scan of each run is written inline rather than through callbacks, so that a batch can be
   * handed on in the middle of a run without materializing the rest of it.
   */
  private async* extend(step: number, inputs: SlotValue[][]): AsyncGenerator<SlotValue[][]> {
    const prepared = this.steps[step];
    const last = step === this.steps.length - 1;
    const counting = this.counting;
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
          counting.count += rows.length;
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
        const ranges = await this.ranges(step, input);
        for (const range of ranges) {
          if (counting && step === 0) {
            counting.firstRows += range.end - range.start;
          }
          const checks = range.exact ? prepared.residual : prepared.checks;
          if (counting && last && checks.length === 0) {
            counting.count += range.end - range.start;
            counting.firstProcessed += step === 0 ? range.end - range.start : 0;
            continue;
          }
          const columns = await this.columns(prepared, range);
          for (let row = range.start; row < range.end; row++) {
            if (counting && step === 0) {
              counting.firstProcessed++;
            }
            if (checks.length > 0 && !passes(checks, columns, row, input)) {
              continue;
            }
            if (counting && last) {
              counting.count++;
              continue;
            }
            output.push(this.extendSolution(prepared, input, columns, range, row));
            if (output.length >= BATCH_SIZE) {
              yield* this.handOn(step, output);
              output = [];
              if (this.closed) {
                return;
              }
            }
          }
        }
      }
      if (output.length >= BATCH_SIZE) {
        yield* this.handOn(step, output);
        output = [];
      }
      await this.yieldControl();
    }
    if (output.length > 0) {
      yield* this.handOn(step, output);
    }
  }

  /** Pass a batch of a step's solutions on: out of the join after the last step, else to the next. */
  private async* handOn(step: number, output: SlotValue[][]): AsyncGenerator<SlotValue[][]> {
    if (step === this.steps.length - 1) {
      yield output;
    } else {
      if (this.counting) {
        this.counting.intermediate += output.length;
        if (this.counting.intermediate > this.counting.budget) {
          this.closed = true;
          return;
        }
      }
      yield* this.extend(step + 1, output);
      if (step === 0 && this.counting && !this.closed) {
        this.counting.completedCount = this.counting.count;
        this.counting.completedFirst = this.counting.firstProcessed;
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
  private async ranges(step: number, input: SlotValue[]): Promise<IRowRange[]> {
    const prepared = this.steps[step];
    const ranges = this.matcher.tryRanges(prepared, input, NOTHING_LOADED);
    return ranges instanceof MissingChunk ?
      withChunks(loaded => this.matcher.tryRanges(prepared, input, loaded)) :
      ranges;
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
      const ranges = prepared.keys.some(key => typeof key === 'number') ? [] : await this.ranges(step, []);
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
