import type { ColumnChunk } from '../parquet/ColumnChunk';
import type { ParquetFile } from '../parquet/ParquetFile';
import type { CottasColumn, IParquetColumnChunk } from '../parquet/ParquetMetadata';
import { mayContain } from '../parquet/ParquetMetadata';
import type { ChunkCache } from './ChunkCache';
import { compareCodePoints, comparePrefix } from './CodePointOrder';

/**
 * A key for one component of an index order: rows holding exactly `value`, or with `prefix`, rows
 * whose value starts with it.
 */
export interface IIndexKey {
  value: string;
  prefix: boolean;
}

/**
 * A run of rows within one row group.
 *
 * When `exact` is set, every row in the run matches the keys it was looked up with. Otherwise the
 * row group could not be searched, because it is not sorted, and the run is a superset that the
 * caller must filter.
 */
export interface IRowRange {
  group: number;
  start: number;
  end: number;
  exact: boolean;
}

/**
 * Chunks loaded for one operation, by cache key.
 *
 * The cache may evict a chunk, or refuse one larger than its budget, before the operation that
 * loaded it gets to use it. Operations keep what they loaded here, so they always make progress.
 */
export type LoadedChunks = Map<string, ColumnChunk>;

/** Returned by a synchronous attempt that needs a chunk that is not loaded yet. */
export class MissingChunk {
  public readonly index: SortedIndex;
  public readonly group: number;
  public readonly column: CottasColumn;

  public constructor(index: SortedIndex, group: number, column: CottasColumn) {
    this.index = index;
    this.group = group;
    this.column = column;
  }
}

/**
 * Run `attempt` until it no longer misses a chunk, loading each chunk it misses.
 *
 * Lookups are written synchronously, so that once their data is cached they cost no promise or
 * microtask at all; this wraps them for the first, cold call.
 */
export async function withChunks<T>(
  attempt: (loaded: LoadedChunks) => T | MissingChunk,
  loaded: LoadedChunks = new Map(),
): Promise<T> {
  for (;;) {
    const result = attempt(loaded);
    if (!(result instanceof MissingChunk)) {
      return result;
    }
    const { index, group, column } = result;
    loaded.set(index.chunkKey(group, column), await index.load(group, column));
  }
}

/** The most exact values whose runs an index remembers; see {@link SortedIndex.tryLeadingRuns}. */
const LEADING_RUNS_SIZE = 65_536;

/** Whether the leading component of a row group is sorted; see {@link SortedIndex.isSorted}. */
enum Sortedness {
  Unchecked,
  Sorted,
  Unsorted,
}

/**
 * One COTTAS file read as an index: its rows sorted by a known order of components.
 *
 * A pattern whose bound components form a prefix of the order matches one contiguous run of rows,
 * found by binary search, so counting it and slicing pages out of it need no scan. Sortedness is
 * never trusted blindly, but checked the first time a search relies on it, in time linear in the rows
 * checked: the leading component of a whole row group, and each further component only within the
 * runs of rows a search narrows into. Rows that turn out not to be sorted are scanned instead, so a
 * mislabelled file costs speed but never correctness.
 *
 * Row groups are searched independently: statistics only rule out groups that cannot hold a key, so
 * the order between row groups does not matter.
 */
export class SortedIndex {
  public readonly file: ParquetFile;
  /** The index order, most significant component first. */
  public readonly order: CottasColumn[];
  private readonly cache: ChunkCache<ColumnChunk>;
  /** Per row group, whether its leading component is sorted. */
  private readonly leadingSorted: Int8Array;
  /**
   * Per row group and component after the leading one, one bit per row: set on the first row of each
   * run of rows found sorted in that component; see {@link tryIsRunSorted}.
   */
  private readonly sortedRuns: (Uint8Array | undefined)[] = [];
  /**
   * Whether the statistics of the leading column show the row groups in order: each group's exact
   * maximum no greater than the next group's minimum. They then bound a binary search over groups.
   */
  private readonly groupsOrdered: boolean;
  private readonly everyRow: IRowRange[];
  /** Per row group, the cache key of each column's chunk; see {@link chunkKey}. */
  private readonly chunkKeys: Record<CottasColumn, string>[];
  /**
   * The runs of the leading column found per exact value, which do not depend on the cache: in a star
   * join, the same subject is looked up once for every pattern of the star.
   */
  private readonly leadingRuns = new Map<string, IRowRange[]>();

  public constructor(file: ParquetFile, order: CottasColumn[], cache: ChunkCache<ColumnChunk>) {
    this.file = file;
    this.order = order;
    this.cache = cache;
    this.leadingSorted = new Int8Array(file.meta.rowGroups.length);
    const chunks = file.meta.rowGroups.map(group => group.columns[order[0]]!);
    this.groupsOrdered = chunks.every((chunk, index) => chunk.min !== undefined && chunk.max !== undefined &&
      chunk.maxIsExact && (index === 0 || compareCodePoints(chunks[index - 1].max!, chunk.min) <= 0));
    this.everyRow = file.meta.rowGroups
      .map((group, index) => ({ group: index, start: 0, end: group.numRows, exact: true }));
    this.chunkKeys = file.meta.rowGroups.map((_group, index) => {
      const key = (column: CottasColumn): string => `${file.identity}\u0000${index}\u0000${column}`;
      return { s: key('s'), p: key('p'), o: key('o'), g: key('g') };
    });
  }

  /** The number of rows in a row group. */
  public groupSize(group: number): number {
    return this.file.meta.rowGroups[group].numRows;
  }

  /** The position of a row group's first row in the file. */
  public firstRow(group: number): number {
    return this.file.meta.rowGroups[group].firstRow;
  }

  /** Every row of the file, as one run per row group. */
  public allRows(): IRowRange[] {
    return this.everyRow;
  }

  /**
   * The key of a chunk in the shared cache, unique to this version of this file.
   *
   * Keys are made once: a lookup finds several chunks, and building and hashing a new key string
   * holding the file's path each time took as long as the binary searches themselves.
   */
  public chunkKey(group: number, column: CottasColumn): string {
    return this.chunkKeys[group][column];
  }

  /** Whether a chunk is in the cache, without counting that as a use. */
  public isCached(group: number, column: CottasColumn): boolean {
    return this.cache.has(this.chunkKey(group, column));
  }

  /** A chunk if it is loaded, without waiting. */
  public peekChunk(group: number, column: CottasColumn, loaded: LoadedChunks): ColumnChunk | undefined {
    const key = this.chunkKey(group, column);
    const chunk = loaded.get(key) ?? this.cache.get(key);
    // Strings made from a chunk's values since it was last used count towards the cache budget now.
    const growth = chunk?.takeGrowth();
    if (growth) {
      this.cache.grow(key, growth);
    }
    return chunk;
  }

  /** Load a chunk through the shared cache. */
  public async load(group: number, column: CottasColumn): Promise<ColumnChunk> {
    return this.cache.getOrLoad(this.chunkKey(group, column), async() => {
      const value = await this.file.readColumnChunk(group, column);
      return { value, size: value.baseSize };
    });
  }

  /** Find the runs of rows whose leading components match `keys`; see {@link tryRanges}. */
  public async ranges(keys: IIndexKey[][]): Promise<IRowRange[]> {
    return withChunks(loaded => this.tryRanges(keys, loaded));
  }

  /**
   * Find the runs of rows whose leading components match `keys`, if the chunks this needs are loaded.
   *
   * `keys[k]` lists the alternatives for the k-th component of the order, such as the spellings of
   * one RDF term; a row matches if it holds any of them. Alternatives match disjoint runs, so no row
   * is returned twice. A prefix key must be the last one, since the values of its run differ and
   * leave the next component unsorted. Runs come back in file order.
   */
  public tryRanges(keys: IIndexKey[][], loaded: LoadedChunks): IRowRange[] | MissingChunk {
    if (keys.length === 0) {
      return this.allRows();
    }
    let current: IRowRange[] = [];
    // Row groups that could not be searched are scanned once, however many alternatives they hold.
    const scanned = new Set<number>();
    for (const key of keys[0]) {
      const runs = this.tryLeadingRuns(key, loaded);
      if (runs instanceof MissingChunk) {
        return runs;
      }
      for (const range of runs) {
        if (!range.exact) {
          if (scanned.has(range.group)) {
            continue;
          }
          scanned.add(range.group);
        }
        current.push(range);
      }
    }
    for (let depth = 1; depth < keys.length; depth++) {
      const next: IRowRange[] = [];
      for (const range of current) {
        // Statistics rule out row groups for later components too, not only for the leading one. They
        // are only consulted before loading a chunk: a run of the leading component often spans row
        // groups that hold no row of the next key, and loading those decoded whole column chunks for
        // nothing, while a lookup in a loaded chunk costs less than the check.
        const chunk = this.peekChunk(range.group, this.order[depth], loaded);
        if (!chunk && !this.mayHold(range.group, depth, keys[depth])) {
          continue;
        }
        const sorted = range.exact && this.tryIsRunSorted(range, depth, loaded);
        if (sorted instanceof MissingChunk) {
          return sorted;
        }
        if (!sorted) {
          next.push({ ...range, exact: false });
          continue;
        }
        if (!chunk) {
          return new MissingChunk(this, range.group, this.order[depth]);
        }
        for (const key of keys[depth]) {
          const start = key.prefix ?
            searchPrefix(chunk, range.start, range.end, key.value, false) :
            searchValue(chunk, range.start, range.end, key.value, false);
          const end = key.prefix ?
            searchPrefix(chunk, start, range.end, key.value, true) :
            searchValue(chunk, start, range.end, key.value, true);
          if (start < end) {
            next.push({ group: range.group, start, end, exact: true });
          }
        }
      }
      current = next;
    }
    return current.length > 1 ?
      current.sort((left, right) => left.group - right.group || left.start - right.start) :
      current;
  }

  /** Whether the statistics of a row group allow component `depth` to hold any of `keys`. */
  public mayHold(group: number, depth: number, keys: IIndexKey[]): boolean {
    const chunk = this.file.meta.rowGroups[group].columns[this.order[depth]]!;
    return keys.some(key => mayContain(chunk, key.value, !key.prefix));
  }

  /**
   * The runs of rows whose leading component matches one key, or the whole row groups that could not
   * be searched for it. Exact keys are remembered, bounded by dropping all of them at once.
   */
  public tryLeadingRuns(key: IIndexKey, loaded: LoadedChunks): IRowRange[] | MissingChunk {
    const known = key.prefix ? undefined : this.leadingRuns.get(key.value);
    if (known) {
      return known;
    }
    const runs: IRowRange[] = [];
    for (const group of this.candidateGroups(key)) {
      const sorted = this.tryIsSorted(group, loaded);
      if (sorted instanceof MissingChunk) {
        return sorted;
      }
      if (!sorted) {
        runs.push({ group, start: 0, end: this.groupSize(group), exact: false });
        continue;
      }
      const chunk = this.peekChunk(group, this.order[0], loaded);
      if (!chunk) {
        return new MissingChunk(this, group, this.order[0]);
      }
      if (key.prefix) {
        const start = searchPrefix(chunk, 0, this.groupSize(group), key.value, false);
        const end = searchPrefix(chunk, start, this.groupSize(group), key.value, true);
        if (start < end) {
          runs.push({ group, start, end, exact: true });
        }
      } else {
        // Equal values of a sorted leading column form one run, found through the chunk's index.
        const run = chunk.runOf(key.value);
        if (run) {
          runs.push({ group, start: run[0], end: run[1], exact: true });
        }
      }
    }
    if (!key.prefix) {
      if (this.leadingRuns.size >= LEADING_RUNS_SIZE) {
        this.leadingRuns.clear();
      }
      this.leadingRuns.set(key.value, runs);
    }
    return runs;
  }

  /**
   * The row groups whose statistics allow them to hold `key` in their leading column.
   *
   * When the statistics show the row groups in order, as in any sorted file, the first candidate is
   * found by binary search and the candidates end at the first group that starts after the key.
   * Otherwise every group is checked.
   */
  public candidateGroups(key: IIndexKey): number[] {
    const groups = this.file.meta.rowGroups;
    const column = this.order[0];
    const candidates: number[] = [];
    if (!this.groupsOrdered) {
      for (const [ group, rowGroup ] of groups.entries()) {
        if (mayContain(rowGroup.columns[column]!, key.value, !key.prefix)) {
          candidates.push(group);
        }
      }
      return candidates;
    }
    // Groups wholly before the key form a prefix of the file: skip it by binary search.
    let low = 0;
    let high = groups.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (endsBefore(groups[middle].columns[column]!, key)) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    for (let group = low; group < groups.length; group++) {
      const chunk = groups[group].columns[column]!;
      if (!mayContain(chunk, key.value, !key.prefix)) {
        break;
      }
      candidates.push(group);
    }
    return candidates;
  }

  /** Whether the leading component of a row group is sorted; see {@link tryIsSorted}. */
  public async isSorted(group: number): Promise<boolean> {
    return withChunks(loaded => this.tryIsSorted(group, loaded));
  }

  /** Whether the leading component of a row group is sorted, checking it once if needed. */
  public tryIsSorted(group: number, loaded: LoadedChunks): boolean | MissingChunk {
    if (this.leadingSorted[group] === Sortedness.Unchecked) {
      const chunk = this.peekChunk(group, this.order[0], loaded);
      if (!chunk) {
        return new MissingChunk(this, group, this.order[0]);
      }
      this.leadingSorted[group] = isSortedRun(chunk, 0, this.groupSize(group)) ?
        Sortedness.Sorted :
        Sortedness.Unsorted;
    }
    return this.leadingSorted[group] === Sortedness.Sorted;
  }

  /** Whether a component is sorted within a run of rows; see {@link tryIsRunSorted}. */
  public async isRunSorted(range: IRowRange, depth: number): Promise<boolean> {
    return withChunks(loaded => this.tryIsRunSorted(range, depth, loaded));
  }

  /**
   * Whether component `depth` of the order is sorted within `range`, the whole run of rows of a row
   * group that hold the same values in the components before it, checking it if needed.
   *
   * Checking whole row groups, as for the leading component, made the last components of a cold
   * index cost more than decoding them, while a lookup narrows into a few runs. Runs found sorted are
   * remembered by their first row, which identifies a run of a given component; others are checked
   * again on every search, which then scans them, so a check never costs more than the scan.
   */
  public tryIsRunSorted(range: IRowRange, depth: number, loaded: LoadedChunks): boolean | MissingChunk {
    const { group, start, end } = range;
    const key = group * this.order.length + depth;
    let runs = this.sortedRuns[key];
    if (runs && (runs[start >>> 3] & (1 << (start & 7))) !== 0) {
      return true;
    }
    const chunk = this.peekChunk(group, this.order[depth], loaded);
    if (!chunk) {
      return new MissingChunk(this, group, this.order[depth]);
    }
    if (!isSortedRun(chunk, start, end)) {
      return false;
    }
    if (!runs) {
      runs = new Uint8Array((this.groupSize(group) + 7) >>> 3);
      this.sortedRuns[key] = runs;
    }
    runs[start >>> 3] |= 1 << (start & 7);
    return true;
  }
}

/**
 * Whether rows `[start, end)` of a chunk hold non-decreasing values. Null values are never sorted:
 * COTTAS files have none in `s`, `p` or `o`, so a null there means the file is not what it claims
 * to be.
 */
function isSortedRun(chunk: ColumnChunk, start: number, end: number): boolean {
  const { ids } = chunk;
  let previous = ids[start];
  if (previous < 0) {
    return false;
  }
  for (let row = start + 1; row < end; row++) {
    const id = ids[row];
    if (id !== previous) {
      if (id < 0 || chunk.compare(previous, id) > 0) {
        return false;
      }
      previous = id;
    }
  }
  return true;
}

/**
 * Within sorted rows `[start, end)`, the first row whose value is not below `key`, or with `after`,
 * the first row whose value is above it.
 */
function searchValue(chunk: ColumnChunk, start: number, end: number, key: string, after: boolean): number {
  const { ids } = chunk;
  let low = start;
  let high = end;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const comparison = compareCodePoints(chunk.value(ids[middle]), key);
    if (comparison < 0 || (after && comparison === 0)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/** Like {@link searchValue}, treating every value that starts with `prefix` as equal to it. */
function searchPrefix(chunk: ColumnChunk, start: number, end: number, prefix: string, after: boolean): number {
  const { ids } = chunk;
  let low = start;
  let high = end;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const comparison = comparePrefix(chunk.value(ids[middle]), prefix);
    if (comparison < 0 || (after && comparison === 0)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/**
 * Whether every value of a chunk sorts before `key`, and every value starting with it for a prefix,
 * judging by the chunk's exact maximum.
 */
function endsBefore(chunk: IParquetColumnChunk, key: IIndexKey): boolean {
  return compareCodePoints(chunk.max!, key.value) < 0;
}
