/**
 * Pure mapping of the documented OpenAI Admin organization completions usage
 * JSON onto ProviderUsageRecord values.
 *
 * `GET /v1/organization/usage/completions` with `bucket_width=1d` grouped by
 * `model` and `service_tier` returns `data[].results[]`. Inclusive
 * `input_tokens` is stored separately as `providerInputTotal`; uncached input
 * is `input_uncached_tokens`. When uncached, cached, and cache-write counters
 * are all known, they must sum to `input_tokens`; disagreement keeps the
 * provider values and degrades. Project/user/API-key/batch dimensions are never
 * read. An empty `results` array is a valid complete bucket and emits no row.
 */

import { notProvided } from '../../domain/availability.ts';
import { addNonNegativeSafeIntegers } from '../../domain/integers.ts';
import { unixSecondsToUtcRfc3339 } from '../../domain/period.ts';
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

export const OPENAI_PROVIDER = 'OpenAI';
export const OPENAI_USAGE_SOURCE_ID = 'openai-org-usage';
export const OPENAI_USAGE_COLLECTOR_VERSION = '0.1.0';

export type OpenAiUsageMapResult =
  | { readonly status: 'ok'; readonly records: readonly ProviderUsageRecord[]; readonly degradedCodes: readonly string[] }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

const INTEGER_FIELDS = [
  'input_uncached_tokens',
  'input_cached_tokens',
  'input_cache_write_tokens',
  'output_tokens',
  'input_tokens',
  'num_model_requests',
] as const;

const mapResult = (
  entry: unknown,
  periodStart: string,
  periodEnd: string,
  observedAt: string,
): { readonly ok: true; readonly record: ProviderUsageRecord; readonly mismatch: boolean } | { readonly ok: false; readonly code: string } => {
  if (!isRecord(entry)) {
    return { ok: false, code: 'malformed_result' };
  }
  const model = readGroupedLabel(entry['model']);
  const serviceTier = readGroupedLabel(entry['service_tier']);
  if (!model.ok || !serviceTier.ok) {
    return { ok: false, code: 'result_missing_grouping' };
  }

  const counters: Record<(typeof INTEGER_FIELDS)[number], ReturnType<typeof readOptionalNonNegativeInteger>> = {
    input_uncached_tokens: readOptionalNonNegativeInteger(entry['input_uncached_tokens'], 'input_uncached_tokens'),
    input_cached_tokens: readOptionalNonNegativeInteger(entry['input_cached_tokens'], 'input_cached_tokens'),
    input_cache_write_tokens: readOptionalNonNegativeInteger(entry['input_cache_write_tokens'], 'input_cache_write_tokens'),
    output_tokens: readOptionalNonNegativeInteger(entry['output_tokens'], 'output_tokens'),
    input_tokens: readOptionalNonNegativeInteger(entry['input_tokens'], 'input_tokens'),
    num_model_requests: readOptionalNonNegativeInteger(entry['num_model_requests'], 'num_model_requests'),
  };
  for (const field of INTEGER_FIELDS) {
    if (counters[field].kind === 'invalid') {
      return { ok: false, code: 'invalid_counter' };
    }
  }

  let mismatch = false;
  if (
    counters.input_tokens.kind === 'known' &&
    counters.input_uncached_tokens.kind === 'known' &&
    counters.input_cached_tokens.kind === 'known' &&
    counters.input_cache_write_tokens.kind === 'known'
  ) {
    const uncachedAndCached = addNonNegativeSafeIntegers(
      counters.input_uncached_tokens.value,
      counters.input_cached_tokens.value,
    );
    if (!uncachedAndCached.ok) {
      mismatch = true;
    } else {
      const summed = addNonNegativeSafeIntegers(uncachedAndCached.value, counters.input_cache_write_tokens.value);
      if (!summed.ok || summed.value !== counters.input_tokens.value) {
        mismatch = true;
      }
    }
  }

  const record = withProviderUsageHash({
    sourceId: OPENAI_USAGE_SOURCE_ID,
    collectorId: OPENAI_USAGE_SOURCE_ID,
    provider: OPENAI_PROVIDER,
    account: notProvided<string>(),
    usageKind: 'model_tokens',
    periodStart,
    periodEnd,
    model: model.metric,
    serviceTier: serviceTier.metric,
    tokens: withSafeComputedTotal(
      tokenCounts({
        input: metricFromOptionalInteger(counters.input_uncached_tokens),
        cacheRead: metricFromOptionalInteger(counters.input_cached_tokens),
        cacheWrite: metricFromOptionalInteger(counters.input_cache_write_tokens),
        output: metricFromOptionalInteger(counters.output_tokens),
        reasoning: notProvided<number>(),
      }),
    ),
    providerInputTotal: metricFromOptionalInteger(counters.input_tokens),
    modelRequests: metricFromOptionalInteger(counters.num_model_requests),
    webSearchRequests: notProvided<number>(),
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt,
  });
  return { ok: true, record, mismatch };
};

export const mapOpenAiUsagePage = (payload: unknown, observedAt: string): OpenAiUsageMapResult => {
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
    const periodStart = unixSecondsToUtcRfc3339(bucket['start_time'] as number);
    const periodEnd = unixSecondsToUtcRfc3339(bucket['end_time'] as number);
    if (periodStart === undefined || periodEnd === undefined) {
      degradedCodes.push('bucket_missing_period');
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
      if (mapped.mismatch) {
        degradedCodes.push('provider_input_total_mismatch');
      }
      records.push(mapped.record);
    }
  }
  const deduped = dropDuplicateIdentities(records);
  if (deduped.duplicateCount > 0) {
    degradedCodes.push('duplicate_identity');
  }
  return { status: 'ok', records: deduped.records, degradedCodes };
};
