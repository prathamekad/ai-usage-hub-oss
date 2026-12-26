/**
 * Mapping between provider-usage records and provider_usage_observations.
 *
 * Independent of usage_observations and billing_records. Availability states
 * survive the round trip. Known zero is stored as 0 with state 'known';
 * non-known metrics store NULL. Storage independently rejects known values
 * that are not non-negative safe integers. Raw payloads, credentials, cursors
 * and forbidden provider identifiers never cross this boundary.
 */

import type { Metric } from '../domain/availability.ts';
import { known } from '../domain/availability.ts';
import type { Availability } from '../domain/availability.ts';
import { assertNonNegativeSafeInteger } from '../domain/integers.ts';
import { providerUsageNaturalKey } from '../domain/records.ts';
import type { ProviderUsageKind, ProviderUsageRecord } from '../domain/records.ts';
import { tokenCounts } from '../domain/tokens.ts';
import type { SqlValue } from './rows.ts';

export interface StoredProviderUsageRecord extends ProviderUsageRecord {
  readonly id: number;
  readonly naturalKey: string;
  readonly ingestedAt: string;
  readonly updatedAt: string;
}

const textToColumns = (metric: Metric<string>): { value: SqlValue; state: Availability } => ({
  value: metric.state === 'known' ? metric.value : null,
  state: metric.state,
});

const numberToColumns = (metric: Metric<number>, field: string): { value: SqlValue; state: Availability } => ({
  value: metric.state === 'known' ? assertNonNegativeSafeInteger(metric.value, field) : null,
  state: metric.state,
});

const metricFromRow = (value: unknown, state: unknown): Metric<number> => {
  const availability = (typeof state === 'string' ? state : 'unknown') as Availability;
  if (availability === 'known' && typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return known(value);
  }
  return { state: availability === 'known' ? 'unknown' : availability } as Metric<number>;
};

const textMetricFromRow = (value: unknown, state: unknown): Metric<string> => {
  const availability = (typeof state === 'string' ? state : 'unknown') as Availability;
  if (availability === 'known' && typeof value === 'string') return known(value);
  return { state: availability === 'known' ? 'unknown' : availability } as Metric<string>;
};

const col = (row: Record<string, unknown>, name: string): unknown => row[name];
const stringOr = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);

export const providerUsageToParams = (record: ProviderUsageRecord, now: string): Record<string, SqlValue> => {
  const account = textToColumns(record.account);
  const model = textToColumns(record.model);
  const serviceTier = textToColumns(record.serviceTier);
  const input = numberToColumns(record.tokens.input, 'input_tokens');
  const output = numberToColumns(record.tokens.output, 'output_tokens');
  const reasoning = numberToColumns(record.tokens.reasoning, 'reasoning_tokens');
  const cacheRead = numberToColumns(record.tokens.cacheRead, 'cache_read_tokens');
  const cacheWrite = numberToColumns(record.tokens.cacheWrite, 'cache_write_tokens');
  const total = numberToColumns(record.tokens.total, 'total_tokens');
  const providerInputTotal = numberToColumns(record.providerInputTotal, 'provider_input_total_tokens');
  const modelRequests = numberToColumns(record.modelRequests, 'model_requests');
  const webSearchRequests = numberToColumns(record.webSearchRequests, 'web_search_requests');
  return {
    natural_key: providerUsageNaturalKey(record),
    source_id: record.sourceId,
    collector: record.collectorId,
    provider: record.provider,
    account: account.value,
    account_state: account.state,
    usage_kind: record.usageKind,
    period_start: record.periodStart,
    period_end: record.periodEnd,
    model: model.value,
    model_state: model.state,
    service_tier: serviceTier.value,
    service_tier_state: serviceTier.state,
    input_tokens: input.value,
    input_state: input.state,
    output_tokens: output.value,
    output_state: output.state,
    reasoning_tokens: reasoning.value,
    reasoning_state: reasoning.state,
    cache_read_tokens: cacheRead.value,
    cache_read_state: cacheRead.state,
    cache_write_tokens: cacheWrite.value,
    cache_write_state: cacheWrite.state,
    total_tokens: total.value,
    total_state: total.state,
    provider_input_total_tokens: providerInputTotal.value,
    provider_input_total_state: providerInputTotal.state,
    model_requests: modelRequests.value,
    model_requests_state: modelRequests.state,
    web_search_requests: webSearchRequests.value,
    web_search_requests_state: webSearchRequests.state,
    provenance: record.provenance,
    confidence: record.confidence,
    observed_at: record.observedAt,
    raw_hash: record.rawHash,
    ingested_at: now,
    updated_at: now,
  };
};

export const PROVIDER_USAGE_INSERT_COLUMNS: readonly string[] = Object.keys(
  providerUsageToParams(
    {
      sourceId: 'x',
      collectorId: 'x',
      provider: 'x',
      account: known('x'),
      usageKind: 'model_tokens',
      periodStart: '1970-01-01T00:00:00.000Z',
      periodEnd: '1970-01-02T00:00:00.000Z',
      model: known('x'),
      serviceTier: known('x'),
      tokens: tokenCounts({
        input: known(0),
        output: known(0),
        reasoning: known(0),
        cacheRead: known(0),
        cacheWrite: known(0),
        total: known(0),
      }),
      providerInputTotal: known(0),
      modelRequests: known(0),
      webSearchRequests: known(0),
      provenance: 'provider_reported',
      confidence: 'high',
      observedAt: '1970-01-01T00:00:00.000Z',
      rawHash: 'x',
    },
    'now',
  ),
);

export const rowToProviderUsageRecord = (row: Record<string, unknown>): StoredProviderUsageRecord => ({
  id: Number(col(row, 'id')),
  naturalKey: String(col(row, 'natural_key')),
  sourceId: stringOr(col(row, 'source_id'), ''),
  collectorId: stringOr(col(row, 'collector'), ''),
  provider: stringOr(col(row, 'provider'), ''),
  account: textMetricFromRow(col(row, 'account'), col(row, 'account_state')),
  usageKind: (stringOr(col(row, 'usage_kind'), 'model_tokens') === 'model_tokens'
    ? 'model_tokens'
    : 'model_tokens') as ProviderUsageKind,
  periodStart: stringOr(col(row, 'period_start'), ''),
  periodEnd: stringOr(col(row, 'period_end'), ''),
  model: textMetricFromRow(col(row, 'model'), col(row, 'model_state')),
  serviceTier: textMetricFromRow(col(row, 'service_tier'), col(row, 'service_tier_state')),
  tokens: tokenCounts({
    input: metricFromRow(col(row, 'input_tokens'), col(row, 'input_state')),
    output: metricFromRow(col(row, 'output_tokens'), col(row, 'output_state')),
    reasoning: metricFromRow(col(row, 'reasoning_tokens'), col(row, 'reasoning_state')),
    cacheRead: metricFromRow(col(row, 'cache_read_tokens'), col(row, 'cache_read_state')),
    cacheWrite: metricFromRow(col(row, 'cache_write_tokens'), col(row, 'cache_write_state')),
    total: metricFromRow(col(row, 'total_tokens'), col(row, 'total_state')),
  }),
  providerInputTotal: metricFromRow(col(row, 'provider_input_total_tokens'), col(row, 'provider_input_total_state')),
  modelRequests: metricFromRow(col(row, 'model_requests'), col(row, 'model_requests_state')),
  webSearchRequests: metricFromRow(col(row, 'web_search_requests'), col(row, 'web_search_requests_state')),
  provenance: stringOr(col(row, 'provenance'), 'provider_reported') as ProviderUsageRecord['provenance'],
  confidence: (stringOr(col(row, 'confidence'), 'high') === 'high' ? 'high' : 'high') as ProviderUsageRecord['confidence'],
  observedAt: stringOr(col(row, 'observed_at'), ''),
  rawHash: stringOr(col(row, 'raw_hash'), ''),
  ingestedAt: stringOr(col(row, 'ingested_at'), ''),
  updatedAt: stringOr(col(row, 'updated_at'), ''),
});
