import type * as RDF from '@rdfjs/types';
import { DataFactory } from 'rdf-data-factory';
import { CottasTermCodec } from '../../lib/CottasTerms';
import { TermCache } from '../../lib/native/TermCache';

const DF = new DataFactory<RDF.BaseQuad>();

describe('TermCache', () => {
  it('parses each value once, in one batch', () => {
    const codec = new CottasTermCodec(DF, 'test.cottas');
    const parse = jest.spyOn(codec, 'parseTerms');
    const cache = new TermCache(codec, 10);
    expect(cache.terms([ '<urn:a>', '"b"@en', '<urn:a>' ]))
      .toEqual([ DF.namedNode('urn:a'), DF.literal('b', 'en'), DF.namedNode('urn:a') ]);
    expect(cache.terms([ '<urn:a>' ])).toEqual([ DF.namedNode('urn:a') ]);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('keeps recently used terms when its generations turn over', () => {
    const codec = new CottasTermCodec(DF, 'test.cottas');
    const parse = jest.spyOn(codec, 'parseTerms');
    const cache = new TermCache(codec, 4);
    cache.terms([ '<urn:a>', '<urn:b>' ]);
    // The current generation is full: these start a new one, and a and b become the previous one.
    cache.terms([ '<urn:c>', '<urn:d>' ]);
    // Using a again moves it back to the current generation.
    cache.terms([ '<urn:a>' ]);
    expect(parse).toHaveBeenCalledTimes(2);
    cache.terms([ '<urn:e>', '<urn:f>' ]);
    parse.mockClear();
    cache.terms([ '<urn:a>' ]);
    expect(parse).not.toHaveBeenCalled();
    cache.terms([ '<urn:b>' ]);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it('keeps at least one term', () => {
    const cache = new TermCache(new CottasTermCodec(DF, 'test.cottas'), 1);
    expect(cache.terms([ '<urn:a>', '<urn:b>' ])).toEqual([ DF.namedNode('urn:a'), DF.namedNode('urn:b') ]);
  });
});
