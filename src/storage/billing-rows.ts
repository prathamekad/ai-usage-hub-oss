/**
 * Mapping between billing records and the dedicated billing table.
 *
 * Availability states survive the round trip. Known zero is stored with
 * state 'known'; non-known metrics store NULL. After migration 7 the
 * authoritative amount representation is `amount_text`: exact canonical
 * decimal TEXT (see domain/decimal.ts). The legacy INTEGER `amount` column is
 * kept only for schema compatibility and continues to mirror known xAI
 * integer-cent values exactly (NULL when the value is not an integer or not
 * known). Raw Management/cost-report payloads, secrets, addresses, tax IDs,
 * payment methods, invoice asset keys, cursors, line items and workspace
 * identifiers never cross this boundary.
 */

import type { Metric } from '../domain/availability.ts';
import { known } from '../domain/availability.ts';
import type { Availability } from '../domain/availability.ts';
import type { Confidence, Provenance } from '../domain/provenance.ts';
import { canonicalizeDecimalText } from '../domain/decimal.ts';
import { billingNaturalKey } from '../domain/records.ts';
import type { BillingKind, BillingRecord } from '../domain/records.ts';
import type { SqlValue } from './rows.ts';

export interface StoredBillingRecord extends BillingRecord {
  readonly id: number;
  readonly naturalKey: string;
  readonly ingestedAt: string;
  readonly updatedAt: string;
}

const textToColumns = (metric: Metric<string>): { value: SqlValue; state: Availability } => ({
  value: metric.state === 'known' ? metric.value : null,
  state: metric.state,
});

/**
 * Validate the amount on the way in: the known value must already be
 * canonical decimal text (domain/decimal.ts re-derives and rejects anything
 * non-canonical, malformed, or beyond the bounded-size limit).
 */
const amountToColumns = (metric: Metric<string>, field: string): { value: SqlValue; text: SqlValue; state: Availability } => {
  if (metric.state !== 'known') {
    return { value: null, text: null, state: metric.state };
  }
  const canonical = canonicalizeDecimalText(metric.value);
  if (!canonical.ok || canonical.value !== metric.value) {
    throw new Error(`Unsafe provider-state decimal in ${field}`);
  }
  // Legacy INTEGER mirror: only exact integers within the JS safe range are
  // stored there. Decimal amounts (e.g. Anthropic fractional cents) leave the
  // legacy column NULL; `amount_text` stays authoritative.
  if (!/^-?(0|[1-9][0-9]*)$/.test(canonical.value)) {
    return { value: null, text: canonical.value, state: 'known' as const };
  }
  const integerMirror = Number(canonical.value);
  return {
    value: Number.isSafeInteger(integerMirror) ? integerMirror : null,
    text: canonical.value,
    state: 'known' as const,
  };
};

const metricFromRow = (value: unknown, state: unknown): Metric<string> => {
  const availability = (typeof state === 'string' ? state : 'unknown') as Availability;
  if (availability === 'known' && typeof value === 'string') return known(value);
  return { state: availability === 'known' ? 'unknown' : availability } as Metric<string>;
};

const textMetricFromRow = (value: unknown, state: unknown): Metric<string> => {
  const availability = (typeof state === 'string' ? state : 'unknown') as Availability;
  if (availability === 'known' && typeof value === 'string') return known(value);
  return { state: availability === 'known' ? 'unknown' : availability } as Metric<string>;
};

const col = (row: Record<string, unknown>, name: string): unknown => row[name];
const stringOr = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);

export const billingToParams = (record: BillingRecord, now: string): Record<string, SqlValue> => {
  const account = textToColumns(record.account);
  const periodStart = textToColumns(record.periodStart);
  const periodEnd = textToColumns(record.periodEnd);
  const amount = amountToColumns(record.amount, 'amount');
  const currency = textToColumns(record.currency);
  const invoiceId = textToColumns(record.invoiceId);
  const invoiceStatus = textToColumns(record.invoiceStatus);
  return {
    natural_key: billingNaturalKey(record),
    source_id: record.sourceId,
    collector: record.collectorId,
    provider: record.provider,
    account: account.value,
    account_state: account.state,
    period_start: periodStart.value,
    period_start_state: periodStart.state,
    period_end: periodEnd.value,
    period_end_state: periodEnd.state,
    amount: amount.value,
    amount_text: amount.text,
    amount_state: amount.state,
    currency: currency.value,
    currency_state: currency.state,
    billing_kind: record.billingKind,
    record_key: record.recordKey,
    invoice_id: invoiceId.value,
    invoice_id_state: invoiceId.state,
    invoice_status: invoiceStatus.value,
    invoice_status_state: invoiceStatus.state,
    provenance: record.provenance,
    confidence: record.confidence,
    observed_at: record.observedAt,
    raw_hash: record.rawHash,
    ingested_at: now,
    updated_at: now,
  };
};

export const BILLING_INSERT_COLUMNS: readonly string[] = Object.keys(
  billingToParams(
    {
      sourceId: 'x',
      collectorId: 'x',
      provider: 'x',
      account: known('x'),
      periodStart: known('x'),
      periodEnd: known('x'),
      amount: known('0'),
      currency: known('x'),
      billingKind: 'invoice',
      recordKey: 'invoice:x',
      invoiceId: known('x'),
      invoiceStatus: known('x'),
      provenance: 'provider_billed',
      confidence: 'high',
      observedAt: '1970-01-01T00:00:00.000Z',
      rawHash: 'x',
    },
    'now',
  ),
);

export const rowToBillingRecord = (row: Record<string, unknown>): StoredBillingRecord => ({
  id: Number(col(row, 'id')),
  naturalKey: String(col(row, 'natural_key')),
  sourceId: stringOr(col(row, 'source_id'), ''),
  collectorId: stringOr(col(row, 'collector'), ''),
  provider: stringOr(col(row, 'provider'), ''),
  account: textMetricFromRow(col(row, 'account'), col(row, 'account_state')),
  periodStart: textMetricFromRow(col(row, 'period_start'), col(row, 'period_start_state')),
  periodEnd: textMetricFromRow(col(row, 'period_end'), col(row, 'period_end_state')),
  // `amount_text` is authoritative after migration 7; the legacy INTEGER
  // column is ignored for reads.
  amount: metricFromRow(col(row, 'amount_text'), col(row, 'amount_state')),
  currency: textMetricFromRow(col(row, 'currency'), col(row, 'currency_state')),
  billingKind: (stringOr(col(row, 'billing_kind'), 'invoice') === 'cost_report' ? 'cost_report' : 'invoice') as BillingKind,
  recordKey: stringOr(col(row, 'record_key'), ''),
  invoiceId: textMetricFromRow(col(row, 'invoice_id'), col(row, 'invoice_id_state')),
  invoiceStatus: textMetricFromRow(col(row, 'invoice_status'), col(row, 'invoice_status_state')),
  provenance: stringOr(col(row, 'provenance'), 'unknown') as Provenance,
  confidence: stringOr(col(row, 'confidence'), 'unknown') as Confidence,
  observedAt: stringOr(col(row, 'observed_at'), ''),
  rawHash: stringOr(col(row, 'raw_hash'), ''),
  ingestedAt: stringOr(col(row, 'ingested_at'), ''),
  updatedAt: stringOr(col(row, 'updated_at'), ''),
});
