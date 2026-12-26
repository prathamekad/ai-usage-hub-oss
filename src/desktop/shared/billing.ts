/**
 * Billing read model.
 *
 * Two lanes that are never combined:
 *  - provider cost reports (`billingKind: 'cost_report'`), and
 *  - invoices (`billingKind: 'invoice'`).
 *
 * Amounts are the stored canonical decimal TEXT (domain/decimal.ts). They are
 * displayed exactly as stored: this module never runs an amount through `Number`
 * for arithmetic and never produces a total, subtotal or grand total.
 *
 * The selected range is applied through period overlap. Records without a known
 * period are kept in `unknownPeriod` (shown outside the range filtering) instead
 * of being dropped or guessed into a window.
 */

import type { StoredBillingRecord } from '../../storage/billing-rows.ts';
import type { DashboardRange } from './ranges.ts';
import { periodRangeStatus } from './ranges.ts';
import type { FieldState, FieldText } from './common.ts';
import { exactAmountText, formatIsoDay, formatSystemStamp, textField } from './common.ts';

export interface BillingRowView {
  readonly key: string;
  readonly kind: 'invoice' | 'cost_report';
  readonly provider: string;
  readonly account: FieldText;
  readonly periodText: string;
  readonly periodKnown: boolean;
  /** Exact stored decimal text, unchanged. */
  readonly amountText: string;
  readonly amountState: FieldState;
  readonly currency: string;
  readonly provenance: string;
  readonly confidence: string;
  readonly invoiceStatus: FieldText;
  readonly invoiceId: FieldText;
  readonly observedAtText: string;
}

export interface BillingLaneModel {
  readonly rows: readonly BillingRowView[];
  readonly unknownPeriod: readonly BillingRowView[];
  readonly outsideRange: number;
  readonly totalRecords: number;
  readonly providers: readonly string[];
}

export interface BillingModel {
  readonly range: DashboardRange;
  readonly costReports: BillingLaneModel;
  readonly invoices: BillingLaneModel;
  readonly hasData: boolean;
}

export const describeBillingPeriod = (record: StoredBillingRecord): { text: string; known: boolean } => {
  const start = record.periodStart.state === 'known' ? record.periodStart.value : undefined;
  const end = record.periodEnd.state === 'known' ? record.periodEnd.value : undefined;
  if (start === undefined && end === undefined) {
    return { text: 'period not provided', known: false };
  }
  if (start !== undefined && end !== undefined) {
    // Both are day keys for cost reports and invoices; a cycle may be one day.
    return { text: start === end ? formatIsoDay(start) : `${formatIsoDay(start)} to ${formatIsoDay(end)}`, known: true };
  }
  if (start !== undefined) return { text: `from ${formatIsoDay(start)} (end not provided)`, known: false };
  return { text: `until ${formatIsoDay(end ?? '')} (start not provided)`, known: false };
};

const toRowView = (record: StoredBillingRecord): BillingRowView => {
  const period = describeBillingPeriod(record);
  const amount = exactAmountText(record.amount);
  return {
    key: record.naturalKey,
    kind: record.billingKind,
    provider: record.provider,
    account: textField(record.account),
    periodText: period.text,
    periodKnown: period.known,
    amountText: amount.text,
    amountState: amount.state,
    currency: record.currency.state === 'known' ? record.currency.value : 'not provided',
    provenance: record.provenance,
    confidence: record.confidence,
    invoiceStatus: textField(record.invoiceStatus),
    invoiceId: textField(record.invoiceId),
    observedAtText: formatSystemStamp(record.observedAt),
  };
};

const lane = (records: readonly StoredBillingRecord[], range: DashboardRange): BillingLaneModel => {
  const rows: BillingRowView[] = [];
  const unknownPeriod: BillingRowView[] = [];
  let outside = 0;
  for (const record of records) {
    const period = {
      ...(record.periodStart.state === 'known' ? { start: record.periodStart.value } : {}),
      ...(record.periodEnd.state === 'known' ? { end: record.periodEnd.value } : {}),
    };
    const status = periodRangeStatus(period, range);
    if (status === 'overlap') {
      rows.push(toRowView(record));
      continue;
    }
    if (status === 'unknown') {
      unknownPeriod.push(toRowView(record));
      continue;
    }
    outside += 1;
  }
  return {
    rows,
    unknownPeriod,
    outsideRange: outside,
    totalRecords: records.length,
    providers: [...new Set(records.map((record) => record.provider))].sort(),
  };
};

export const buildBillingModel = (records: readonly StoredBillingRecord[], range: DashboardRange): BillingModel => {
  const costReports = lane(
    records.filter((record) => record.billingKind === 'cost_report'),
    range,
  );
  const invoices = lane(
    records.filter((record) => record.billingKind === 'invoice'),
    range,
  );
  return {
    range,
    costReports,
    invoices,
    hasData: costReports.totalRecords > 0 || invoices.totalRecords > 0,
  };
};

/** Group cost reports by provider for the page's per-provider sections. */
export const groupByProvider = (rows: readonly BillingRowView[]): readonly { readonly provider: string; readonly rows: readonly BillingRowView[] }[] => {
  const groups = new Map<string, BillingRowView[]>();
  for (const row of rows) {
    const list = groups.get(row.provider) ?? [];
    list.push(row);
    groups.set(row.provider, list);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([provider, grouped]) => ({ provider, rows: grouped }));
};
