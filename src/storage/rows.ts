/**
 * Mapping between domain records and the `usage_observations` table.
 *
 * The mapping is lossless in both directions for the fields the product cares
 * about, including availability states and provenance. Nothing about prompt
 * content or raw payloads crosses this boundary.
 */

import type { Metric } from '../domain/availability.ts';
import { known, notApplicable, notProvided, unknown } from '../domain/availability.ts';
import type { Availability } from '../domain/availability.ts';
import type { Confidence, Provenance } from '../domain/provenance.ts';
import { money, unpricedUsd } from '../domain/cost.ts';
import type { CostValue } from '../domain/cost.ts';
import { naturalKey } from '../domain/records.ts';
import type { ProjectIdentity, UsageRecord } from '../domain/records.ts';
import type { Grain } from '../domain/grain.ts';
import { tokenCounts } from '../domain/tokens.ts';
import type { TokenCounts } from '../domain/tokens.ts';

export type SqlValue = string | number | null;

export interface StoredObservation {
  readonly id: number;
  readonly naturalKey: string;
  readonly sourceId: string;
  readonly collector: string;
  readonly collectorPriority: number;
  readonly agent: string;
  readonly provider: Metric<string>;
  readonly channel: Metric<string>;
  readonly model: Metric<string>;
  readonly account: Metric<string>;
  readonly grain: Grain;
  readonly periodKey: string;
  readonly sessionId: Metric<string>;
  readonly project: ProjectIdentity | null;
  readonly tokens: TokenCounts;
  readonly actualCost: CostValue | null;
  readonly estimatedCost: CostValue | null;
  readonly provenance: Provenance;
  readonly confidence: Confidence;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly recordedAt: string;
  readonly rawHash: string;
  readonly ingestedAt: string;
  readonly updatedAt: string;
}

const metricToColumns = (prefix: string, metric: Metric<number>): { value: SqlValue; state: Availability } => ({
  value: metric.state === 'known' ? metric.value : null,
  state: metric.state,
});

const metricFromRow = (value: unknown, state: unknown): Metric<number> => {
  const availability = (typeof state === 'string' ? state : 'unknown') as Availability;
  if (availability === 'known' && typeof value === 'number') return known(value);
  return { state: availability === 'known' ? 'unknown' : availability } as Metric<number>;
};

const textMetricFromRow = (value: unknown, state: unknown): Metric<string> => {
  const availability = (typeof state === 'string' ? state : 'unknown') as Availability;
  if (availability === 'known' && typeof value === 'string') return known(value);
  return { state: availability === 'known' ? 'unknown' : availability } as Metric<string>;
};

const costToColumns = (cost: CostValue | null, prefix: string): Record<string, SqlValue> => {
  if (!cost) {
    return {
      [`${prefix}_usd`]: null,
      [`${prefix}_state`]: 'not_provided',
      [`${prefix}_provenance`]: 'unknown',
      [`${prefix}_confidence`]: 'unknown',
      [`${prefix}_note`]: null,
    };
  }
  return {
    [`${prefix}_usd`]: cost.amount.state === 'known' ? cost.amount.value : null,
    [`${prefix}_state`]: cost.amount.state,
    [`${prefix}_provenance`]: cost.provenance,
    [`${prefix}_confidence`]: cost.confidence,
    [`${prefix}_note`]: cost.note ?? null,
  };
};

const costFromRow = (
  amount: unknown,
  state: unknown,
  provenance: unknown,
  confidence: unknown,
  note: unknown,
  currency: unknown,
  kind: 'actual' | 'estimated',
): CostValue | null => {
  if (state === 'not_provided' && amount === null && provenance === 'unknown') return null;
  const availability = (typeof state === 'string' ? state : 'unknown') as Availability;
  const prov = (typeof provenance === 'string' ? provenance : 'unknown') as Provenance;
  const conf = (typeof confidence === 'string' ? confidence : 'unknown') as Confidence;
  // The `*_usd` column names predate non-USD units; the row's currency says what the amount is.
  const options: { currency?: string; note?: string } = {
    ...(typeof currency === 'string' && currency.length > 0 ? { currency } : {}),
    ...(typeof note === 'string' ? { note } : {}),
  };
  if (availability === 'known' && typeof amount === 'number') {
    return money(kind, known(amount), prov, conf, options);
  }
  return money(kind, unknown<number>(), prov, conf, options);
};

/** Converts a normalized record into a parameter map for INSERT/UPDATE. */
export const recordToParams = (record: UsageRecord, now: string): Record<string, SqlValue> => {
  const params: Record<string, SqlValue> = {
    natural_key: naturalKey(record),
    source_id: record.sourceId,
    collector: record.collectorId,
    collector_priority: record.collectorPriority,
    agent: record.agent,
    grain: record.grain,
    period_key: record.periodKey,
    project_id: record.project?.projectId ?? null,
    project_label: record.project?.label ?? null,
    project_basis: record.project?.basis ?? null,
    tokens_provenance: record.provenance,
    tokens_confidence: record.confidence,
    currency: record.actualCost?.currency ?? record.estimatedCost?.currency ?? 'USD',
    started_at: record.timestamps.startedAt ?? null,
    ended_at: record.timestamps.endedAt ?? null,
    recorded_at: record.timestamps.recordedAt,
    raw_hash: record.rawHash,
    ingested_at: now,
    updated_at: now,
  };

  const textMetrics: ReadonlyArray<[string, string, Metric<string>]> = [
    ['provider', 'provider_state', record.provider],
    ['channel', 'channel_state', record.channel],
    ['model', 'model_state', record.model],
    ['account', 'account_state', record.account],
    ['session_id', 'session_state', record.sessionId],
  ];
  for (const [key, stateKey, metric] of textMetrics) {
    params[key] = metric.state === 'known' ? metric.value : null;
    params[stateKey] = metric.state;
  }

  const tokenMetrics: ReadonlyArray<[string, string, Metric<number>]> = [
    ['input_tokens', 'input_state', record.tokens.input],
    ['output_tokens', 'output_state', record.tokens.output],
    ['reasoning_tokens', 'reasoning_state', record.tokens.reasoning],
    ['cache_read_tokens', 'cache_read_state', record.tokens.cacheRead],
    ['cache_write_tokens', 'cache_write_state', record.tokens.cacheWrite],
    ['total_tokens', 'total_state', record.tokens.total],
  ];
  for (const [key, stateKey, metric] of tokenMetrics) {
    const { value, state } = metricToColumns(key, metric);
    params[key] = value;
    params[stateKey] = state;
  }

  Object.assign(params, costToColumns(record.actualCost, 'actual_cost'));
  Object.assign(params, costToColumns(record.estimatedCost, 'estimated_cost'));
  return params;
};

export const INSERT_COLUMNS: readonly string[] = Object.keys(
  recordToParams(
    {
      sourceId: 'x',
      collectorId: 'x',
      collectorPriority: 1,
      agent: 'x',
      provider: unknown<string>(),
      channel: notProvided<string>(),
      model: notApplicable<string>(),
      account: notProvided<string>(),
      grain: 'daily',
      periodKey: '2026-01-01',
      sessionId: notProvided<string>(),
      project: null,
      tokens: tokenCounts({}),
      actualCost: null,
      estimatedCost: null,
      provenance: 'unknown',
      confidence: 'unknown',
      timestamps: { recordedAt: '1970-01-01T00:00:00.000Z' },
      rawHash: 'x',
    },
    'now',
  ),
);

const col = (row: Record<string, unknown>, name: string): unknown => row[name];

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** Converts a database row into a StoredObservation. */
export const rowToObservation = (row: Record<string, unknown>): StoredObservation => {
  const projectId = stringOrNull(col(row, 'project_id'));
  const project: ProjectIdentity | null =
    projectId && typeof col(row, 'project_label') === 'string'
      ? {
          projectId,
          label: col(row, 'project_label') as string,
          basis: (stringOrNull(col(row, 'project_basis')) ?? 'working_directory') as ProjectIdentity['basis'],
        }
      : null;

  return {
    id: Number(col(row, 'id')),
    naturalKey: String(col(row, 'natural_key')),
    sourceId: String(col(row, 'source_id')),
    collector: String(col(row, 'collector')),
    collectorPriority: Number(col(row, 'collector_priority')),
    agent: String(col(row, 'agent')),
    provider: textMetricFromRow(col(row, 'provider'), col(row, 'provider_state')),
    channel: textMetricFromRow(col(row, 'channel'), col(row, 'channel_state')),
    model: textMetricFromRow(col(row, 'model'), col(row, 'model_state')),
    account: textMetricFromRow(col(row, 'account'), col(row, 'account_state')),
    grain: String(col(row, 'grain')) as Grain,
    periodKey: String(col(row, 'period_key')),
    sessionId: textMetricFromRow(col(row, 'session_id'), col(row, 'session_state')),
    project,
    tokens: tokenCounts({
      input: metricFromRow(col(row, 'input_tokens'), col(row, 'input_state')),
      output: metricFromRow(col(row, 'output_tokens'), col(row, 'output_state')),
      reasoning: metricFromRow(col(row, 'reasoning_tokens'), col(row, 'reasoning_state')),
      cacheRead: metricFromRow(col(row, 'cache_read_tokens'), col(row, 'cache_read_state')),
      cacheWrite: metricFromRow(col(row, 'cache_write_tokens'), col(row, 'cache_write_state')),
      total: metricFromRow(col(row, 'total_tokens'), col(row, 'total_state')),
    }),
    actualCost: costFromRow(
      col(row, 'actual_cost_usd'),
      col(row, 'actual_cost_state'),
      col(row, 'actual_cost_provenance'),
      col(row, 'actual_cost_confidence'),
      col(row, 'actual_cost_note'),
      col(row, 'currency'),
      'actual',
    ),
    estimatedCost: costFromRow(
      col(row, 'estimated_cost_usd'),
      col(row, 'estimated_cost_state'),
      col(row, 'estimated_cost_provenance'),
      col(row, 'estimated_cost_confidence'),
      col(row, 'estimated_cost_note'),
      col(row, 'currency'),
      'estimated',
    ),
    provenance: (stringOrNull(col(row, 'tokens_provenance')) ?? 'unknown') as Provenance,
    confidence: (stringOrNull(col(row, 'tokens_confidence')) ?? 'unknown') as Confidence,
    startedAt: stringOrNull(col(row, 'started_at')),
    endedAt: stringOrNull(col(row, 'ended_at')),
    recordedAt: String(col(row, 'recorded_at')),
    rawHash: String(col(row, 'raw_hash')),
    ingestedAt: String(col(row, 'ingested_at')),
    updatedAt: String(col(row, 'updated_at')),
  };
};

/** A cost value that is unknown because the source could not price the usage. */
export const unpricedCost = (): CostValue => unpricedUsd('estimated', 'estimated', 'missing_pricing');
