import type { IColumnChunkData } from '../parquet/PageDecoder';
import type { ParquetFile } from '../parquet/ParquetFile';
import type { CottasColumn } from '../parquet/ParquetMetadata';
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
export type LoadedChunks = Map<string, IColumnChunkData>;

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

/** Sortedness of a row group found to be false; see {@link SortedIndex.isSorted}. */
const UNSORTED = -1;

/**
 * One COTTAS file read as an index: its rows sorted by a known order of components.
 *
 * A pattern whose bound components form a prefix of the order matches one contiguous run of rows,
 * found by binary search, so counting it and slicing pages out of it need no scan. Sortedness is
 * never trusted blindly: each row group is checked once, component by component, the first time a
 * search relies on that component, in time linear in its rows. A row group that turns out not to
 * be sorted is scanned instead, so a mislabelled file costs speed but never correctness.
 *
 * Row groups are searched independently: statistics only rule out groups that cannot hold a key, so
 * the order between row groups does not matter.
 */
export class SortedIndex {
  public readonly file: ParquetFile;
  /** The index order, most significant component first. */
  public readonly order: CottasColumn[];
  private readonly cache: ChunkCache<IColumnChunkData>;
  /** Per row group, how many leading components are known to be sorted, or {@link UNSORTED}. */
  private readonly sortedDepth: Int8Array;

  public constructor(file: ParquetFile, order: CottasColumn[], cache: ChunkCache<IColumnChunkData>) {
    this.file = file;
    this.order = order;
    this.cache = cache;
    this.sortedDepth = new Int8Array(file.meta.rowGroups.length);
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
    return this.file.meta.rowGroups
      .map((group, index) => ({ group: index, start: 0, end: group.numRows, exact: true }));
  }

  /** The key of a chunk in the shared cache, unique to this version of this file. */
  public chunkKey(group: number, column: CottasColumn): string {
    return `${this.file.identity}\u0000${group}\u0000${column}`;
  }

  /** A chunk if it is loaded, without waiting. */
  public peekChunk(group: number, column: CottasColumn, loaded: LoadedChunks): IColumnChunkData | undefined {
    const key = this.chunkKey(group, column);
    return loaded.get(key) ?? this.cache.get(key);
  }

  /** Load a chunk through the shared cache. */
  public async load(group: number, column: CottasColumn): Promise<IColumnChunkData> {
    return this.cache.getOrLoad(this.chunkKey(group, column), async() => {
      const value = await this.file.readColumnChunk(group, column);
      return { value, size: estimateSize(value) };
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
    let current = this.allRows();
    for (const [ depth, alternatives ] of keys.entries()) {
      const next: IRowRange[] = [];
      for (const range of current) {
        // Statistics describe the leading column, so they can rule out whole row groups.
        const candidates = depth === 0 ?
          alternatives.filter(key => mayContain(
            this.file.meta.rowGroups[range.group].columns[this.order[0]]!,
            key.value,
            !key.prefix,
          )) :
          alternatives;
        if (candidates.length === 0) {
          continue;
        }
        const sorted = range.exact && this.tryIsSorted(range.group, depth + 1, loaded);
        if (sorted instanceof MissingChunk) {
          return sorted;
        }
        if (!sorted) {
          next.push({ ...range, exact: false });
          continue;
        }
        const chunk = this.peekChunk(range.group, this.order[depth], loaded);
        if (!chunk) {
          return new MissingChunk(this, range.group, this.order[depth]);
        }
        for (const key of candidates) {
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

  /** Whether the first `depth` components of a row group are sorted; see {@link tryIsSorted}. */
  public async isSorted(group: number, depth: number): Promise<boolean> {
    return withChunks(loaded => this.tryIsSorted(group, depth, loaded));
  }

  /**
   * Whether the first `depth` components of a row group are sorted, checking them if needed.
   *
   * Component k is sorted when every two consecutive rows that agree on the components before it
   * hold non-decreasing values in it. Null values are never sorted: COTTAS files have none in
   * `s`, `p` or `o`, so a null there means the file is not what it claims to be.
   */
  public tryIsSorted(group: number, depth: number, loaded: LoadedChunks): boolean | MissingChunk {
    while (this.sortedDepth[group] !== UNSORTED && this.sortedDepth[group] < depth) {
      const level = this.sortedDepth[group];
      const chunks: IColumnChunkData[] = [];
      for (const column of this.order.slice(0, level + 1)) {
        const chunk = this.peekChunk(group, column, loaded);
        if (!chunk) {
          return new MissingChunk(this, group, column);
        }
        chunks.push(chunk);
      }
      this.sortedDepth[group] = isSortedLevel(chunks) ? level + 1 : UNSORTED;
    }
    return this.sortedDepth[group] !== UNSORTED;
  }
}

/**
 * Whether the last of `chunks` is non-decreasing within every run of rows the others agree on.
 * The others must already be known to be sorted.
 */
function isSortedLevel(chunks: IColumnChunkData[]): boolean {
  const level = chunks.length - 1;
  const { values, ids } = chunks[level];
  if (ids.length > 0 && ids[0] < 0) {
    return false;
  }
  for (let row = 1; row < ids.length; row++) {
    const previous = ids[row - 1];
    const id = ids[row];
    if (id < 0) {
      return false;
    }
    if (previous !== id) {
      let samePrefix = true;
      for (let index = 0; index < level && samePrefix; index++) {
        samePrefix = sameValue(chunks[index], row - 1, row);
      }
      if (samePrefix && compareCodePoints(values[previous], values[id]) > 0) {
        return false;
      }
    }
  }
  return true;
}

/** Whether two rows of a chunk hold the same value; distinct ids may still name equal strings. */
function sameValue(chunk: IColumnChunkData, row: number, other: number): boolean {
  const left = chunk.ids[row];
  const right = chunk.ids[other];
  return left === right || chunk.values[left] === chunk.values[right];
}

/**
 * Within sorted rows `[start, end)`, the first row whose value is not below `key`, or with `after`,
 * the first row whose value is above it.
 */
function searchValue(chunk: IColumnChunkData, start: number, end: number, key: string, after: boolean): number {
  const { values, ids } = chunk;
  let low = start;
  let high = end;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const comparison = compareCodePoints(values[ids[middle]], key);
    if (comparison < 0 || (after && comparison === 0)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/** Like {@link searchValue}, treating every value that starts with `prefix` as equal to it. */
function searchPrefix(chunk: IColumnChunkData, start: number, end: number, prefix: string, after: boolean): number {
  const { values, ids } = chunk;
  let low = start;
  let high = end;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const comparison = comparePrefix(values[ids[middle]], prefix);
    if (comparison < 0 || (after && comparison === 0)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/**
 * Estimate the memory a decoded chunk occupies: V8 stores a string in up to two bytes per character
 * plus a header, each value costs a pointer, and each row four bytes of ids.
 */
function estimateSize(chunk: IColumnChunkData): number {
  let size = 4 * chunk.ids.length + 8 * chunk.values.length;
  for (const value of chunk.values) {
    size += 2 * value.length + 16;
  }
  return size;
}
