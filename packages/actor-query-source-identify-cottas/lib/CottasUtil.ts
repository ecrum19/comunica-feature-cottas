/* eslint-disable import/no-nodejs-modules -- COTTAS is intentionally Node-only. */
import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

/* eslint-enable import/no-nodejs-modules */
import type * as RDF from '@rdfjs/types';
import type { ICottasCursor, ICottasGraphOptions } from './CottasDocument';
import { errorMessage } from './CottasTerms';

/**
 * Index orders a COTTAS source may provide, most significant component first.
 *
 * Each is a complete COTTAS file differing only in row order. A pattern is answered from the order
 * whose leading components are bound, so it can be narrowed down instead of scanned. The first
 * entry is the primary file; the others are optional siblings.
 */
export const INDEX_ORDERS: { name: string; components: ('s' | 'p' | 'o')[] }[] = [
  { name: 'spog', components: [ 's', 'p', 'o' ]},
  { name: 'posg', components: [ 'p', 'o', 's' ]},
  { name: 'ospg', components: [ 'o', 's', 'p' ]},
];

/**
 * Cardinality results kept per COTTAS document. Each entry is a short key and a small object, so
 * the bound costs a few megabytes at most; one WatDiv query produced ~2,200 distinct patterns.
 */
export const CARDINALITY_CACHE_SIZE = 65_536;

/** The path of the sibling file holding the same data as `cottasPath` in another index order. */
export function siblingPath(cottasPath: string, order: string): string {
  return cottasPath.replace(/(\.[^./]*)?$/u, match => `.${order}${match}`);
}

/** Check that a source names one local, regular file, and return its absolute path. */
export async function validateLocalPath(inputPath: string): Promise<string> {
  if (!inputPath || /[*?[\]{}]/u.test(inputPath)) {
    throw new Error(`COTTAS source '${inputPath}' must be one local file path; globs are not supported.`);
  }
  if (!isAbsolute(inputPath) && /^[A-Za-z][A-Za-z\d+.-]*:/u.test(inputPath)) {
    throw new Error(`COTTAS source '${inputPath}' must be a local file path; URLs are not supported.`);
  }
  const cottasPath = isAbsolute(inputPath) ? inputPath : resolve(inputPath);
  let fileStat;
  try {
    fileStat = await stat(cottasPath);
  } catch (error: unknown) {
    throw new Error(`Unable to access COTTAS file '${cottasPath}': ${errorMessage(error)}`);
  }
  if (!fileStat.isFile()) {
    throw new Error(`COTTAS source '${cottasPath}' must be a regular file.`);
  }
  return cottasPath;
}

export async function isReadableFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

export function emptyCursor<T>(): ICottasCursor<T> {
  return {
    read: async() => [],
    close: async() => {
      // Nothing was opened.
    },
  };
}

/**
 * Build a cache key identifying everything that can change a pattern's cardinality.
 *
 * Variables are numbered by first occurrence rather than by name, so `?x ?p ?x` and `?x ?p ?y`
 * stay distinct (the first adds an equality condition) while `?a ?b ?c` and `?x ?y ?z` share one
 * entry. Terms are spelled out directly rather than serialized: the key is built on every probe,
 * including the misses, so it must cost less than the lookup it saves.
 */
export function cardinalityKey(
  subject: RDF.Term,
  predicate: RDF.Term,
  object: RDF.Term,
  graph: RDF.Term,
  options: ICottasGraphOptions,
): string {
  const variables = new Map<string, number>();
  const part = (term: RDF.Term): string => {
    if (term.termType === 'Variable') {
      let index = variables.get(term.value);
      if (index === undefined) {
        index = variables.size;
        variables.set(term.value, index);
      }
      return `?${index}`;
    }
    if (term.termType === 'DefaultGraph') {
      return '*default*';
    }
    if (term.termType === 'Literal') {
      // Cheaper than serializing, and two literals are the same term exactly when their value,
      // language, and datatype agree. Cache misses are common, so this runs on the hot path.
      return `"${term.language}\u0001${term.datatype.value}\u0001${term.value}`;
    }
    return `${term.termType === 'BlankNode' ? '_:' : '<'}${term.value}`;
  };
  return [
    part(subject),
    part(predicate),
    part(object),
    part(graph),
    options.unionDefaultGraph ? 'union' : 'scoped',
  ].join('\n');
}
