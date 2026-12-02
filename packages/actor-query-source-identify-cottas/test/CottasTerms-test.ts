import type * as RDF from '@rdfjs/types';
import { DataFactory } from 'rdf-data-factory';
import { CottasTermCodec } from '../lib/CottasTerms';

const DF = new DataFactory<RDF.BaseQuad>();
const XSD = 'http://www.w3.org/2001/XMLSchema#';

/** Values on both sides of every rule of the fast path, and some only N3 can parse. */
const VALUES = [
  '<urn:a>',
  '<http://example.org/a#b?c=d&e=%20>',
  '<urn:é\u{1F600}>',
  '<urn:a b>',
  '<urn:a|b>',
  '<urn:a^b>',
  '<urn:a`b>',
  '<urn:a"b>',
  '<urn:a\\u0062>',
  '<urn:a\\U0001f600>',
  '<relative>',
  '<>',
  '<1urn:a>',
  '"plain"',
  '""',
  '"a\tb"',
  '"café \u{1F600}"',
  '"a \\U0001f600"',
  '"line\\n\\"quote"',
  `"x${String.fromCodePoint(1)}"`,
  '"x\\u0001"',
  '"hi"@en',
  '"hi"@EN-gb',
  '"hi"@en-',
  '"hi"@en--ltr',
  '"hi"@en-gb--rtl',
  '"hi"@1',
  `"42"^^<${XSD}integer>`,
  `"plain"^^<${XSD}string>`,
  '"x"^^<relative>',
  '"x"^^<urn:a b>',
  '"x"^^<urn:t>@en',
  '"a"b"',
  '"unterminated',
  '_:b0',
  '_:b.1',
  '_:b1.',
  '_:-b',
  '_:b-',
  '_:_',
  '_:é',
  '_:',
  'not an RDF term',
  '<< <urn:s> <urn:p> <urn:o> >>',
];

describe('CottasTermCodec', () => {
  const codec = new CottasTermCodec(DF, 'test.cottas');
  /** What N3 alone makes of a value, or the error it reports, which names the line. */
  const parsedByN3 = (value: string): RDF.Term | string => {
    try {
      return codec.parseStatements(`<urn:s> <urn:p> ${value} .`, 1)[0].object;
    } catch (error: unknown) {
      return (<Error> error).message.replace(/ on line \d+\.$/u, '');
    }
  };
  const parsed = (value: string): RDF.Term | string => {
    try {
      return codec.parseTerms([ value ]).get(value)!;
    } catch (error: unknown) {
      return (<Error> error).message.replace(/ on line \d+\.$/u, '');
    }
  };

  it.each(VALUES)('parses %s exactly as N3 does', (value) => {
    expect(parsed(value)).toEqual(parsedByN3(value));
  });

  it('parses random values exactly as N3 does', () => {
    const alphabet = [ 'a', 'Z', '0', ':', '/', '#', '-', '.', '_', '@', '"', '\\', '<', '>', '^', ' ', 'é' ];
    alphabet.push('\u{1F600}');
    let state = 7;
    const next = (): number => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
    const shapes = [ '<urn:%>', '"%"', '"%"@en', `"%"^^<${XSD}string>`, '_:%', '<%>', '"%"@%', '"%"^^<%>' ];
    for (let index = 0; index < 5000; index++) {
      const text = (): string => Array.from(
        { length: Math.floor(next() * 6) },
        () => alphabet[Math.floor(next() * alphabet.length)],
      ).join('');
      const value = shapes[Math.floor(next() * shapes.length)].replaceAll('%', text);
      expect([ value, parsed(value) ]).toEqual([ value, parsedByN3(value) ]);
    }
  });

  it('parses a batch of simple and other values, each once', () => {
    const terms = codec.parseTerms([ '<urn:a>', '"a\\nb"', '<urn:a>', '"a\\nb"', '_:b' ]);
    expect([ ...terms.keys() ]).toEqual([ '<urn:a>', '_:b', '"a\\nb"' ]);
    expect(terms.get('"a\\nb"')).toEqual(DF.literal('a\nb'));
  });
});
