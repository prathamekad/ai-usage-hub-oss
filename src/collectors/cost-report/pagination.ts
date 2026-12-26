/**
 * Shared bounded pagination for cost-report endpoints.
 *
 * Both providers page with `has_more` + a cursor token. The walker follows
 * pages until complete and fails closed on the documented hazards:
 *  - `has_more=true` without a cursor;
 *  - a repeated cursor (provider loop);
 *  - the page cap exhausting while more pages remain;
 *  - any transport/HTTP/malformed-page failure.
 *
 * Pages collected before a failure are returned with status `partial`, never
 * silently promoted to complete. Cursors are never persisted anywhere.
 */

import type { Diagnostic } from '../types.ts';
import { diagnostic } from '../types.ts';

export type PageOutcome<T> =
  | {
      readonly kind: 'page';
      readonly payload: readonly T[];
      readonly hasMore: boolean;
      readonly nextCursor?: string;
      /** Buckets/pages that failed closed inside an otherwise valid page. */
      readonly degraded?: boolean;
      readonly degradedCodes?: readonly string[];
    }
  | { readonly kind: 'fail'; readonly severity: 'unavailable' | 'error'; readonly code: string; readonly message: string };

export interface PageWalk<T> {
  /** `complete` only when the provider said has_more=false on a valid page. */
  readonly status: 'complete' | 'partial' | 'error' | 'unavailable';
  readonly pages: ReadonlyArray<readonly T[]>;
  readonly diagnostics: readonly Diagnostic[];
}

export const walkCostPages = async <T>(options: {
  readonly fetchPage: (cursor: string | undefined) => Promise<PageOutcome<T>>;
  readonly maxPages: number;
  readonly sanitize: (message: string) => string;
}): Promise<PageWalk<T>> => {
  const pages: Array<readonly T[]> = [];
  const diagnostics: Diagnostic[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < options.maxPages; page += 1) {
    const outcome = await options.fetchPage(cursor);
    if (outcome.kind === 'fail') {
      diagnostics.push(diagnostic(outcome.severity === 'unavailable' ? 'warn' : 'error', outcome.code, options.sanitize(outcome.message)));
      return { status: pages.length === 0 ? outcome.severity : 'partial', pages, diagnostics };
    }
    pages.push(outcome.payload);
    if (outcome.degraded === true) {
      for (const code of outcome.degradedCodes ?? ['degraded_page']) {
        diagnostics.push(diagnostic('warn', code, 'a page contained buckets that failed closed and were not stored'));
      }
    }
    if (!outcome.hasMore) {
      if (outcome.degraded === true) {
        return { status: 'partial', pages, diagnostics };
      }
      return { status: 'complete', pages, diagnostics };
    }
    const nextCursor = outcome.nextCursor;
    if (typeof nextCursor !== 'string' || nextCursor.length === 0) {
      diagnostics.push(diagnostic('error', 'pagination_missing_cursor', 'provider reported more pages without a cursor'));
      return { status: 'partial', pages, diagnostics };
    }
    if (seenCursors.has(nextCursor)) {
      diagnostics.push(diagnostic('error', 'pagination_repeated_cursor', 'provider repeated a pagination cursor'));
      return { status: 'partial', pages, diagnostics };
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  diagnostics.push(diagnostic('error', 'pagination_page_cap', 'provider pagination exceeded the page cap'));
  return { status: pages.length === 0 ? 'error' : 'partial', pages, diagnostics };
};
