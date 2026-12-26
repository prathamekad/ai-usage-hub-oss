/**
 * Anthropic Admin organization cost-report client.
 *
 * Reads `GET https://api.anthropic.com/v1/organizations/cost_report` with
 * `bucket_width=1d`, a bounded reporting window, and no grouping, using the
 * shared bounded HTTPS client and the named-secret boundary.
 *
 * Credential rule: `ANTHROPIC_ADMIN_KEY` only. Ordinary Anthropic API keys,
 * Claude OAuth, Claude Code credentials, Hermes auth, and browser/session
 * state are never consulted. A missing admin key returns `unavailable` with
 * zero HTTP calls; offline mode returns `unavailable` with zero HTTP calls
 * even when the key is present.
 *
 * Completeness: this provider endpoint excludes Priority Tier costs. The
 * collector description and diagnostics state that exclusion so no caller can
 * present the rows as a complete Anthropic bill. This is a read-only
 * reporting endpoint; no inference, tool, or mutation endpoint is reachable.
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
import { ANTHROPIC_ADMIN_CREDENTIAL_NAME, anthropicAdminCredentialHeader } from '../../net/secrets.ts';
import { sanitizeProviderDiagnostic } from '../../net/sanitize.ts';
import { walkCostPages } from '../cost-report/pagination.ts';
import type { PageOutcome } from '../cost-report/pagination.ts';
import { mapAnthropicCostReportPage, ANTHROPIC_COSTS_COLLECTOR_VERSION, ANTHROPIC_COSTS_SOURCE_ID } from './map.ts';

export { ANTHROPIC_COSTS_COLLECTOR_VERSION };

export const ANTHROPIC_ADMIN_ORIGIN = 'https://api.anthropic.com';
export const ANTHROPIC_COST_REPORT_URL = `${ANTHROPIC_ADMIN_ORIGIN}/v1/organizations/cost_report`;
/** API version header required by the provider. */
export const ANTHROPIC_VERSION_HEADER = '2023-06-01';

/** Bounded reporting window: the trailing 7 daily buckets. */
export const ANTHROPIC_COSTS_DAYS = 7;
/** Bucket width documented by the provider; only `1d` is supported. */
export const ANTHROPIC_BUCKET_WIDTH = '1d';
/** Provider page limit bound (documented max 31 buckets per page). */
export const ANTHROPIC_PAGE_LIMIT = 31;
/** Hard cap on pagination hops. */
export const ANTHROPIC_MAX_PAGES = 8;

export const PRIORITY_TIER_EXCLUSION_NOTE = 'Priority Tier costs are excluded by this provider endpoint.';

const note = (level: Diagnostic['level'], code: string, message: string, extraSecrets: readonly string[] = []): Diagnostic =>
  diagnostic(level, code, sanitizeProviderDiagnostic(message, extraSecrets));

export const anthropicCostReportUrl = (startingAt: string, endingAt: string): string =>
  `${ANTHROPIC_COST_REPORT_URL}?starting_at=${encodeURIComponent(startingAt)}&ending_at=${encodeURIComponent(endingAt)}&bucket_width=${ANTHROPIC_BUCKET_WIDTH}&limit=${ANTHROPIC_PAGE_LIMIT}`;

const mapTransport = (result: Extract<BoundedHttpResult, { ok: false }>): PageOutcome<never> => ({
  kind: 'fail',
  severity: 'error',
  code: result.code,
  message: result.message,
}) as PageOutcome<never>;

export class AnthropicCostReportCollector implements BillingCollector {
  readonly kind = 'billing' as const;
  readonly id = ANTHROPIC_COSTS_SOURCE_ID;
  readonly description = `Anthropic API organization cost report from GET /v1/organizations/cost_report (ANTHROPIC_ADMIN_KEY only; ungrouped daily buckets; not a complete Anthropic bill: ${PRIORITY_TIER_EXCLUSION_NOTE})`;
  readonly version = ANTHROPIC_COSTS_COLLECTOR_VERSION;

  async collect(context: CollectorContext): Promise<CollectResult<BillingRecord>> {
    const lookup: LookupSecret | undefined = context.lookupSecret;
    const secret = lookup?.(ANTHROPIC_ADMIN_CREDENTIAL_NAME);
    if (secret === undefined) {
      return collectResult('unavailable', [], [note('info', 'missing_credential', 'Anthropic admin credential is not configured')]);
    }
    if (context.offline === true) {
      return collectResult('unavailable', [], [note('info', 'offline', 'Anthropic requests are skipped while offline')]);
    }
    const http: BoundedHttpRequestFn | undefined = context.httpRequest;
    if (!http) {
      return collectResult('error', [], [note('error', 'http_not_configured', 'Anthropic collector has no HTTP transport', [secret])]);
    }

    const endMs = Date.now();
    const startMs = endMs - ANTHROPIC_COSTS_DAYS * 24 * 60 * 60 * 1000;
    const url = anthropicCostReportUrl(new Date(startMs).toISOString(), new Date(endMs).toISOString());

    const walk = await walkCostPages<BillingRecord>({
      maxPages: ANTHROPIC_MAX_PAGES,
      sanitize: (message) => sanitizeProviderDiagnostic(message, [secret]),
      fetchPage: async (cursor): Promise<PageOutcome<BillingRecord>> => {
        const pageUrl = cursor === undefined ? url : `${url}&page=${encodeURIComponent(cursor)}`;
        const result = await http({
          method: 'GET',
          url: pageUrl,
          headerPairs: [anthropicAdminCredentialHeader(secret), ['anthropic-version', ANTHROPIC_VERSION_HEADER]],
        });
        if (!result.ok) {
          return mapTransport(result);
        }
        if (result.status === 401 || result.status === 403) {
          return {
            kind: 'fail',
            severity: 'unavailable',
            code: result.status === 401 ? 'unauthorized' : 'forbidden',
            message: 'Anthropic admin credential was rejected',
          };
        }
        if (result.status === 429 || result.status >= 500) {
          return {
            kind: 'fail',
            severity: 'error',
            code: 'transient_error',
            message: `Anthropic cost report request failed with HTTP ${result.status}`,
          };
        }
        if (result.status !== 200) {
          return {
            kind: 'fail',
            severity: 'error',
            code: 'http_error',
            message: `Anthropic cost report request failed with HTTP ${result.status}`,
          };
        }
        let payload: unknown;
        try {
          payload = JSON.parse(result.bodyText) as unknown;
        } catch {
          return { kind: 'fail', severity: 'error', code: 'malformed_json', message: 'Anthropic cost report response was not valid JSON' };
        }
        const mapped = mapAnthropicCostReportPage(payload, new Date().toISOString());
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
