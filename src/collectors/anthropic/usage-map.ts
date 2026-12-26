/**
 * Pure mapping of the documented Anthropic Admin Messages usage-report JSON
 * onto ProviderUsageRecord values.
 *
 * `GET /v1/organizations/usage_report/messages` with `bucket_width=1d` grouped
 * by `model` and `service_tier` returns `data[].results[]`. Cache-creation TTL
 * counters are summed with checked non-negative safe-integer arithmetic.
 * Workspace/account/API-key/service-account/geo/context-window/speed dimensions
 * are never read. An empty `results` array is a valid complete bucket and emits
 * no row.
 */

import { notProvided } from '../../domain/availability.ts';
import { addNonNegativeSafeIntegers } from '../../domain/integers.ts';
import { rfc3339ToCanonicalUtc } from '../../domain/period.ts';
import { providerUsageNaturalKey, withProviderUsageHash } from '../../domain/records.ts';
import type { ProviderUsageRecord } from '../../domain/records.ts';
import { tokenCounts, withSafeComputedTotal } from '../../domain/tokens.ts';
import {
  dropDuplicateIdentities,
  isRecord,
  metricFromOptionalInteger,
  readGroupedLabel,
  readOptionalNonNegativeInteger,
} from '../provider-usage/map.ts';
import type { OptionalInteger } from '../provider-usage/map.ts';

export const ANTHROPIC_PROVIDER = 'Anthropic';
export const ANTHROPIC_USAGE_SOURCE_ID = 'anthropic-org-usage';
export const ANTHROPIC_USAGE_COLLECTOR_VERSION = '0.1.0';

export type AnthropicUsageMapResult =
  | { readonly status: 'ok'; readonly records: readonly ProviderUsageRecord[]; readonly degradedCodes: readonly string[] }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

const readCacheWrite = (entry: Record<string, unknown>): OptionalInteger | { readonly kind: 'overflow' } => {
  const cacheCreation = entry['cache_creation'];
  if (cacheCreation === undefined || cacheCreation === null) return { kind: 'missing' };
  if (!isRecord(cacheCreation)) return { kind: 'invalid' };
  const fiveMinute = readOptionalNonNegativeInteger(cacheCreation['ephemeral_5m_input_tokens'], 'ephemeral_5m_input_tokens');
  const oneHour = readOptionalNonNegativeInteger(cacheCreation['ephemeral_1h_input_tokens'], 'ephemeral_1h_input_tokens');
  if (fiveMinute.kind === 'invalid' || oneHour.kind === 'invalid') return { kind: 'invalid' };
  if (fiveMinute.kind === 'missing' && oneHour.kind === 'missing') return { kind: 'missing' };
  if (fiveMinute.kind === 'missing' || oneHour.kind === 'missing') return { kind: 'invalid' };
  const summed = addNonNegativeSafeIntegers(fiveMinute.value, oneHour.value);
  if (!summed.ok) return { kind: 'overflow' };
  return { kind: 'known', value: summed.value };
};

const mapResult = (
  entry: unknown,
  periodStart: string,
  periodEnd: string,
  observedAt: string,
): { readonly ok: true; readonly record: ProviderUsageRecord } | { readonly ok: false; readonly code: string } => {
  if (!isRecord(entry)) {
    return { ok: false, code: 'malformed_result' };
  }
  const model = readGroupedLabel(entry['model']);
  const serviceTier = readGroupedLabel(entry['service_tier']);
  if (!model.ok || !serviceTier.ok) {
    return { ok: false, code: 'result_missing_grouping' };
  }

  const uncached = readOptionalNonNegativeInteger(entry['uncached_input_tokens'], 'uncached_input_tokens');
  const cacheRead = readOptionalNonNegativeInteger(entry['cache_read_input_tokens'], 'cache_read_input_tokens');
  const output = readOptionalNonNegativeInteger(entry['output_tokens'], 'output_tokens');
  const cacheWrite = readCacheWrite(entry);
  if (uncached.kind === 'invalid' || cacheRead.kind === 'invalid' || output.kind === 'invalid' || cacheWrite.kind === 'invalid') {
    return { ok: false, code: 'invalid_counter' };
  }
  if (cacheWrite.kind === 'overflow') {
    return { ok: false, code: 'cache_write_overflow' };
  }

  let webSearch: OptionalInteger = { kind: 'missing' };
  const serverToolUse = entry['server_tool_use'];
  if (serverToolUse !== undefined && serverToolUse !== null) {
    if (!isRecord(serverToolUse)) {
      return { ok: false, code: 'invalid_counter' };
    }
    webSearch = readOptionalNonNegativeInteger(serverToolUse['web_search_requests'], 'web_search_requests');
    if (webSearch.kind === 'invalid') {
      return { ok: false, code: 'invalid_counter' };
    }
  }

  const record = withProviderUsageHash({
    sourceId: ANTHROPIC_USAGE_SOURCE_ID,
    collectorId: ANTHROPIC_USAGE_SOURCE_ID,
    provider: ANTHROPIC_PROVIDER,
    account: notProvided<string>(),
    usageKind: 'model_tokens',
    periodStart,
    periodEnd,
    model: model.metric,
    serviceTier: serviceTier.metric,
    tokens: withSafeComputedTotal(
      tokenCounts({
        input: metricFromOptionalInteger(uncached),
        cacheRead: metricFromOptionalInteger(cacheRead),
        cacheWrite: metricFromOptionalInteger(cacheWrite),
        output: metricFromOptionalInteger(output),
        reasoning: notProvided<number>(),
      }),
    ),
    providerInputTotal: notProvided<number>(),
    modelRequests: notProvided<number>(),
    webSearchRequests: metricFromOptionalInteger(webSearch),
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt,
  });
  return { ok: true, record };
};

export const mapAnthropicUsagePage = (payload: unknown, observedAt: string): AnthropicUsageMapResult => {
  if (!isRecord(payload)) {
    return { status: 'error', code: 'malformed_json', message: 'usage response was not an object' };
  }
  const data = payload['data'];
  if (data === undefined) {
    return { status: 'ok', records: [], degradedCodes: [] };
  }
  if (!Array.isArray(data)) {
    return { status: 'error', code: 'malformed_payload', message: 'usage data was not an array' };
  }
  const records: ProviderUsageRecord[] = [];
  const degradedCodes: string[] = [];
  const seen = new Set<string>();
  for (const bucket of data) {
    if (!isRecord(bucket)) {
      degradedCodes.push('malformed_bucket');
      continue;
    }
    const periodStart = rfc3339ToCanonicalUtc(bucket['starting_at']);
    const periodEnd = rfc3339ToCanonicalUtc(bucket['ending_at']);
    if (periodStart === undefined || periodEnd === undefined) {
      degradedCodes.push('bucket_bad_period');
      continue;
    }
    const results = bucket['results'];
    if (!Array.isArray(results)) {
      degradedCodes.push('bucket_missing_results');
      continue;
    }
    if (results.length === 0) {
      continue;
    }
    for (const entry of results) {
      const mapped = mapResult(entry, periodStart, periodEnd, observedAt);
      if (!mapped.ok) {
        degradedCodes.push(mapped.code);
        continue;
      }
      const key = providerUsageNaturalKey(mapped.record);
      if (seen.has(key)) {
        degradedCodes.push('duplicate_identity');
        continue;
      }
      seen.add(key);
      records.push(mapped.record);
    }
  }
  const deduped = dropDuplicateIdentities(records);
  if (deduped.duplicateCount > 0) {
    degradedCodes.push('duplicate_identity');
  }
  return { status: 'ok', records: deduped.records, degradedCodes };
};
