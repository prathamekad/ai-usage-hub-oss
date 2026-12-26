/**
 * Anthropic Admin organization Messages usage-report client.
 *
 * Reads `GET https://api.anthropic.com/v1/organizations/usage_report/messages`
 * with `bucket_width=1d`, grouping by model and service tier only, a seven
 * complete UTC-day window ending at the current UTC midnight, using the shared
 * bounded HTTPS client and the named-secret boundary.
 *
 * Credential rule: `ANTHROPIC_ADMIN_KEY` only. Ordinary Anthropic inference
 * credentials, Claude OAuth, Claude Code credentials, Hermes auth, and
 * browser/session state are never consulted. A missing admin key returns
 * `unavailable` with zero HTTP calls; offline mode returns `unavailable` with
 * zero HTTP calls even when the key is present.
 *
 * This is a read-only reporting endpoint. No inference, tool, or mutation
 * endpoint is reachable from this client. Results are not additive to local
 * agent history.
 */

import type {
  BoundedHttpRequestFn,
  BoundedHttpResult,
  CollectResult,
  CollectorContext,
  Diagnostic,
  LookupSecret,
  ProviderUsageCollector,
} from '../types.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { ProviderUsageRecord } from '../../domain/records.ts';
import { canonicalUtcRfc3339, completeUtcDaysWindow } from '../../domain/period.ts';
import { ANTHROPIC_ADMIN_CREDENTIAL_NAME, anthropicAdminCredentialHeader } from '../../net/secrets.ts';
import { sanitizeProviderDiagnostic } from '../../net/sanitize.ts';
import { anthropicUsageGroupByQuery } from '../provider-usage/grouping.ts';
import { walkProviderUsagePages } from '../provider-usage/pagination.ts';
import type { PageOutcome } from '../provider-usage/pagination.ts';
import { dropDuplicateIdentities } from '../provider-usage/map.ts';
import { mapAnthropicUsagePage, ANTHROPIC_USAGE_COLLECTOR_VERSION, ANTHROPIC_USAGE_SOURCE_ID } from './usage-map.ts';

export { ANTHROPIC_USAGE_COLLECTOR_VERSION, ANTHROPIC_USAGE_SOURCE_ID };

export const ANTHROPIC_ADMIN_ORIGIN = 'https://api.anthropic.com';
export const ANTHROPIC_USAGE_URL = `${ANTHROPIC_ADMIN_ORIGIN}/v1/organizations/usage_report/messages`;
export const ANTHROPIC_VERSION_HEADER = '2023-06-01';

export const ANTHROPIC_USAGE_DAYS = 7;
export const ANTHROPIC_USAGE_BUCKET_WIDTH = '1d';
export const ANTHROPIC_USAGE_PAGE_LIMIT = 31;
export const ANTHROPIC_USAGE_MAX_PAGES = 8;

const note = (level: Diagnostic['level'], code: string, message: string, extraSecrets: readonly string[] = []): Diagnostic =>
  diagnostic(level, code, sanitizeProviderDiagnostic(message, extraSecrets));

export const anthropicUsageUrl = (startingAt: string, endingAt: string): string =>
  `${ANTHROPIC_USAGE_URL}?starting_at=${encodeURIComponent(startingAt)}&ending_at=${encodeURIComponent(endingAt)}&bucket_width=${ANTHROPIC_USAGE_BUCKET_WIDTH}&limit=${ANTHROPIC_USAGE_PAGE_LIMIT}&${anthropicUsageGroupByQuery()}`;

const mapTransport = (result: Extract<BoundedHttpResult, { ok: false }>): PageOutcome<never> => ({
  kind: 'fail',
  severity: 'error',
  code: result.code,
  message: result.message,
}) as PageOutcome<never>;

export class AnthropicUsageCollector implements ProviderUsageCollector {
  readonly kind = 'provider_usage' as const;
  readonly id = ANTHROPIC_USAGE_SOURCE_ID;
  readonly description =
    'Anthropic API organization Messages usage from GET /v1/organizations/usage_report/messages (ANTHROPIC_ADMIN_KEY only; grouped by model and service tier; provider-reported, not additive to local agent history).';
  readonly version = ANTHROPIC_USAGE_COLLECTOR_VERSION;

  async collect(context: CollectorContext): Promise<CollectResult<ProviderUsageRecord>> {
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

    const window = completeUtcDaysWindow(new Date(), ANTHROPIC_USAGE_DAYS);
    const url = anthropicUsageUrl(canonicalUtcRfc3339(window.start), canonicalUtcRfc3339(window.end));

    const walk = await walkProviderUsagePages<ProviderUsageRecord>({
      maxPages: ANTHROPIC_USAGE_MAX_PAGES,
      sanitize: (message) => sanitizeProviderDiagnostic(message, [secret]),
      fetchPage: async (cursor): Promise<PageOutcome<ProviderUsageRecord>> => {
        const pageUrl = cursor === undefined ? url : `${url}&page=${encodeURIComponent(cursor)}`;
        const result = await http({
          method: 'GET',
          url: pageUrl,
          headerPairs: [anthropicAdminCredentialHeader(secret), ['anthropic-version', ANTHROPIC_VERSION_HEADER]],
        });
        if (!result.ok) {
          return mapTransport(result);
        }
        if (result.truncated) {
          return { kind: 'fail', severity: 'error', code: 'oversized_response', message: 'Anthropic usage response exceeded the byte cap' };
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
            message: `Anthropic usage request failed with HTTP ${result.status}`,
          };
        }
        if (result.status !== 200) {
          return {
            kind: 'fail',
            severity: 'error',
            code: 'http_error',
            message: `Anthropic usage request failed with HTTP ${result.status}`,
          };
        }
        let payload: unknown;
        try {
          payload = JSON.parse(result.bodyText) as unknown;
        } catch {
          return { kind: 'fail', severity: 'error', code: 'malformed_json', message: 'Anthropic usage response was not valid JSON' };
        }
        const mapped = mapAnthropicUsagePage(payload, new Date().toISOString());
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
          ...(mapped.degradedCodes.length > 0 ? { degraded: true, degradedCodes: mapped.degradedCodes } : {}),
        };
      },
    });

    const flattened = walk.pages.reduce<ProviderUsageRecord[]>((all, page) => [...all, ...page], []);
    const deduped = dropDuplicateIdentities(flattened);
    const diagnostics =
      deduped.duplicateCount > 0
        ? [...walk.diagnostics, note('warn', 'duplicate_identity', 'provider response contained duplicate model/tier identities')]
        : walk.diagnostics;
    const records = deduped.records;

    switch (walk.status) {
      case 'unavailable':
        return collectResult('unavailable', [], diagnostics);
      case 'error':
        return collectResult('error', [], diagnostics);
      case 'partial':
        if (records.length === 0 && diagnostics.some((entry) => entry.code !== 'pagination_missing_cursor' && entry.level === 'warn')) {
          return collectResult('error', [], diagnostics);
        }
        return collectResult('partial', records, diagnostics);
      case 'complete': {
        if (deduped.duplicateCount > 0) {
          return collectResult(records.length === 0 ? 'error' : 'partial', records, diagnostics);
        }
        if (records.length === 0) return collectResult('empty', [], diagnostics);
        return collectResult('ok', records, diagnostics);
      }
    }
  }
}
