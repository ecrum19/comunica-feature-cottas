import type { ICottasGraphOptions, ICottasJoinPattern } from '../CottasDocument';
import type { CottasTermMatch } from '../CottasTerms';
import type { CottasColumn } from '../parquet/ParquetMetadata';
import { cheaperToRead } from './JoinExecutor';
import type { IPreparedPattern, PatternMatcher } from './PatternMatcher';
import type { IRowRange, LoadedChunks } from './SortedIndex';
import { MissingChunk, withChunks } from './SortedIndex';

/** A basic graph pattern ready to run: its patterns in evaluation order, each compiled for its turn. */
export interface IJoinPlan {
  steps: IPreparedPattern[];
  /**
   * Per step, the same pattern looked up in the index led by its constants, where that is another
   * index equally bound; the executor picks between the two per batch.
   */
  alternatives: (IPreparedPattern | undefined)[];
  /** The number of rows the first step matches, before any variable is bound. */
  firstCount: number;
}

const COLUMNS: CottasColumn[] = [ 's', 'p', 'o', 'g' ];

/**
 * Order the patterns of a basic graph pattern for an index nested-loop join, greedily.
 *
 * The plan starts from the pattern matching the fewest rows on its own, then repeatedly takes a
 * pattern sharing a variable with those already chosen, preferring the one whose best index has the
 * longest bound prefix once those variables are bound, and on a tie the one matching fewer rows.
 * Patterns sharing no variable come last, as a cross product. With sorted indexes every step is then
 * a binary search per binding, which is how HDT and RDF-3X evaluate joins without a cost-based
 * optimizer.
 *
 * Returns undefined when a pattern cannot match anything in the document.
 *
 * @param matcher The document's pattern matcher.
 * @param patterns The patterns.
 * @param options Graph semantics.
 * @param slotOf The slot of each variable.
 * @param constraints Slots whose value pushed bindings constrain, which count as bound everywhere.
 */
export async function planJoin(
  matcher: PatternMatcher,
  patterns: ICottasJoinPattern[],
  options: ICottasGraphOptions,
  slotOf: Map<string, number>,
  constraints: Map<number, CottasTermMatch> = new Map(),
): Promise<IJoinPlan | undefined> {
  const alone: IPreparedPattern[] = [];
  for (const pattern of patterns) {
    const prepared = matcher.prepare(pattern, options, slotOf, new Set(), constraints);
    if (!prepared) {
      return undefined;
    }
    alone.push(prepared);
  }
  const loaded: LoadedChunks = new Map();
  const counts: number[] = [];
  for (const [ index, prepared ] of alone.entries()) {
    const ranges = await rangesAlone(matcher, prepared, loaded, () =>
      matcher.prepare(patterns[index], options, slotOf, new Set(), constraints, true)!);
    counts.push(ranges.reduce((sum, range) => sum + range.end - range.start, 0));
  }

  const slotsOf = patterns.map(pattern => new Set(variablesOf(pattern).map(variable => slotOf.get(variable)!)));
  const first = counts.indexOf(Math.min(...counts));
  const order = [ first ];
  const bound = new Set(slotsOf[first]);
  const remaining = new Set([ ...patterns.keys() ].filter(index => index !== first));
  while (remaining.size > 0) {
    let best = -1;
    let bestScore = -1;
    for (const candidate of remaining) {
      // Joined patterns before cross products, then the longest bound prefix, then the fewest rows.
      const score = [ ...slotsOf[candidate] ].some(slot => bound.has(slot)) ?
        1 + boundPrefix(matcher, patterns[candidate], slotOf, bound, constraints) :
        0;
      if (score > bestScore || (score === bestScore && counts[candidate] < counts[best])) {
        best = candidate;
        bestScore = score;
      }
    }
    order.push(best);
    remaining.delete(best);
    for (const slot of slotsOf[best]) {
      bound.add(slot);
    }
  }

  const steps: IPreparedPattern[] = [];
  const alternatives: (IPreparedPattern | undefined)[] = [];
  const before = new Set<number>();
  for (const index of order) {
    const step = matcher.prepare(patterns[index], options, slotOf, before, constraints)!;
    const alternative = matcher.prepare(patterns[index], options, slotOf, before, constraints, true)!;
    steps.push(step);
    alternatives.push(alternative.index === step.index ? undefined : alternative);
    for (const slot of slotsOf[index]) {
      before.add(slot);
    }
  }
  return { steps, alternatives, firstCount: counts[order[0]] };
}

/**
 * The runs a pattern matches on its own. Where counting them would decode chunks, they are counted in
 * the run of the pattern's constants instead when that decodes less, as a lookup would (see
 * {@link cheaperToRead}): values pushed by bindings can be scattered over every row group.
 */
async function rangesAlone(
  matcher: PatternMatcher,
  prepared: IPreparedPattern,
  loaded: LoadedChunks,
  alternative: () => IPreparedPattern,
): Promise<IRowRange[]> {
  const cached = matcher.tryRanges(prepared, [], loaded);
  if (!(cached instanceof MissingChunk)) {
    return cached;
  }
  const other = alternative();
  const counted = cheaperToRead(prepared, other.index === prepared.index ? undefined : other, [[]]);
  return withChunks(chunks => matcher.tryRanges(counted, [], chunks), loaded);
}

/** The variable names of a pattern, in position order, each once. */
export function variablesOf(pattern: ICottasJoinPattern): string[] {
  const names: string[] = [];
  for (const term of [ pattern.subject, pattern.predicate, pattern.object, pattern.graph ]) {
    if (term.termType === 'Variable' && !names.includes(term.value)) {
      names.push(term.value);
    }
  }
  return names;
}

/** The length of the longest bound prefix of any index, once `bound` slots have values. */
function boundPrefix(
  matcher: PatternMatcher,
  pattern: ICottasJoinPattern,
  slotOf: Map<string, number>,
  bound: Set<number>,
  constraints: Map<number, CottasTermMatch>,
): number {
  const columns = new Set<CottasColumn>();
  for (const [ index, term ] of [ pattern.subject, pattern.predicate, pattern.object, pattern.graph ].entries()) {
    if (term.termType !== 'Variable' || bound.has(slotOf.get(term.value)!) ||
      constraints.has(slotOf.get(term.value)!)) {
      columns.add(COLUMNS[index]);
    }
  }
  const { components } = matcher.chooseIndex(columns);
  let prefix = 0;
  while (prefix < components.length && columns.has(components[prefix])) {
    prefix++;
  }
  return prefix;
}
