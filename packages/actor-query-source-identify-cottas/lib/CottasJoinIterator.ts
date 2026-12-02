import type { MetadataVariable } from '@comunica/types';
import { MetadataValidationState } from '@comunica/utils-metadata';
import type * as RDF from '@rdfjs/types';
import type { BufferedIteratorOptions } from 'asynciterator';
import { BufferedIterator } from 'asynciterator';
import type {
  CottasDocument,
  ICottasCountResult,
  ICottasGraphOptions,
  ICottasJoinCursor,
  ICottasJoinPattern,
} from './CottasDocument';

/**
 * Iterates over a basic graph pattern that was pushed down into COTTAS as a single join.
 *
 * Unlike {@link CottasIterator}, which pages with LIMIT/OFFSET, this holds one streaming DuckDB
 * result for its lifetime: paging a join by offset would re-run the whole join for every page.
 */
export class CottasJoinIterator extends BufferedIterator<RDF.Bindings> {
  protected readonly cottasDocument: CottasDocument;
  protected readonly bindingsFactory: RDF.BindingsFactory;
  protected readonly patterns: ICottasJoinPattern[];
  protected readonly options: ICottasGraphOptions;
  protected cursor: Promise<ICottasJoinCursor> | undefined;

  public constructor(
    cottasDocument: CottasDocument,
    bindingsFactory: RDF.BindingsFactory,
    patterns: ICottasJoinPattern[],
    variables: MetadataVariable[],
    options: BufferedIteratorOptions & ICottasGraphOptions & {
      /** The time one query against the document takes, in milliseconds, reported in the metadata. */
      requestTime?: number;
    },
  ) {
    super(options);
    this.cottasDocument = cottasDocument;
    this.bindingsFactory = bindingsFactory;
    this.patterns = patterns;
    this.options = { unionDefaultGraph: options.unionDefaultGraph };

    let count: Promise<ICottasCountResult>;
    if (this.cottasDocument.openCountedJoin) {
      // One evaluation answers both the count and the bindings.
      const counted = this.cottasDocument.openCountedJoin(bindingsFactory, patterns, this.options);
      this.cursor = counted.then(({ cursor }) => cursor);
      this.cursor.catch(() => {
        // A failure to open is reported through the count below.
      });
      count = counted.then(async({ count: total }) => total);
    } else {
      count = this.cottasDocument.countJoin(patterns, this.options);
    }
    count
      .then(({ totalCount, hasExactCount }) => {
        this.setProperty('metadata', {
          state: new MetadataValidationState(),
          cardinality: { type: hasExactCount ? 'exact' : 'estimate', value: totalCount },
          variables,
          ...options.requestTime === undefined ? {} : { requestTime: options.requestTime },
        });
      })
      .catch(error => this.destroy(error));
  }

  public override _read(count: number, done: () => void): void {
    if ((<any> this.cottasDocument).closed) {
      this.close();
      return done();
    }
    this.cursor ??= this.cottasDocument.openJoin(this.bindingsFactory, this.patterns, this.options);
    this.cursor
      .then(async cursor => ({ cursor, bindings: await cursor.read(count) }))
      .then(async({ cursor, bindings }) => {
        for (const binding of bindings) {
          this._push(binding);
        }
        if (bindings.length < count) {
          await cursor.close();
          this.close();
        }
        done();
      })
      .catch((error: Error) => {
        this.destroy(error);
        return done();
      });
  }

  protected override _end(destroy?: boolean): void {
    // Release the streaming result and its connection as soon as the consumer stops reading.
    this.cursor?.then(async cursor => cursor.close()).catch(() => {
      // The cursor already failed; its error has been reported through the stream.
    });
    super._end(destroy);
  }
}
