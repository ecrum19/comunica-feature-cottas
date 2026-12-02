/**
 * The lookups of {@link ColumnChunk.runOf} answered by binary search before the runs are indexed.
 * Indexing makes a string of every run's value, which costs about as much as a thousand searches.
 */
export const SEARCHES_BEFORE_RUN_INDEX = 1024;

/**
 * One decoded column chunk: its values as UTF-8 byte ranges, and per row, which value it holds.
 *
 * Values are turned into strings only when first asked for, and kept as such. A lookup reads a few
 * dozen of a chunk's often more than 100,000 values, so decoding them all into strings up front cost
 * more than decompressing and decoding the chunk itself, and most of its garbage. Values are compared
 * on their bytes, whose order is the code point order COTTAS files are sorted in.
 */
export class ColumnChunk {
  /** For each row, the index of its value, or -1 for null. */
  public readonly ids: Int32Array;
  /** The number of distinct values. */
  public readonly count: number;
  /** The estimated bytes of the strings made since this was last asked; see {@link takeGrowth}. */
  private growth = 0;
  private readonly bytes: Buffer;
  private readonly starts: Int32Array;
  private readonly ends: Int32Array;
  private readonly strings: (string | undefined)[];
  /** The run of rows each value occupies, once built; see {@link runOf}. */
  private runs: Map<string, number> | undefined;
  private runStarts: Int32Array | undefined;
  private searches = 0;

  /**
   * @param bytes The buffer holding the values.
   * @param starts Where each value starts in `bytes`.
   * @param ends Where each value ends in `bytes`.
   * @param ids For each row, the index of its value, or -1 for null.
   */
  public constructor(bytes: Buffer, starts: Int32Array, ends: Int32Array, ids: Int32Array) {
    this.bytes = bytes;
    this.starts = starts;
    this.ends = ends;
    this.ids = ids;
    this.count = starts.length;
    // An empty array of the right length: Array.from would fill every slot, taking six times as long
    // for a chunk of 100,000 values, and growing one would copy it repeatedly.
    // eslint-disable-next-line unicorn/no-new-array -- see above
    this.strings = new Array(starts.length);
  }

  /** The estimated memory of the chunk without any strings: its bytes and its arrays. */
  public get baseSize(): number {
    return this.bytes.length + 8 * this.count + 4 * this.ids.length;
  }

  /** A value as a string. */
  public value(id: number): string {
    let value = this.strings[id];
    if (value === undefined) {
      value = this.bytes.toString('utf8', this.starts[id], this.ends[id]);
      this.strings[id] = value;
      // V8 stores a string in up to two bytes per character, plus a header.
      this.growth += 2 * value.length + 16;
    }
    return value;
  }

  /** The value of a row as a string, or null. */
  public valueAt(row: number): string | null {
    const id = this.ids[row];
    return id < 0 ? null : this.value(id);
  }

  /** Compare two values in byte order, which is the code point order of their strings. */
  public compare(left: number, right: number): number {
    const bytes = this.bytes;
    const leftEnd = this.ends[left];
    const rightEnd = this.ends[right];
    let index = this.starts[left];
    let other = this.starts[right];
    for (; index < leftEnd && other < rightEnd; index++, other++) {
      if (bytes[index] !== bytes[other]) {
        return bytes[index] - bytes[other];
      }
    }
    return (leftEnd - index) - (rightEnd - other);
  }

  /** Whether two values are equal; distinct ids of a chunk may hold equal values. */
  public equal(left: number, right: number): boolean {
    return left === right || this.compare(left, right) === 0;
  }

  /**
   * The rows holding `value`, as a start and an end row, or undefined if no row does.
   *
   * Only valid for a sorted column without nulls, such as the leading column of a sorted row group.
   * The first lookups are binary searches on the values' bytes. A chunk that keeps being looked up,
   * as in the thousands of lookups of a join, then gets its runs indexed by one pass over the rows
   * that makes a string of each run's value, after which a lookup is one hash lookup. A query that
   * looks a chunk up a few times never pays for the index.
   */
  public runOf(value: string): [ number, number ] | undefined {
    if (!this.runs) {
      if (this.searches < SEARCHES_BEFORE_RUN_INDEX) {
        this.searches++;
        return this.searchRun(Buffer.from(value, 'utf8'));
      }
      this.indexRuns();
    }
    const run = this.runs!.get(value);
    return run === undefined ? undefined : [ this.runStarts![run], this.runStarts![run + 1] ];
  }

  /**
   * The estimated bytes of the strings made since the last call, which a cache holding the chunk can
   * add to its size.
   */
  public takeGrowth(): number {
    const growth = this.growth;
    this.growth = 0;
    return growth;
  }

  /** Find the run of rows holding `key` by two binary searches. */
  private searchRun(key: Buffer): [ number, number ] | undefined {
    const { ids } = this;
    let low = 0;
    let high = ids.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.compareKey(ids[middle], key) < 0) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    if (low === ids.length || this.compareKey(ids[low], key) !== 0) {
      return undefined;
    }
    const start = low;
    high = ids.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.compareKey(ids[middle], key) <= 0) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return [ start, low ];
  }

  /** Compare a value with the UTF-8 bytes of a key, in byte order. */
  private compareKey(id: number, key: Buffer): number {
    const bytes = this.bytes;
    const end = this.ends[id];
    let index = this.starts[id];
    let other = 0;
    for (; index < end && other < key.length; index++, other++) {
      if (bytes[index] !== key[other]) {
        return bytes[index] - key[other];
      }
    }
    return (end - index) - (key.length - other);
  }

  private indexRuns(): void {
    const { ids } = this;
    const runs = new Map<string, number>();
    const starts: number[] = [];
    for (let row = 0; row < ids.length; row++) {
      if (row === 0 || !this.equal(ids[row - 1], ids[row])) {
        runs.set(this.value(ids[row]), starts.length);
        starts.push(row);
      }
    }
    starts.push(ids.length);
    this.runs = runs;
    this.runStarts = Int32Array.from(starts);
    // A map entry costs about as much as a pointer pair and a hash slot.
    this.growth += 32 * runs.size;
  }
}
