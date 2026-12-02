import type * as RDF from '@rdfjs/types';
import type { CottasTermCodec } from '../CottasTerms';

/**
 * Turns stored N-Triples strings into RDF terms, parsing each distinct string once.
 *
 * Dictionary encoding means a file holds far fewer distinct strings than rows, and the same terms
 * come back query after query, so parsing is cached. The cache keeps two generations: once the
 * current one is full it becomes the previous one, whose entries move back into the current one
 * when used again. That bounds the cache without the bookkeeping of a strict LRU on every hit.
 */
export class TermCache {
  private readonly codec: CottasTermCodec;
  private readonly generationSize: number;
  private current = new Map<string, RDF.Term>();
  private previous = new Map<string, RDF.Term>();

  /**
   * @param codec Parses stored strings.
   * @param capacity The most terms kept, over both generations.
   */
  public constructor(codec: CottasTermCodec, capacity: number) {
    this.codec = codec;
    this.generationSize = Math.max(1, Math.floor(capacity / 2));
  }

  /**
   * The terms of `values`, in order, parsing the ones not cached in one batch.
   *
   * Batching keeps the parser's fixed cost per call off the hot path, and an invalid value fails the
   * whole batch, as it does in the DuckDB backend.
   */
  public terms(values: string[]): RDF.Term[] {
    // Filled by pushing: Array.from with a length fills every slot through the iteration protocol,
    // which costs more than the lookups.
    const terms: (RDF.Term | undefined)[] = [];
    const missing: number[] = [];
    // An indexed loop: this runs for every value of every solution returned.
    const count = values.length;
    for (let index = 0; index < count; index++) {
      const term = this.get(values[index]);
      terms.push(term);
      if (!term) {
        missing.push(index);
      }
    }
    if (missing.length > 0) {
      const parsed = this.codec.parseTerms(missing.map(index => values[index]));
      for (const index of missing) {
        const term = parsed.get(values[index])!;
        terms[index] = term;
        this.set(values[index], term);
      }
    }
    return <RDF.Term[]> terms;
  }

  private get(value: string): RDF.Term | undefined {
    const term = this.current.get(value);
    if (term) {
      return term;
    }
    const old = this.previous.get(value);
    if (old) {
      this.set(value, old);
    }
    return old;
  }

  private set(value: string, term: RDF.Term): void {
    if (this.current.size >= this.generationSize) {
      this.previous = this.current;
      this.current = new Map();
    }
    this.current.set(value, term);
  }
}
