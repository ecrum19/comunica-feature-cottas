import type * as RDF from '@rdfjs/types';
import type { ICottasGraphOptions, ICottasJoinPattern } from '../CottasDocument';
import type { CottasTermCodec, CottasTermMatch } from '../CottasTerms';
import type { ColumnChunk } from '../parquet/ColumnChunk';
import type { CottasColumn } from '../parquet/ParquetMetadata';
import type { IIndexKey, IRowRange, LoadedChunks, SortedIndex } from './SortedIndex';
import { MissingChunk } from './SortedIndex';

/**
 * The value a variable is bound to while a join runs: the string stored in the file, null for the
 * default graph, or undefined while it is unbound.
 *
 * Joins compare stored strings, never RDF terms, exactly as the SQL of the DuckDB backend compares
 * columns: terms are only built for the solutions that leave the document.
 */
export type SlotValue = string | null | undefined;

/** A condition one row must meet, on the value of one column. */
export type RowCheck =
  | { kind: 'oneOf'; column: CottasColumn; values: Set<string> }
  | { kind: 'language'; column: CottasColumn; spellings: { lexical: string; folded: string }[] }
  | { kind: 'slot'; column: CottasColumn; slot: number }
  | { kind: 'sameAs'; column: CottasColumn; other: CottasColumn }
  | { kind: 'null' | 'notNull'; column: CottasColumn };

/** The decoded columns of one row group that a pattern reads. */
export type RowColumns = Partial<Record<CottasColumn, ColumnChunk>>;

/**
 * A triple pattern compiled against the indexes of a document, for one set of bound variables.
 *
 * Bound components that lead the chosen index become `keys`, found by binary search; everything else
 * becomes a check on each row of the runs found.
 */
export interface IPreparedPattern {
  index: SortedIndex;
  /** Per leading component of the index order: its alternatives, or the slot holding its value. */
  keys: (IIndexKey[] | number)[];
  /** The checks rows of exactly matched runs still need: those the keys do not cover. */
  residual: RowCheck[];
  /** Every check of the pattern, for runs from row groups that could not be searched. */
  checks: RowCheck[];
  /** The variables the pattern binds, at their first occurrence in it. */
  outputs: { column: CottasColumn; slot: number }[];
  /** The columns read for exact runs, and for all others. */
  residualColumns: CottasColumn[];
  checkColumns: CottasColumn[];
}

/** One available index order of a document. */
export interface IIndexChoice {
  components: CottasColumn[];
  index: SortedIndex;
}

/** How one position of a pattern is bound while it is prepared. */
interface IBoundPosition {
  column: CottasColumn;
  match?: CottasTermMatch;
  slot?: number;
  /** Whether the match comes from pushed bindings rather than from the pattern itself. */
  constraint?: boolean;
}

const COLUMNS: CottasColumn[] = [ 's', 'p', 'o', 'g' ];

/**
 * Compiles triple patterns into index lookups and row checks, and reads the rows they match.
 *
 * This is the native counterpart of the SQL conditions the DuckDB backend generates, and mirrors
 * them rule for rule: graph semantics, every spelling of a constant, case-insensitive language tags,
 * and repeated variables compared as stored strings.
 */
export class PatternMatcher {
  private readonly indexes: IIndexChoice[];
  private readonly hasGraphColumn: boolean;
  private readonly codec: CottasTermCodec;
  private readonly matches = new Map<string, CottasTermMatch>();

  public constructor(indexes: IIndexChoice[], hasGraphColumn: boolean, codec: CottasTermCodec) {
    this.indexes = indexes;
    this.hasGraphColumn = hasGraphColumn;
    this.codec = codec;
  }

  /**
   * How stored values are compared against a constant, memoized per term.
   *
   * Spelling out a term's encodings runs the N3 writer, and bind joins ask for the same terms again
   * and again. The memo is bounded by dropping it whole, which keeps it cheap on the hot path.
   */
  public match(term: RDF.Term): CottasTermMatch {
    const key = termKey(term);
    let match = this.matches.get(key);
    if (!match) {
      if (this.matches.size >= 65_536) {
        this.matches.clear();
      }
      match = this.codec.match(term);
      this.matches.set(key, match);
    }
    return match;
  }

  /**
   * Compile a pattern, or return undefined if it cannot match anything in this document.
   *
   * @param pattern The pattern.
   * @param options Graph semantics.
   * @param slotOf The slot of each variable.
   * @param bound Slots bound by patterns evaluated before this one.
   * @param constraints Unbound slots whose value must match a term, as pushed bindings require.
   * @param preferConstants Whether a tie between indexes goes to one led by the pattern's constants;
   * see {@link chooseIndex}.
   */
  public prepare(
    pattern: ICottasJoinPattern,
    options: ICottasGraphOptions,
    slotOf: Map<string, number>,
    bound: Set<number> = new Set(),
    constraints: Map<number, CottasTermMatch> = new Map(),
    preferConstants = false,
  ): IPreparedPattern | undefined {
    const terms = [ pattern.subject, pattern.predicate, pattern.object, pattern.graph ];
    const positions: IBoundPosition[] = [];
    const checks: RowCheck[] = [];
    const outputs: { column: CottasColumn; slot: number }[] = [];
    const firstColumn = new Map<number, CottasColumn>();
    for (const [ index, term ] of terms.entries()) {
      const column = COLUMNS[index];
      const isGraph = column === 'g';
      if (term.termType === 'Variable') {
        if (isGraph) {
          if (!this.hasGraphColumn) {
            return undefined;
          }
          // Graph variables skip the default graph, unless it is the union of all graphs.
          if (!options.unionDefaultGraph) {
            checks.push({ kind: 'notNull', column });
          }
        }
        const slot = slotOf.get(term.value)!;
        const first = firstColumn.get(slot);
        if (bound.has(slot)) {
          positions.push({ column, slot });
        } else if (first) {
          checks.push({ kind: 'sameAs', column, other: first });
        } else {
          firstColumn.set(slot, column);
          outputs.push({ column, slot });
          const constraint = constraints.get(slot);
          if (constraint) {
            positions.push({ column, match: constraint, constraint: true });
          }
        }
      } else if (isGraph && term.termType === 'DefaultGraph') {
        // Under union default graph semantics the default graph holds every graph's triples.
        if (this.hasGraphColumn && !options.unionDefaultGraph) {
          checks.push({ kind: 'null', column });
        }
      } else if (isGraph && !this.hasGraphColumn) {
        return undefined;
      } else {
        positions.push({ column, match: this.match(term) });
      }
    }
    const positionChecks = positions.map(positionCheck);
    checks.push(...positionChecks);

    const { components, index } = this.chooseIndex(
      new Set(positions.map(position => position.column)),
      new Set(preferConstants ?
        positions.filter(position => position.match && !position.constraint).map(position => position.column) :
          []),
    );
    const keys: (IIndexKey[] | number)[] = [];
    const covered = new Set<RowCheck>();
    for (const component of components) {
      const position = positions.find(candidate => candidate.column === component);
      if (!position) {
        break;
      }
      if (position.slot !== undefined) {
        keys.push(position.slot);
      } else if (position.match!.kind === 'exact') {
        keys.push(position.match!.encodings.map(value => ({ value, prefix: false })));
      } else {
        // The run of a lexical prefix holds other tags and cases too, so its check stays, and the
        // components after it are not sorted within the run.
        // Spellings that differ only in their tag share a lexical prefix, which is looked up once.
        const lexicals = new Set(position.match!.spellings.map(({ lexical }) => lexical));
        keys.push([ ...lexicals ].map(value => ({ value, prefix: true })));
        break;
      }
      covered.add(positionChecks[positions.indexOf(position)]);
    }
    const residual = checks.filter(check => !covered.has(check));
    const outputColumns = outputs.map(output => output.column);
    return {
      index,
      keys,
      residual,
      checks,
      outputs,
      residualColumns: columnsOf(residual, outputColumns),
      checkColumns: columnsOf(checks, outputColumns),
    };
  }

  /**
   * Choose the index whose leading components are bound, longest prefix first.
   *
   * This is the rule of the DuckDB backend and of nested-index triple stores such as rdf-stores.js:
   * an order only helps while its components are bound from the front. On a tie, the first order
   * listed wins, which is the primary file.
   */
  public chooseIndex(bound: Set<CottasColumn>, constants: Set<CottasColumn> = new Set()): IIndexChoice {
    let best = this.indexes[0];
    let bestPrefix = -1;
    let bestConstants = -1;
    for (const choice of this.indexes) {
      let prefix = 0;
      while (prefix < choice.components.length && bound.has(choice.components[prefix])) {
        prefix++;
      }
      // On a tie, an index whose leading constants fix every bound component but the last matches one
      // contiguous run of the constants, such as the subjects of one type, in which every bound value is
      // looked up, rather than a run per value scattered over the file. Constants that leave more open,
      // such as a predicate alone, often match a run spanning many row groups, which is worse.
      let leading = 0;
      while (leading < prefix && constants.has(choice.components[leading])) {
        leading++;
      }
      if (leading < prefix - 1) {
        leading = 0;
      }
      if (prefix > bestPrefix || (prefix === bestPrefix && leading > bestConstants)) {
        bestPrefix = prefix;
        bestConstants = leading;
        best = choice;
      }
    }
    return best;
  }

  /**
   * Resolve the keys of a prepared pattern for the current slot values, or return undefined if a
   * slot holds the default graph, which no stored string equals.
   */
  public keysFor(prepared: IPreparedPattern, slots: SlotValue[]): IIndexKey[][] | undefined {
    const keys: IIndexKey[][] = [];
    for (const key of prepared.keys) {
      if (typeof key === 'number') {
        const value = slots[key];
        if (typeof value !== 'string') {
          return undefined;
        }
        keys.push([{ value, prefix: false }]);
      } else {
        keys.push(key);
      }
    }
    return keys;
  }

  /** The runs of rows a prepared pattern matches for the current slot values. */
  public tryRanges(prepared: IPreparedPattern, slots: SlotValue[], loaded: LoadedChunks): IRowRange[] | MissingChunk {
    const keys = this.keysFor(prepared, slots);
    return keys ? prepared.index.tryRanges(keys, loaded) : [];
  }

  /** The decoded columns a run's rows are read and checked with, if they are loaded. */
  public tryColumns(prepared: IPreparedPattern, range: IRowRange, loaded: LoadedChunks): RowColumns | MissingChunk {
    const columns: RowColumns = {};
    for (const column of range.exact ? prepared.residualColumns : prepared.checkColumns) {
      const chunk = prepared.index.peekChunk(range.group, column, loaded);
      if (!chunk) {
        return new MissingChunk(prepared.index, range.group, column);
      }
      columns[column] = chunk;
    }
    return columns;
  }
}

/**
 * Whether a row passes every check.
 *
 * A null never passes an equality: SQL compares it as unknown, so the DuckDB backend drops the row.
 */
export function passes(checks: RowCheck[], columns: RowColumns, row: number, slots: SlotValue[]): boolean {
  for (const check of checks) {
    const value = columns[check.column]!.valueAt(row);
    switch (check.kind) {
      case 'oneOf':
        if (value === null || !check.values.has(value)) {
          return false;
        }
        break;
      case 'language':
        if (value === null || !check.spellings.some(({ lexical, folded }) =>
          value.startsWith(lexical) && value.toLowerCase() === folded)) {
          return false;
        }
        break;
      case 'slot':
        if (value === null || value !== slots[check.slot]) {
          return false;
        }
        break;
      case 'sameAs':
        if (value === null || value !== columns[check.other]!.valueAt(row)) {
          return false;
        }
        break;
      case 'null':
        if (value !== null) {
          return false;
        }
        break;
      case 'notNull':
        if (value === null) {
          return false;
        }
    }
  }
  return true;
}

/** The check that keeps rows whose value at a bound position matches it. */
function positionCheck(position: IBoundPosition): RowCheck {
  if (position.slot !== undefined) {
    return { kind: 'slot', column: position.column, slot: position.slot };
  }
  const match = position.match!;
  return match.kind === 'exact' ?
      { kind: 'oneOf', column: position.column, values: new Set(match.encodings) } :
      { kind: 'language', column: position.column, spellings: match.spellings };
}

/** The distinct columns that checks and outputs read. */
function columnsOf(checks: RowCheck[], outputs: CottasColumn[]): CottasColumn[] {
  const columns = new Set<CottasColumn>(outputs);
  for (const check of checks) {
    columns.add(check.column);
    if (check.kind === 'sameAs') {
      columns.add(check.other);
    }
  }
  return [ ...columns ];
}

/** A key identifying a term, cheaper to build than its serialization. */
function termKey(term: RDF.Term): string {
  if (term.termType === 'Literal') {
    return `"${term.language}\u0001${term.direction ?? ''}\u0001${term.datatype.value}\u0001${term.value}`;
  }
  return `${term.termType}\u0001${term.value}`;
}
