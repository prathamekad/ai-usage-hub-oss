/**
 * Pure mapping of documented xAI Management billing JSON onto BalanceSnapshot
 * and BillingRecord values.
 *
 * Prepaid totals are stored as signed USD cents exactly as returned. Invoice
 * `total` is documented as USD cents; the amount stays unavailable when that
 * field is omitted. Unknown extra fields, line items, asset keys, addresses,
 * tax numbers and payment methods are ignored and never copied.
 */

import { known, notProvided } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import { invoiceRecordKey, withBalanceHash, withBillingHash } from '../../domain/records.ts';
import type { BalanceSnapshot, BillingRecord } from '../../domain/records.ts';
import type { Confidence, Provenance } from '../../domain/provenance.ts';
import { parseUsdCentAmount } from './cents.ts';

export const XAI_PROVIDER = 'xAI';
export const XAI_CURRENCY_USD_CENT = 'USD_CENT';
export const XAI_PREPAID_BALANCE_KIND = 'xai-prepaid-ledger';
export const XAI_BALANCE_SOURCE_ID = 'xai-management-balance';
export const XAI_BILLING_SOURCE_ID = 'xai-management-billing';
export const XAI_COLLECTOR_VERSION = '0.1.0';

export type XaiMapError = { readonly status: 'error'; readonly code: string; readonly message: string };

export type XaiBalanceMapResult =
  | { readonly status: 'ok'; readonly snapshot: BalanceSnapshot }
  | { readonly status: 'empty' }
  | XaiMapError;

export type XaiInvoiceSkip = { readonly code: string; readonly message: string };

export type XaiInvoiceMapResult =
  | { readonly status: 'ok'; readonly records: readonly BillingRecord[]; readonly skipped: readonly XaiInvoiceSkip[] }
  | XaiMapError;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const textWhenPresent = (value: unknown): Metric<string> => {
  if (typeof value !== 'string' || value.trim().length === 0) return notProvided<string>();
  return known(value.trim());
};

const lastDayOfMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

const pad2 = (value: number): string => String(value).padStart(2, '0');

const billingPeriod = (invoice: Record<string, unknown>): { start: Metric<string>; end: Metric<string> } => {
  const cycle = isRecord(invoice['billingCycle'])
    ? invoice['billingCycle']
    : isRecord(invoice['monthly']) && isRecord(invoice['monthly']['billingCycle'])
      ? invoice['monthly']['billingCycle']
      : undefined;
  if (cycle === undefined) {
    return { start: notProvided<string>(), end: notProvided<string>() };
  }
  const year = cycle['year'];
  const month = cycle['month'];
  if (typeof year !== 'number' || !Number.isSafeInteger(year) || year < 1) {
    return { start: notProvided<string>(), end: notProvided<string>() };
  }
  if (typeof month !== 'number' || !Number.isSafeInteger(month) || month < 1 || month > 12) {
    return { start: notProvided<string>(), end: notProvided<string>() };
  }
  const last = lastDayOfMonth(year, month);
  return {
    start: known(`${year}-${pad2(month)}-01`),
    end: known(`${year}-${pad2(month)}-${pad2(last)}`),
  };
};

const billedProvenance = (status: Metric<string>): { provenance: Provenance; confidence: Confidence } => {
  if (status.state === 'known' && status.value === 'PAID') {
    return { provenance: 'provider_billed', confidence: 'high' };
  }
  return { provenance: 'provider_reported', confidence: 'medium' };
};

export const mapXaiPrepaidBalance = (payload: unknown, teamId: string, observedAt: string): XaiBalanceMapResult => {
  if (!isRecord(payload)) {
    return { status: 'error', code: 'malformed_json', message: 'prepaid balance response was not an object' };
  }
  if (!Object.prototype.hasOwnProperty.call(payload, 'total')) {
    return {
      status: 'ok',
      snapshot: withBalanceHash({
        sourceId: XAI_BALANCE_SOURCE_ID,
        collectorId: XAI_BALANCE_SOURCE_ID,
        provider: known(XAI_PROVIDER),
        account: known(teamId),
        balanceKind: XAI_PREPAID_BALANCE_KIND,
        balance: notProvided<number>(),
        currency: known(XAI_CURRENCY_USD_CENT),
        provenance: 'provider_reported',
        confidence: 'high',
        observedAt,
      }),
    };
  }
  const parsed = parseUsdCentAmount(payload['total']);
  if (parsed.status === 'invalid') {
    return { status: 'error', code: 'malformed_cents', message: parsed.message };
  }
  if (parsed.status === 'omitted') {
    return {
      status: 'ok',
      snapshot: withBalanceHash({
        sourceId: XAI_BALANCE_SOURCE_ID,
        collectorId: XAI_BALANCE_SOURCE_ID,
        provider: known(XAI_PROVIDER),
        account: known(teamId),
        balanceKind: XAI_PREPAID_BALANCE_KIND,
        balance: notProvided<number>(),
        currency: known(XAI_CURRENCY_USD_CENT),
        provenance: 'provider_reported',
        confidence: 'high',
        observedAt,
      }),
    };
  }
  return {
    status: 'ok',
    snapshot: withBalanceHash({
      sourceId: XAI_BALANCE_SOURCE_ID,
      collectorId: XAI_BALANCE_SOURCE_ID,
      provider: known(XAI_PROVIDER),
      account: known(teamId),
      balanceKind: XAI_PREPAID_BALANCE_KIND,
      balance: known(parsed.value),
      currency: known(XAI_CURRENCY_USD_CENT),
      provenance: 'provider_reported',
      confidence: 'high',
      observedAt,
    }),
  };
};

const mapOneInvoice = (value: unknown, teamId: string, observedAt: string): BillingRecord | XaiInvoiceSkip => {
  if (!isRecord(value)) {
    return { code: 'malformed_invoice', message: 'invoice entry was not an object' };
  }
  const invoiceId = textWhenPresent(value['invoiceId']);
  if (invoiceId.state !== 'known') {
    return { code: 'missing_invoice_id', message: 'invoice was missing a required invoice id' };
  }
  const amountParsed = Object.prototype.hasOwnProperty.call(value, 'total')
    ? parseUsdCentAmount(value['total'])
    : { status: 'omitted' as const };
  if (amountParsed.status === 'invalid') {
    return { code: 'malformed_cents', message: amountParsed.message };
  }
  const period = billingPeriod(value);
  const invoiceStatus = textWhenPresent(value['invoiceStatus']);
  const { provenance, confidence } = billedProvenance(invoiceStatus);
  const account = textWhenPresent(value['teamId']);
  return withBillingHash({
    sourceId: XAI_BILLING_SOURCE_ID,
    collectorId: XAI_BILLING_SOURCE_ID,
    provider: XAI_PROVIDER,
    account: account.state === 'known' ? account : known(teamId),
    periodStart: period.start,
    periodEnd: period.end,
    amount:
      amountParsed.status === 'ok'
        ? known(String(amountParsed.value))
        : notProvided<string>(),
    currency: known(XAI_CURRENCY_USD_CENT),
    billingKind: 'invoice',
    recordKey: invoiceRecordKey(invoiceId.value),
    invoiceId,
    invoiceStatus,
    provenance,
    confidence,
    observedAt,
  });
};

export const mapXaiInvoices = (payload: unknown, teamId: string, observedAt: string): XaiInvoiceMapResult => {
  if (!isRecord(payload)) {
    return { status: 'error', code: 'malformed_json', message: 'invoice response was not an object' };
  }
  const invoices = payload['invoices'];
  if (invoices === undefined) {
    return { status: 'ok', records: [], skipped: [] };
  }
  if (!Array.isArray(invoices)) {
    return { status: 'error', code: 'malformed_payload', message: 'invoice list was not an array' };
  }
  const records: BillingRecord[] = [];
  const skipped: XaiInvoiceSkip[] = [];
  for (const entry of invoices) {
    const mapped = mapOneInvoice(entry, teamId, observedAt);
    if ('sourceId' in mapped) {
      records.push(mapped);
    } else {
      skipped.push(mapped);
    }
  }
  return { status: 'ok', records, skipped };
};
