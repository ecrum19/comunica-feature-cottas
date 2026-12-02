import { ChunkCache } from '../../lib/native/ChunkCache';

describe('ChunkCache', () => {
  it('evicts the least recently used entries beyond its budget', () => {
    const cache = new ChunkCache<string>(10);
    cache.set('a', 'A', 4);
    cache.set('b', 'B', 4);
    expect(cache.get('a')).toBe('A');
    cache.set('c', 'C', 4);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('A');
    expect(cache.get('c')).toBe('C');
    expect(cache.estimatedSize).toBe(8);
    expect(cache.count).toBe(2);
  });

  it('replaces an entry under the same key', () => {
    const cache = new ChunkCache<string>(10);
    cache.set('a', 'A', 4);
    cache.set('a', 'AA', 6);
    expect(cache.get('a')).toBe('AA');
    expect(cache.estimatedSize).toBe(6);
  });

  it('never holds more than its budget once an insertion returns', () => {
    const cache = new ChunkCache<number>(1024 * 1024);
    for (let index = 0; index < 1000; index++) {
      cache.set(`key${index}`, index, 1000 + (index * 7919) % 50_000);
      expect(cache.estimatedSize).toBeLessThanOrEqual(1024 * 1024);
    }
    expect(cache.count).toBeGreaterThan(0);
  });

  it('does not keep a value larger than its whole budget', () => {
    const cache = new ChunkCache<string>(10);
    cache.set('a', 'A', 4);
    cache.set('huge', 'H', 11);
    expect(cache.get('huge')).toBeUndefined();
    expect(cache.get('a')).toBe('A');
  });

  it('evicts others when an entry grows, but never the growing entry', () => {
    const cache = new ChunkCache<string>(10);
    cache.set('a', 'A', 4);
    cache.set('b', 'B', 4);
    cache.grow('b', 4);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe('B');
    cache.grow('b', 10);
    expect(cache.get('b')).toBe('B');
    expect(cache.estimatedSize).toBe(18);
    cache.grow('gone', 1);
    expect(cache.estimatedSize).toBe(18);
  });

  it('shrinks to a new budget and can be cleared', () => {
    const cache = new ChunkCache<string>(10);
    cache.set('a', 'A', 4);
    cache.set('b', 'B', 4);
    cache.resize(5);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe('B');
    cache.clear();
    expect(cache.get('b')).toBeUndefined();
    expect(cache.estimatedSize).toBe(0);
  });

  it('loads a missing value once for all concurrent callers', async() => {
    const cache = new ChunkCache<string>(10);
    const load = jest.fn(async() => ({ value: 'V', size: 1 }));
    await expect(Promise.all([ cache.getOrLoad('k', load), cache.getOrLoad('k', load) ]))
      .resolves.toEqual([ 'V', 'V' ]);
    await expect(cache.getOrLoad('k', load)).resolves.toBe('V');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('does not remember a failed load', async() => {
    const cache = new ChunkCache<string>(10);
    await expect(cache.getOrLoad('k', async() => {
      throw new Error('unreadable');
    })).rejects.toThrow('unreadable');
    await expect(cache.getOrLoad('k', async() => ({ value: 'V', size: 1 }))).resolves.toBe('V');
  });
});
