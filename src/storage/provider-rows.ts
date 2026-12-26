/**
 * Mapping between quota/balance snapshots and their dedicated tables.
 *
 * Availability states survive the round trip. Known zero is stored as 0 with
 * state 'known'; non-known metrics store NULL. Raw provider payloads never
 * cross this boundary.
 */

import type { Metric } from '../domain/availability.ts';
import { known } from '../domain/availability.ts';
import type { Availability } from '../domain/availability.ts';
import type { Confidence, Provenance } from '../domain/provenance.ts';
import {
  balanceNaturalKey,
  quotaNaturalKey,
} from '../domain/records.ts';
import type { BalanceSnapshot, QuotaSnapshot } from '../domain/records.ts';
import type { QuotaUnit } from '../domain/records.ts';
import type { SqlValue } from './rows.ts';

export interface StoredQuotaSnapshot extends QuotaSnapshot {
  readonly id: number;
  readonly naturalKey: string;
  readonly ingestedAt: string;
  readonly updatedAt: string;
}

export interface StoredBalanceSnapshot extends BalanceSnapshot {
  readonly id: number;
  readonly naturalKey: string;
  readonly ingestedAt: string;
  readonly updatedAt: string;
}

const textToColumns = (metric: Metric<string>): { value: SqlValue; state: Availability } => ({
  value: metric.state === 'known' ? metric.value : null,
  state: metric.state,
});

const assertSafeProviderInteger = (value: number, field: string): number => {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Unsafe provider-state integer in ${field}`);
  }
  return value;
};

const numberToColumns = (metric: Metric<number>, field: string): { value: SqlValue; state: Availability } => ({
  value: metric.state === 'known' ? assertSafeProviderInteger(metric.value, field) : null,
  state: metric.state,
});

/**
 * Credit allowances are fractional (Kiro meters turns in hundredths of a
 * credit), so credit-unit quota amounts may be finite decimals. Magnitudes
 * beyond the safe-integer range are still rejected.
 */
const quotaAmountToColumns = (metric: Metric<number>, field: string, unit: QuotaSnapshot['unit']): { value: SqlValue; state: Availability } => {
  if (unit !== 'credits' || metric.state !== 'known' || Number.isInteger(metric.value)) return numberToColumns(metric, field);
  if (!Number.isFinite(metric.value) || Math.abs(metric.value) > Number.MAX_SAFE_INTEGER) {
    throw new Error(`Unsafe provider-state integer in ${field}`);
  }
  return { value: metric.value, state: metric.state };
};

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

const col = (row: Record<string, unknown>, name: string): unknown => row[name];
const stringOr = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);

export const quotaToParams = (snapshot: QuotaSnapshot, now: string): Record<string, SqlValue> => {
  const provider = textToColumns(snapshot.provider);
  const account = textToColumns(snapshot.account);
  const limitMode = textToColumns(snapshot.limitMode);
  const role = textToColumns(snapshot.role);
  const allowance = quotaAmountToColumns(snapshot.allowance, 'allowance', snapshot.unit);
  const consumed = quotaAmountToColumns(snapshot.consumed, 'consumed', snapshot.unit);
  const remaining = quotaAmountToColumns(snapshot.remaining, 'remaining', snapshot.unit);
  const windowStart = textToColumns(snapshot.windowStart);
  const windowEnd = textToColumns(snapshot.windowEnd);
  const resetAt = textToColumns(snapshot.resetAt);
  const resetInterval = numberToColumns(snapshot.resetIntervalSeconds, 'reset_interval_seconds');
  return {
    natural_key: quotaNaturalKey(snapshot),
    source_id: snapshot.sourceId,
    collector: snapshot.collectorId,
    provider: provider.value,
    provider_state: provider.state,
    account: account.value,
    account_state: account.state,
    window_kind: snapshot.windowKind,
    unit: snapshot.unit,
    limit_mode: limitMode.value,
    limit_mode_state: limitMode.state,
    role: role.value,
    role_state: role.state,
    allowance: allowance.value,
    allowance_state: allowance.state,
    consumed: consumed.value,
    consumed_state: consumed.state,
    remaining: remaining.value,
    remaining_state: remaining.state,
    window_start: windowStart.value,
    window_start_state: windowStart.state,
    window_end: windowEnd.value,
    window_end_state: windowEnd.state,
    reset_at: resetAt.value,
    reset_at_state: resetAt.state,
    reset_interval_seconds: resetInterval.value,
    reset_interval_state: resetInterval.state,
    provenance: snapshot.provenance,
    confidence: snapshot.confidence,
    observed_at: snapshot.observedAt,
    raw_hash: snapshot.rawHash,
    ingested_at: now,
    updated_at: now,
  };
};

export const balanceToParams = (snapshot: BalanceSnapshot, now: string): Record<string, SqlValue> => {
  const provider = textToColumns(snapshot.provider);
  const account = textToColumns(snapshot.account);
  const balance = numberToColumns(snapshot.balance, 'balance');
  const currency = textToColumns(snapshot.currency);
  return {
    natural_key: balanceNaturalKey(snapshot),
    source_id: snapshot.sourceId,
    collector: snapshot.collectorId,
    provider: provider.value,
    provider_state: provider.state,
    account: account.value,
    account_state: account.state,
    balance_kind: snapshot.balanceKind,
    balance: balance.value,
    balance_state: balance.state,
    currency: currency.value,
    currency_state: currency.state,
    provenance: snapshot.provenance,
    confidence: snapshot.confidence,
    observed_at: snapshot.observedAt,
    raw_hash: snapshot.rawHash,
    ingested_at: now,
    updated_at: now,
  };
};

export const QUOTA_INSERT_COLUMNS: readonly string[] = Object.keys(
  quotaToParams(
    {
      sourceId: 'x',
      collectorId: 'x',
      provider: known('x'),
      account: known('x'),
      windowKind: 'x',
      unit: 'credits',
      limitMode: known('limited'),
      role: known('member'),
      allowance: known(0),
      consumed: known(0),
      remaining: known(0),
      windowStart: known('x'),
      windowEnd: known('x'),
      resetAt: known('x'),
      resetIntervalSeconds: known(0),
      provenance: 'provider_reported',
      confidence: 'high',
      observedAt: '1970-01-01T00:00:00.000Z',
      rawHash: 'x',
    },
    'now',
  ),
);

export const BALANCE_INSERT_COLUMNS: readonly string[] = Object.keys(
  balanceToParams(
    {
      sourceId: 'x',
      collectorId: 'x',
      provider: known('x'),
      account: known('x'),
      balanceKind: 'x',
      balance: known(0),
      currency: known('x'),
      provenance: 'provider_reported',
      confidence: 'high',
      observedAt: '1970-01-01T00:00:00.000Z',
      rawHash: 'x',
    },
    'now',
  ),
);

export const rowToQuotaSnapshot = (row: Record<string, unknown>): StoredQuotaSnapshot => ({
  id: Number(col(row, 'id')),
  naturalKey: String(col(row, 'natural_key')),
  sourceId: stringOr(col(row, 'source_id'), ''),
  collectorId: stringOr(col(row, 'collector'), ''),
  provider: textMetricFromRow(col(row, 'provider'), col(row, 'provider_state')),
  account: textMetricFromRow(col(row, 'account'), col(row, 'account_state')),
  windowKind: stringOr(col(row, 'window_kind'), ''),
  unit: stringOr(col(row, 'unit'), 'unknown') as QuotaUnit,
  limitMode: textMetricFromRow(col(row, 'limit_mode'), col(row, 'limit_mode_state')),
  role: textMetricFromRow(col(row, 'role'), col(row, 'role_state')),
  allowance: metricFromRow(col(row, 'allowance'), col(row, 'allowance_state')),
  consumed: metricFromRow(col(row, 'consumed'), col(row, 'consumed_state')),
  remaining: metricFromRow(col(row, 'remaining'), col(row, 'remaining_state')),
  windowStart: textMetricFromRow(col(row, 'window_start'), col(row, 'window_start_state')),
  windowEnd: textMetricFromRow(col(row, 'window_end'), col(row, 'window_end_state')),
  resetAt: textMetricFromRow(col(row, 'reset_at'), col(row, 'reset_at_state')),
  resetIntervalSeconds: metricFromRow(col(row, 'reset_interval_seconds'), col(row, 'reset_interval_state')),
  provenance: stringOr(col(row, 'provenance'), 'unknown') as Provenance,
  confidence: stringOr(col(row, 'confidence'), 'unknown') as Confidence,
  observedAt: stringOr(col(row, 'observed_at'), ''),
  rawHash: stringOr(col(row, 'raw_hash'), ''),
  ingestedAt: stringOr(col(row, 'ingested_at'), ''),
  updatedAt: stringOr(col(row, 'updated_at'), ''),
});

export const rowToBalanceSnapshot = (row: Record<string, unknown>): StoredBalanceSnapshot => ({
  id: Number(col(row, 'id')),
  naturalKey: String(col(row, 'natural_key')),
  sourceId: stringOr(col(row, 'source_id'), ''),
  collectorId: stringOr(col(row, 'collector'), ''),
  provider: textMetricFromRow(col(row, 'provider'), col(row, 'provider_state')),
  account: textMetricFromRow(col(row, 'account'), col(row, 'account_state')),
  balanceKind: stringOr(col(row, 'balance_kind'), ''),
  balance: metricFromRow(col(row, 'balance'), col(row, 'balance_state')),
  currency: textMetricFromRow(col(row, 'currency'), col(row, 'currency_state')),
  provenance: stringOr(col(row, 'provenance'), 'unknown') as Provenance,
  confidence: stringOr(col(row, 'confidence'), 'unknown') as Confidence,
  observedAt: stringOr(col(row, 'observed_at'), ''),
  rawHash: stringOr(col(row, 'raw_hash'), ''),
  ingestedAt: stringOr(col(row, 'ingested_at'), ''),
  updatedAt: stringOr(col(row, 'updated_at'), ''),
});
