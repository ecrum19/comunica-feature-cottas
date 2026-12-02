/** A value as the cache holds it, with the bytes it is estimated to occupy. */
interface ICacheEntry<T> {
  value: T;
  size: number;
  /** Whether the value was used since eviction last passed it; see {@link ChunkCache.evict}. */
  used?: boolean;
}

/**
 * A cache of decoded file data, bounded by an estimate of its size in bytes, that evicts what was not
 * used recently.
 *
 * Decoding a column chunk costs milliseconds, while looking a value up in a decoded one costs
 * microseconds, and bind joins look into the same few chunks thousands of times. Entries are kept
 * across queries and documents, because COTTAS files are read-only: keys must identify the file's
 * version, such as its path, size and modification time, so a changed file is never served stale.
 *
 * Concurrent loads of the same key share one promise. An entry may grow after it is added, as data
 * derived from it is cached alongside it; growing evicts other entries to stay within the budget.
 *
 * Eviction gives entries a second chance rather than keeping a strict least-recently-used order: a
 * hit only marks its entry as used, and eviction moves a marked entry to the back once instead of
 * evicting it. Joins hit the cache for every lookup, and reordering a map on every hit cost more than
 * the lookups themselves.
 */
export class ChunkCache<T> {
  private readonly entries = new Map<string, ICacheEntry<T>>();
  private readonly loading = new Map<string, Promise<T>>();
  private budget: number;
  private size = 0;

  /** @param budget The most bytes the cache may hold once an insertion returns. */
  public constructor(budget: number) {
    this.budget = budget;
  }

  /** The estimated number of bytes the cache holds. */
  public get estimatedSize(): number {
    return this.size;
  }

  /** The number of entries the cache holds. */
  public get count(): number {
    return this.entries.size;
  }

  /** Change the budget, evicting entries if the cache now holds too much. */
  public resize(budget: number): void {
    this.budget = budget;
    this.evict();
  }

  /** Whether a value is cached, without marking it as used. */
  public has(key: string): boolean {
    return this.entries.has(key);
  }

  /** Return a cached value, marking it as used. */
  public get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (entry) {
      entry.used = true;
      return entry.value;
    }
  }

  /** Return a cached value, or load it once however many callers ask for it at the same time. */
  public async getOrLoad(key: string, load: () => Promise<ICacheEntry<T>>): Promise<T> {
    const cached = this.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let pending = this.loading.get(key);
    if (!pending) {
      pending = load().then((entry) => {
        this.set(key, entry.value, entry.size);
        return entry.value;
      }).finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    return pending;
  }

  /** Add or replace a value. A value larger than the whole budget is not kept. */
  public set(key: string, value: T, size: number): void {
    this.delete(key);
    if (size > this.budget) {
      return;
    }
    this.entries.set(key, { value, size });
    this.size += size;
    this.evict(key);
  }

  /**
   * Account for `bytes` more of data cached with an entry, if it is still cached.
   *
   * The entry itself is never evicted by its own growth, since its owner is using it right now.
   */
  public grow(key: string, bytes: number): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.size += bytes;
      this.size += bytes;
      this.evict(key);
    }
  }

  /** Remove everything, such as when the files behind the cache are known to be gone. */
  public clear(): void {
    this.entries.clear();
    this.size = 0;
  }

  private delete(key: string): void {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.size -= entry.size;
    }
  }

  /**
   * Evict entries until the cache fits its budget, sparing `keep`.
   *
   * Entries are visited oldest first, as a map iterates in insertion order. One used since it was last
   * visited is moved to the back, unmarked, and so outlives the others until it goes unused for a
   * whole round. Two rounds visit every entry unmarked at least once, so eviction ends.
   */
  private evict(keep?: string): void {
    let remaining = 2 * this.entries.size;
    for (const [ key, entry ] of this.entries) {
      if (this.size <= this.budget || remaining-- === 0) {
        return;
      }
      if (key === keep) {
        continue;
      }
      this.entries.delete(key);
      if (entry.used) {
        entry.used = false;
        this.entries.set(key, entry);
      } else {
        this.size -= entry.size;
      }
    }
  }
}
