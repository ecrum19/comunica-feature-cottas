import { ColumnChunk, SEARCHES_BEFORE_RUN_INDEX } from '../../lib/parquet/ColumnChunk';

/** A chunk holding `values` in this order, each value stored once per row, as a page without a dictionary. */
function chunkOf(values: string[]): ColumnChunk {
  const parts = values.map(value => Buffer.from(value, 'utf8'));
  const bytes = Buffer.concat(parts);
  const starts = new Int32Array(values.length);
  const ends = new Int32Array(values.length);
  let position = 0;
  for (const [ index, part ] of parts.entries()) {
    starts[index] = position;
    position += part.length;
    ends[index] = position;
  }
  return new ColumnChunk(bytes, starts, ends, Int32Array.from(values.keys()));
}

describe('ColumnChunk', () => {
  // Sorted in code point order, with runs of different lengths and values that are prefixes of others.
  const values = [ '', 'a', 'a', 'ab', 'ab', 'ab', 'b', '\u{FFFF}', '\u{1F600}', '\u{1F600}' ];
  const keys = [ ...new Set(values), 'aa', 'c', '\u{1F601}', '\u0000' ];

  /** The run of each key, found by a linear scan. */
  function expected(key: string): [number, number] | undefined {
    const start = values.indexOf(key);
    return start < 0 ? undefined : [ start, values.lastIndexOf(key) + 1 ];
  }

  it('finds the run of a value by binary search, then through its index, with the same results', () => {
    const chunk = chunkOf(values);
    let lookups = 0;
    while (lookups < SEARCHES_BEFORE_RUN_INDEX + 2 * keys.length) {
      for (const key of keys) {
        expect(chunk.runOf(key)).toEqual(expected(key));
        lookups++;
      }
    }
    // Only the index makes strings of values beyond the ones searched.
    expect(chunk.takeGrowth()).toBeGreaterThan(0);
  });

  it('makes no strings while it answers lookups by binary search', () => {
    const chunk = chunkOf(values);
    for (const key of keys) {
      chunk.runOf(key);
    }
    expect(chunk.takeGrowth()).toBe(0);
  });

  it('finds nothing in an empty chunk', () => {
    expect(chunkOf([]).runOf('a')).toBeUndefined();
  });
});
