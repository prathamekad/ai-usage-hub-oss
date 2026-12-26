/**
 * OpenAI Admin organization cost-report client.
 *
 * Reads `GET https://api.openai.com/v1/organization/costs` with
 * `bucket_width=1d`, a bounded reporting window, and no grouping, using the
 * shared bounded HTTPS client and the named-secret boundary.
 *
 * Credential rule: `OPENAI_ADMIN_KEY` only. The standard OpenAI inference
 * key, ChatGPT/Codex OAuth, Hermes auth, browser state, and CLI credential
 * stores are never consulted. A missing admin key returns
 * `unavailable` with zero HTTP calls; offline mode returns `unavailable` with
 * zero HTTP calls even when the key is present.
 *
 * This is a read-only reporting endpoint. No inference, tool, or mutation
 * endpoint is reachable from this client.
 */

import type {
  BoundedHttpRequestFn,
  BoundedHttpResult,
  BillingCollector,
  CollectResult,
  CollectorContext,
  Diagnostic,
  LookupSecret,
} from '../types.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { BillingRecord } from '../../domain/records.ts';
import { bearerCredentialHeader, OPENAI_ADMIN_CREDENTIAL_NAME } from '../../net/secrets.ts';
import { sanitizeProviderDiagnostic } from '../../net/sanitize.ts';
import { walkCostPages } from '../cost-report/pagination.ts';
import type { PageOutcome } from '../cost-report/pagination.ts';
import { mapOpenAiCostsPage, OPENAI_COSTS_COLLECTOR_VERSION, OPENAI_COSTS_SOURCE_ID } from './map.ts';

export { OPENAI_COSTS_COLLECTOR_VERSION };

export const OPENAI_ADMIN_ORIGIN = 'https://api.openai.com';
export const OPENAI_COSTS_URL = `${OPENAI_ADMIN_ORIGIN}/v1/organization/costs`;

/** Bounded reporting window: the trailing 7 daily buckets. */
export const OPENAI_COSTS_DAYS = 7;
/** Bucket width documented by the provider; only `1d` is supported. */
export const OPENAI_BUCKET_WIDTH = '1d';
/** Provider page limit bound (documented max 180 buckets per page). */
export const OPENAI_PAGE_LIMIT = 31;
/** Hard cap on pagination hops. */
export const OPENAI_MAX_PAGES = 8;

const note = (level: Diagnostic['level'], code: string, message: string, extraSecrets: readonly string[] = []): Diagnostic =>
  diagnostic(level, code, sanitizeProviderDiagnostic(message, extraSecrets));

export const openAiCostsUrl = (startSeconds: number, endSeconds: number): string =>
  `${OPENAI_COSTS_URL}?start_time=${startSeconds}&end_time=${endSeconds}&bucket_width=${OPENAI_BUCKET_WIDTH}&limit=${OPENAI_PAGE_LIMIT}`;

const mapTransport = (result: Extract<BoundedHttpResult, { ok: false }>): PageOutcome<never> => ({
  kind: 'fail',
  severity: 'error',
  code: result.code,
  message: result.message,
}) as PageOutcome<never>;

export class OpenAiCostsCollector implements BillingCollector {
  readonly kind = 'billing' as const;
  readonly id = OPENAI_COSTS_SOURCE_ID;
  readonly description =
    'OpenAI API organization daily costs from GET /v1/organization/costs (OPENAI_ADMIN_KEY only; ungrouped daily buckets; provider cost report, not ChatGPT consumer usage and not a finalized invoice).';
  readonly version = OPENAI_COSTS_COLLECTOR_VERSION;

  async collect(context: CollectorContext): Promise<CollectResult<BillingRecord>> {
    const lookup: LookupSecret | undefined = context.lookupSecret;
    const secret = lookup?.(OPENAI_ADMIN_CREDENTIAL_NAME);
    if (secret === undefined) {
      return collectResult('unavailable', [], [note('info', 'missing_credential', 'OpenAI admin credential is not configured')]);
    }
    if (context.offline === true) {
      return collectResult('unavailable', [], [note('info', 'offline', 'OpenAI requests are skipped while offline')]);
    }
    const http: BoundedHttpRequestFn | undefined = context.httpRequest;
    if (!http) {
      return collectResult('error', [], [note('error', 'http_not_configured', 'OpenAI collector has no HTTP transport', [secret])]);
    }

    const endMs = Date.now();
    const startMs = endMs - OPENAI_COSTS_DAYS * 24 * 60 * 60 * 1000;
    const url = openAiCostsUrl(Math.floor(startMs / 1000), Math.floor(endMs / 1000));

    const walk = await walkCostPages<BillingRecord>({
      maxPages: OPENAI_MAX_PAGES,
      sanitize: (message) => sanitizeProviderDiagnostic(message, [secret]),
      fetchPage: async (cursor): Promise<PageOutcome<BillingRecord>> => {
        const pageUrl = cursor === undefined ? url : `${url}&page=${encodeURIComponent(cursor)}`;
        const result = await http({
          method: 'GET',
          url: pageUrl,
          headerPairs: [bearerCredentialHeader(secret)],
        });
        if (!result.ok) {
          return mapTransport(result);
        }
        if (result.status === 401 || result.status === 403) {
          return {
            kind: 'fail',
            severity: 'unavailable',
            code: result.status === 401 ? 'unauthorized' : 'forbidden',
            message: 'OpenAI admin credential was rejected',
          };
        }
        if (result.status === 429 || result.status >= 500) {
          return {
            kind: 'fail',
            severity: 'error',
            code: 'transient_error',
            message: `OpenAI costs request failed with HTTP ${result.status}`,
          };
        }
        if (result.status !== 200) {
          return {
            kind: 'fail',
            severity: 'error',
            code: 'http_error',
            message: `OpenAI costs request failed with HTTP ${result.status}`,
          };
        }
        let payload: unknown;
        try {
          payload = JSON.parse(result.bodyText) as unknown;
        } catch {
          return { kind: 'fail', severity: 'error', code: 'malformed_json', message: 'OpenAI costs response was not valid JSON' };
        }
        const mapped = mapOpenAiCostsPage(payload, new Date().toISOString());
        if (mapped.status === 'error') {
          return { kind: 'fail', severity: 'error', code: mapped.code, message: mapped.message };
        }
        const envelope = payload as Record<string, unknown>;
        const hasMore = envelope['has_more'] === true;
        const nextPage = envelope['next_page'];
        return {
          kind: 'page',
          payload: mapped.records,
          hasMore,
          ...(hasMore && typeof nextPage === 'string' ? { nextCursor: nextPage } : {}),
          ...(mapped.skipped.length > 0 ? { degraded: true, degradedCodes: mapped.skipped } : {}),
        };
      },
    });

    const records = walk.pages.reduce<BillingRecord[]>((all, page) => [...all, ...page], []);
    switch (walk.status) {
      case 'unavailable':
        return collectResult('unavailable', [], walk.diagnostics);
      case 'error':
        return collectResult('error', [], walk.diagnostics);
      case 'partial':
        // Degraded buckets or later-page failures: honest incompleteness.
        // Hard failures before any page produce walker status 'error'.
        return collectResult('partial', records, walk.diagnostics);
      case 'complete': {
        if (records.length === 0) return collectResult('empty', [], walk.diagnostics);
        return collectResult('ok', records, walk.diagnostics);
      }
    }
  }
}
