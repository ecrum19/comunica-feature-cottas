import type * as RDF from '@rdfjs/types';
import type { CottasBoundRow } from '../CottasDocument';
import type { CottasTermMatch } from '../CottasTerms';
import type { SlotValue } from './PatternMatcher';

/** One way a row's terms are stored: a stored value per slot, and for language tags, the lexical prefix. */
interface IRowSpelling {
  row: number;
  /** Per slot of the group, the prefix a language-tagged value must start with, or undefined. */
  lexicals: (string | undefined)[];
}

/**
 * Pushed rows that bind the same variables of a join, compared the same way, answered together.
 *
 * A bound or filter join could evaluate its pattern once per row, but a block holds hundreds of rows,
 * and every evaluation is planned and started anew. Instead, a group is evaluated once with each of
 * its variables constrained to every spelling any of its rows gives it, so that every row's terms
 * become keys of the lookups. Each solution is then mapped back to the rows it is compatible with
 * through a hash index on the values of those variables.
 *
 * This is what the DuckDB backend does with a `VALUES` relation per group, and the groups are formed
 * the same way: a row that leaves a variable unbound, which then matches anything, or that compares
 * it differently, belongs to another group. Language-tagged literals compare case-insensitively, so
 * their rows are indexed on the lowercased value, and checked to start with the exact lexical form.
 */
export class BoundRowGroup {
  /** The slots the rows bind, in increasing order. */
  public readonly slots: number[];
  /** Whether each slot compares language-tagged literals. */
  public readonly languages: boolean[];
  /** The positions of the group's rows in the block. */
  public readonly rows: number[] = [];
  /** Per slot, every spelling any row gives it, for the evaluation of the join. */
  public readonly constraints = new Map<number, CottasTermMatch>();
  private readonly spellings = new Map<string, IRowSpelling[]>();
  /** Per slot, the spellings its constraint already admits. */
  private readonly seen = new Map<number, Set<string>>();

  private constructor(slots: number[], languages: boolean[]) {
    this.slots = slots;
    this.languages = languages;
  }

  /**
   * Group the rows of a block.
   *
   * @param slotOf The slots of the join's variables.
   * @param rows The rows, which may bind other variables too.
   * @param match How stored values are compared against a term.
   */
  public static group(
    slotOf: Map<string, number>,
    rows: CottasBoundRow[],
    match: (term: RDF.Term) => CottasTermMatch,
  ): BoundRowGroup[] {
    const groups = new Map<string, BoundRowGroup>();
    for (const [ position, row ] of rows.entries()) {
      const bound: [number, CottasTermMatch][] = [];
      for (const [ variable, term ] of row) {
        const slot = slotOf.get(variable);
        if (slot !== undefined) {
          bound.push([ slot, match(term) ]);
        }
      }
      bound.sort(([ left ], [ right ]) => left - right);
      const key = bound.map(([ slot, { kind }]) => `${slot}${kind}`).join(',');
      let group = groups.get(key);
      if (!group) {
        group = new BoundRowGroup(bound.map(([ slot ]) => slot), bound.map(([ , { kind }]) => kind === 'language'));
        groups.set(key, group);
      }
      group.add(position, bound.map(([ , matches ]) => matches));
    }
    return [ ...groups.values() ];
  }

  /**
   * The positions of the group's rows that a solution is compatible with.
   *
   * The solution must come from an evaluation under the group's constraints, so that every slot of the
   * group holds one of the spellings it admits, never the default graph.
   */
  public rowsOf(solution: SlotValue[]): number[] {
    const values: string[] = [];
    // An indexed loop: this runs for every solution of a bound or filter join.
    const count = this.slots.length;
    for (let index = 0; index < count; index++) {
      const value = <string> solution[this.slots[index]];
      values.push(this.languages[index] ? value.toLowerCase() : value);
    }
    const spellings = this.spellings.get(spellingKey(values));
    if (!spellings) {
      return [];
    }
    // As with DuckDB's VALUES tuples, a row matches once per spelling that matches. Spellings of one
    // term differ in their lexical form, so a stored value never matches two of them.
    const rows: number[] = [];
    for (const { row, lexicals } of spellings) {
      if (lexicals.every((lexical, index) =>
        lexical === undefined || (<string> solution[this.slots[index]]).startsWith(lexical))) {
        rows.push(row);
      }
    }
    return rows;
  }

  /** Add a row, given how each of the group's slots is compared against its term. */
  private add(position: number, matches: CottasTermMatch[]): void {
    this.rows.push(position);
    // One spelling per combination of the spellings of the row's terms, as DuckDB's VALUES tuples.
    let combinations: { values: string[]; lexicals: (string | undefined)[] }[] = [{ values: [], lexicals: []}];
    for (const [ index, match ] of matches.entries()) {
      this.constrain(this.slots[index], match);
      const options = match.kind === 'exact' ?
        match.encodings.map(encoding => ({ value: encoding, lexical: undefined })) :
        match.spellings.map(({ lexical, folded }) => ({ value: folded, lexical }));
      combinations = combinations.flatMap(({ values, lexicals }) => options.map(({ value, lexical }) =>
        ({ values: [ ...values, value ], lexicals: [ ...lexicals, lexical ]})));
    }
    for (const { values, lexicals } of combinations) {
      const key = spellingKey(values);
      const spellings = this.spellings.get(key);
      if (spellings) {
        spellings.push({ row: position, lexicals });
      } else {
        this.spellings.set(key, [{ row: position, lexicals }]);
      }
    }
  }

  /**
   * Widen the constraint on a slot to also admit every spelling of `match`, each once: a spelling
   * listed twice would be looked up, and its rows returned, twice. Rows of a group compare a slot the
   * same way, so the kinds of the constraint and of `match` agree.
   */
  private constrain(slot: number, match: CottasTermMatch): void {
    let seen = this.seen.get(slot);
    if (!seen) {
      seen = new Set();
      this.seen.set(slot, seen);
      this.constraints.set(slot, match.kind === 'exact' ?
          { kind: 'exact', encodings: []} :
          { kind: 'language', spellings: []});
    }
    const constraint = this.constraints.get(slot)!;
    if (match.kind === 'exact') {
      for (const encoding of match.encodings) {
        if (!seen.has(encoding)) {
          seen.add(encoding);
          (<{ encodings: string[] }> constraint).encodings.push(encoding);
        }
      }
    } else {
      for (const spelling of match.spellings) {
        const key = `${spelling.lexical}\u0000${spelling.folded}`;
        if (!seen.has(key)) {
          seen.add(key);
          (<{ spellings: { lexical: string; folded: string }[] }> constraint).spellings.push(spelling);
        }
      }
    }
  }
}

/** Combine values into one unambiguous key. */
function spellingKey(values: string[]): string {
  return values.map(value => `${value.length}:${value}`).join('');
}
