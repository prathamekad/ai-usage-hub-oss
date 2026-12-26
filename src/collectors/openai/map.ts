/**
 * Pure mapping of the documented OpenAI Admin organization cost-report JSON
 * onto BillingRecord values.
 *
 * `GET /v1/organization/costs` with `bucket_width=1d` and no grouping returns
 * one `data[]` entry per day, each carrying `results[]` with `amount.value`
 * (JSON number of USD) and `amount.currency` (lowercase ISO-4217). The numeric
 * value is converted to exact canonical decimal text via domain/decimal.ts —
 * the JSON lexical form is never claimed, only the parsed numeric value.
 * Currency is normalized to uppercase (`usd` -> `USD`).
 *
 * Ungrouped buckets that unexpectedly contain multiple same-currency results
 * are deliberately aggregated with exact decimal addition; anything else
 * fails closed. Project/user/API-key/line-item dimensions are never read.
 */

import { known } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import { canonicalDecimalFromNumber, addCanonicalDecimalTexts } from '../../domain/decimal.ts';
import { costReportRecordKey, withBillingHash } from '../../domain/records.ts';
import type { BillingRecord } from '../../domain/records.ts';

export const OPENAI_PROVIDER = 'OpenAI';
export const OPENAI_COSTS_SOURCE_ID = 'openai-org-costs';
export const OPENAI_COSTS_COLLECTOR_VERSION = '0.1.0';

export type OpenAiCostMapResult =
  | { readonly status: 'ok'; readonly records: readonly BillingRecord[]; readonly skipped: readonly string[] }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** ISO-8601 date prefix (YYYY-MM-DD) of an RFC 3339 timestamp. */
const datePrefix = (timestamp: string): string | undefined => {
  const match = /^\d{4}-\d{2}-\d{2}/.exec(timestamp);
  return match ? match[0] : undefined;
};

const normalizeCurrency = (value: unknown): Metric<string> => {
  if (typeof value !== 'string' || value.trim().length === 0) return { state: 'unknown' };
  return known(value.trim().toUpperCase());
};

/**
 * Aggregate one ungrouped daily bucket. Ungrouped requests should return
 * exactly one result per bucket; multiple same-currency results are summed
 * with exact decimal arithmetic, and any mixed-currency or non-numeric
 * content fails closed for that bucket.
 */
const aggregateBucket = (results: readonly unknown[]): { readonly ok: true; readonly amountText: string; readonly currency: Metric<string> } | { readonly ok: false; readonly message: string } => {
  if (results.length === 0) {
    return { ok: false, message: 'cost bucket contained no results' };
  }
  let total: string | undefined;
  let currency: Metric<string> = { state: 'unknown' };
  for (const entry of results) {
    if (!isRecord(entry)) {
      return { ok: false, message: 'cost result was not an object' };
    }
    const amount = entry['amount'];
    if (!isRecord(amount) || typeof amount['value'] !== 'number') {
      return { ok: false, message: 'cost result had no numeric amount.value' };
    }
    const converted = canonicalDecimalFromNumber(amount['value']);
    if (!converted.ok) {
      return { ok: false, message: converted.message };
    }
    const entryCurrency = normalizeCurrency(amount['currency']);
    if (total === undefined) {
      total = converted.value;
      currency = entryCurrency;
      continue;
    }
    if (
      currency.state !== 'known' ||
      entryCurrency.state !== 'known' ||
      entryCurrency.value !== currency.value
    ) {
      return { ok: false, message: 'cost bucket mixed currencies; relationship unclear' };
    }
    const summed = addCanonicalDecimalTexts(total, converted.value);
    if (!summed.ok) {
      return { ok: false, message: summed.message };
    }
    total = summed.value;
  }
  if (total === undefined) {
    return { ok: false, message: 'cost bucket contained no results' };
  }
  return { ok: true, amountText: total, currency };
};

/**
 * Map one costs page. Each `data[]` entry is one daily bucket with
 * `start_time`/`end_time` (Unix seconds) and its aggregated cost results.
 */
export const mapOpenAiCostsPage = (payload: unknown, observedAt: string): OpenAiCostMapResult => {
  if (!isRecord(payload)) {
    return { status: 'error', code: 'malformed_json', message: 'costs response was not an object' };
  }
  const data = payload['data'];
  if (data === undefined) {
    return { status: 'ok', records: [], skipped: [] };
  }
  if (!Array.isArray(data)) {
    return { status: 'error', code: 'malformed_payload', message: 'costs data was not an array' };
  }
  const records: BillingRecord[] = [];
  const skipped: string[] = [];
  for (const bucket of data) {
    if (!isRecord(bucket)) {
      skipped.push('malformed_bucket');
      continue;
    }
    const startTime = bucket['start_time'];
    const endTime = bucket['end_time'];
    if (typeof startTime !== 'number' || !Number.isFinite(startTime) || typeof endTime !== 'number' || !Number.isFinite(endTime)) {
      skipped.push('bucket_missing_period');
      continue;
    }
    const periodStart = new Date(startTime * 1000).toISOString();
    const periodEnd = new Date(endTime * 1000).toISOString();
    const startDate = datePrefix(periodStart);
    const endDate = datePrefix(periodEnd);
    if (startDate === undefined || endDate === undefined) {
      skipped.push('bucket_bad_period');
      continue;
    }
    const results = bucket['results'];
    if (!Array.isArray(results)) {
      skipped.push('bucket_missing_results');
      continue;
    }
    const aggregated = aggregateBucket(results);
    if (!aggregated.ok) {
      skipped.push('ambiguous_bucket');
      continue;
    }
    if (aggregated.currency.state !== 'known') {
      skipped.push('bucket_unknown_currency');
      continue;
    }
    records.push(
      withBillingHash({
        sourceId: OPENAI_COSTS_SOURCE_ID,
        collectorId: OPENAI_COSTS_SOURCE_ID,
        provider: OPENAI_PROVIDER,
        account: { state: 'not_provided' },
        periodStart: known(startDate),
        periodEnd: known(endDate),
        amount: known(aggregated.amountText),
        currency: aggregated.currency,
        billingKind: 'cost_report',
        recordKey: costReportRecordKey(startDate, endDate),
        invoiceId: { state: 'not_applicable' },
        invoiceStatus: { state: 'not_applicable' },
        provenance: 'provider_reported',
        confidence: 'high',
        observedAt,
      }),
    );
  }
  return { status: 'ok', records, skipped };
};
