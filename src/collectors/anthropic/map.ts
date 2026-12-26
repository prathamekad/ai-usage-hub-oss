/**
 * Pure mapping of the documented Anthropic Admin organization cost-report
 * JSON onto BillingRecord values.
 *
 * `GET /v1/organizations/cost_report` with `bucket_width=1d` and no grouping
 * returns one `data[]` entry per day, each carrying `results[]` entries with
 * `amount` as an exact decimal string in USD cents. The string is
 * canonicalized without ever passing through `Number`, so fractional cents
 * such as "123.78912" round-trip exactly. Currency is stored as `USD_CENT`.
 * A documented empty `results` array is a known-zero interval, not a failure.
 *
 * The endpoint excludes Priority Tier costs; presentation must never call the
 * result a complete Anthropic bill. Workspace IDs, descriptions, API-key
 * identifiers, and model dimensions are never read. Ungrouped buckets that
 * unexpectedly contain multiple results are deliberately aggregated with
 * exact decimal addition; anything unclear fails closed.
 */

import { known } from '../../domain/availability.ts';
import { addCanonicalDecimalTexts, canonicalizeDecimalText } from '../../domain/decimal.ts';
import { costReportRecordKey, withBillingHash } from '../../domain/records.ts';
import type { BillingRecord } from '../../domain/records.ts';

export const ANTHROPIC_PROVIDER = 'Anthropic';
export const ANTHROPIC_COSTS_SOURCE_ID = 'anthropic-org-cost-report';
export const ANTHROPIC_COSTS_COLLECTOR_VERSION = '0.1.0';
export const ANTHROPIC_CURRENCY_USD_CENT = 'USD_CENT';

export type AnthropicCostMapResult =
  | { readonly status: 'ok'; readonly records: readonly BillingRecord[]; readonly skipped: readonly string[] }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** RFC 3339 date prefix (YYYY-MM-DD) of a bucket timestamp. */
const datePrefix = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const match = /^\d{4}-\d{2}-\d{2}/.exec(value);
  return match ? match[0] : undefined;
};

/**
 * Aggregate one ungrouped daily bucket. A documented empty `results` array is a
 * known-zero interval. Ungrouped requests otherwise return one entry per
 * bucket; multiple entries are summed with exact decimal arithmetic (single
 * documented currency: USD cents). Anything non-numeric fails closed for that
 * bucket. Amount strings are never passed through `Number`.
 */
const aggregateBucket = (results: readonly unknown[]): { readonly ok: true; readonly amountText: string } | { readonly ok: false; readonly message: string } => {
  if (results.length === 0) {
    return { ok: true, amountText: '0' };
  }
  let total: string | undefined;
  for (const entry of results) {
    if (!isRecord(entry) || typeof entry['amount'] !== 'string') {
      return { ok: false, message: 'cost result had no decimal amount string' };
    }
    const canonical = canonicalizeDecimalText(entry['amount']);
    if (!canonical.ok) {
      return { ok: false, message: canonical.message };
    }
    if (total === undefined) {
      total = canonical.value;
      continue;
    }
    const summed = addCanonicalDecimalTexts(total, canonical.value);
    if (!summed.ok) {
      return { ok: false, message: summed.message };
    }
    total = summed.value;
  }
  if (total === undefined) {
    return { ok: false, message: 'cost bucket contained no results' };
  }
  return { ok: true, amountText: total };
};

/**
 * Map one cost_report page. Each `data[]` entry is one daily bucket with
 * `starting_at`/`ending_at` (RFC 3339) and its aggregated cost entries.
 */
export const mapAnthropicCostReportPage = (payload: unknown, observedAt: string): AnthropicCostMapResult => {
  if (!isRecord(payload)) {
    return { status: 'error', code: 'malformed_json', message: 'cost report response was not an object' };
  }
  const data = payload['data'];
  if (data === undefined) {
    return { status: 'ok', records: [], skipped: [] };
  }
  if (!Array.isArray(data)) {
    return { status: 'error', code: 'malformed_payload', message: 'cost report data was not an array' };
  }
  const records: BillingRecord[] = [];
  const skipped: string[] = [];
  for (const bucket of data) {
    if (!isRecord(bucket)) {
      skipped.push('malformed_bucket');
      continue;
    }
    const startDate = datePrefix(bucket['starting_at']);
    const endDate = datePrefix(bucket['ending_at']);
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
    records.push(
      withBillingHash({
        sourceId: ANTHROPIC_COSTS_SOURCE_ID,
        collectorId: ANTHROPIC_COSTS_SOURCE_ID,
        provider: ANTHROPIC_PROVIDER,
        account: { state: 'not_provided' },
        periodStart: known(startDate),
        periodEnd: known(endDate),
        amount: known(aggregated.amountText),
        currency: known(ANTHROPIC_CURRENCY_USD_CENT),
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
