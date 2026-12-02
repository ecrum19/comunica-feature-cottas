import type { ComunicaDataFactory } from '@comunica/types';
import type * as RDF from '@rdfjs/types';
import { Parser, Writer } from 'n3';

const TERM_PREFIX = '<urn:comunica:cottas:subject> <urn:comunica:cottas:predicate> ';
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
/**
 * The terms {@link CottasTermCodec.parseTerms} builds without the N3 parser, each a subset of what N3
 * accepts in N-Triples: absolute IRIs without escapes or forbidden characters, literals without
 * escapes, with an optional language tag without a base direction or an absolute datatype IRI, and
 * blank node labels made of ASCII name characters.
 */
const IRI_BODY = '[A-Za-z][\\d+.A-Za-z-]*:[^\\x00-\\x20"<>\\\\^`{|}]*';
const SIMPLE_IRI = new RegExp(`^<${IRI_BODY}>$`, 'u');
const SIMPLE_LITERAL = new RegExp(`^"([^"\\\\\\r\\n]*)"(?:@([A-Za-z]+(?:-[\\dA-Za-z]+)*)|\\^\\^<(${IRI_BODY})>)?$`, 'u');
const SIMPLE_BLANK_NODE = /^_:[\w](?:[\w.-]*[\w-])?$/u;

/** How stored values are compared against one RDF term; see {@link CottasTermCodec.match}. */
export type CottasTermMatch =
  | { kind: 'exact'; encodings: string[] }
  | { kind: 'language'; spellings: { lexical: string; folded: string }[] };

/**
 * Translates between RDF/JS terms and the N-Triples strings a COTTAS file stores.
 *
 * Kept apart from both backends because the tricky part here is RDF, not SQL or Parquet: one term
 * has several legal spellings, and a constant only matches if the comparison covers all of them.
 */
export class CottasTermCodec {
  private readonly dataFactory: ComunicaDataFactory;
  private readonly writer = new Writer({ format: 'N-Triples' });
  private readonly source: string;

  public constructor(dataFactory: ComunicaDataFactory, source: string) {
    this.dataFactory = dataFactory;
    this.source = source;
  }

  /** Serialize one term the way N3 writes it inside an N-Triples document. */
  public serialize(term: RDF.Term): string {
    /* istanbul ignore if -- callers handle these two non-value terms before serialization. */
    if (term.termType === 'Variable' || term.termType === 'DefaultGraph') {
      throw new Error(`RDF term '${term.termType}' cannot be serialized as a COTTAS value.`);
    }
    const line = this.writer.quadToString(
      this.dataFactory.namedNode('urn:comunica:cottas:subject'),
      this.dataFactory.namedNode('urn:comunica:cottas:predicate'),
      <RDF.Quad_Object> term,
    );
    /* istanbul ignore if -- N3's N-Triples writer guarantees this framing. */
    if (!line.startsWith(TERM_PREFIX) || !line.endsWith(' .\n')) {
      throw new Error(`Unable to serialize RDF term '${term.value}' for COTTAS.`);
    }
    return line.slice(TERM_PREFIX.length, -3);
  }

  /**
   * List every COTTAS encoding that denotes `term`.
   *
   * One RDF term has more than one legal encoding: astral characters may be stored raw or as
   * `\UXXXXXXXX` escapes, other characters raw or as `\uXXXX` escapes, and RDF 1.1 makes a simple
   * literal the same term as an `xsd:string`-typed one. Comparing against a single serialization
   * would silently drop solutions from files that use another spelling.
   *
   * The spellings are derived here rather than taken from N3: N3 2.2 escapes astral characters and
   * N3 2.13 writes them raw, so relying on its writer would change which files match.
   */
  public encodings(term: RDF.Term): string[] {
    const serialized = this.serialize(term);
    const raw = unescapeUnicode(serialized);
    const encodings = [ ...new Set([ escapeAstral(raw), raw, serialized ]) ];
    if (term.termType === 'Literal' && !term.language && term.datatype.value === XSD_STRING) {
      return [ ...encodings, ...encodings.map(encoding => `${encoding}^^<${XSD_STRING}>`) ];
    }
    return encodings;
  }

  /**
   * Describe how a stored value is compared against `term`.
   *
   * Most terms match by plain equality against one of their encodings. A language-tagged literal
   * does not: language tags compare case-insensitively, so it matches a stored value that starts
   * with its lexical form and equals one of its encodings once both are lowercased.
   */
  public match(term: RDF.Term): CottasTermMatch {
    const encodings = this.encodings(term);
    const language = term.termType === 'Literal' ? term.language : '';
    // The guard also rules out a base direction such as `@en--ltr`, where the tag is not the
    // final segment and slicing it off by length would cut into the direction instead.
    if (language && encodings.every(encoding => encoding.toLowerCase().endsWith(`@${language.toLowerCase()}`))) {
      return {
        kind: 'language',
        spellings: encodings.map(encoding => ({
          // The prefix pins the lexical form exactly, so only the tag is left free to differ in case.
          lexical: encoding.slice(0, encoding.length - language.length),
          folded: encoding.toLowerCase(),
        })),
      };
    }
    return { kind: 'exact', encodings };
  }

  /** Parse complete N-Quads lines, expecting exactly `expected` statements. */
  public parseStatements(lines: string, expected: number): RDF.BaseQuad[] {
    let quads: RDF.BaseQuad[];
    try {
      quads = <RDF.BaseQuad[]> <unknown> new Parser({
        format: 'N-Quads',
        blankNodePrefix: '_:',
        factory: <any> this.dataFactory,
      }).parse(lines);
    } catch (error: unknown) {
      throw new Error(`Invalid RDF term encoding in COTTAS file '${this.source}': ${errorMessage(error)}`);
    }
    /* istanbul ignore if -- the N-Quads parser emits one quad per validated line. */
    if (quads.length !== expected) {
      throw new Error(
        `Invalid RDF term encoding in COTTAS file '${this.source}': expected ${expected} RDF statements but decoded ${
          quads.length}`,
      );
    }
    return quads;
  }

  /**
   * Decode a batch of stored term strings.
   *
   * Terms repeat heavily across join results, so unique values are parsed once in a single pass
   * rather than per row.
   */
  public parseTerms(values: string[]): Map<string, RDF.Term> {
    const terms = new Map<string, RDF.Term>();
    const remaining = new Set<string>();
    for (const value of values) {
      if (!terms.has(value)) {
        const term = this.parseSimpleTerm(value);
        if (term) {
          terms.set(value, term);
        } else {
          remaining.add(value);
        }
      }
    }
    if (remaining.size > 0) {
      const unique = [ ...remaining ];
      const quads = this.parseStatements(unique.map(value => `${TERM_PREFIX}${value} .`).join('\n'), unique.length);
      for (const [ index, value ] of unique.entries()) {
        terms.set(value, quads[index].object);
      }
    }
    return terms;
  }

  /**
   * Parse a term that needs no unescaping and has no edge case, or return undefined.
   *
   * Nearly every stored value is such a term: an absolute IRI, a literal with at most a language tag
   * or a datatype, or a plain blank node label. Building it directly costs a regular expression where
   * the N3 parser costs a full tokenizer pass. Anything else, including every value N3 would reject,
   * is left to N3, so both paths produce exactly the same terms and errors.
   */
  private parseSimpleTerm(value: string): RDF.Term | undefined {
    switch (value.codePointAt(0)) {
      // <
      case 0x3C:
        return SIMPLE_IRI.test(value) ? this.dataFactory.namedNode(value.slice(1, -1)) : undefined;
      // "
      case 0x22: {
        const match = SIMPLE_LITERAL.exec(value);
        if (!match) {
          return undefined;
        }
        const [ , lexical, language, datatype ] = match;
        if (language !== undefined) {
          return this.dataFactory.literal(lexical, language);
        }
        return datatype === undefined ?
          this.dataFactory.literal(lexical) :
          this.dataFactory.literal(lexical, this.dataFactory.namedNode(datatype));
      }
      // _
      case 0x5F:
        return SIMPLE_BLANK_NODE.test(value) ? this.dataFactory.blankNode(value.slice(2)) : undefined;
      default:
        return undefined;
    }
  }
}

/**
 * Decode the `\uXXXX` and `\UXXXXXXXX` escapes N3 writes for astral and control characters.
 *
 * Escapes are consumed left to right, so an escaped backslash is copied verbatim and never
 * mistaken for the start of a character escape.
 */
function unescapeUnicode(value: string): string {
  return value.replaceAll(
    /\\(?:U([\da-f]{8})|u([\da-f]{4})|(.))/gisu,
    (match, long: string | undefined, short: string | undefined) =>
      (long ?? short) === undefined ? match : String.fromCodePoint(Number.parseInt(long ?? short!, 16)),
  );
}

/**
 * Write astral characters as lowercase `\UXXXXXXXX` escapes, the spelling older N3 versions and
 * many converters produce. An astral character is never part of an escape sequence, so this
 * cannot change the meaning of the surrounding N-Triples text.
 */
function escapeAstral(value: string): string {
  return value.replaceAll(
    /[\u{10000}-\u{10FFFF}]/gu,
    char => `\\U${char.codePointAt(0)!.toString(16).padStart(8, '0')}`,
  );
}

export function errorMessage(error: unknown): string {
  /* istanbul ignore else -- Node.js and DuckDB reject with Error instances. */
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
