/**
 * Provider read model for the Providers page and the Overview health summary.
 *
 * Everything on a provider card is derived from data this build actually has —
 * quota snapshots, balance snapshots, provider-usage records, billing records
 * and collection runs. D2 cannot see credentials or desktop configuration, so a
 * card never claims a provider is "configured", "missing a key" or "unhealthy"
 * because a lane is empty; empty lanes report `no data` or the collector's own
 * `unavailable` status.
 *
 * Native units are preserved: a B.AI credit balance stays `BAI_CREDIT`, an xAI
 * prepaid balance stays `USD_CENT`. Nothing is converted, summed or reconciled.
 */

import { valueOf } from '../../domain/availability.ts';
import type { BalanceSnapshot, QuotaSnapshot } from '../../domain/records.ts';
import type { StoredBillingRecord } from '../../storage/billing-rows.ts';
import type { StoredProviderUsageRecord } from '../../storage/provider-usage-rows.ts';
import type { DashboardSnapshot } from '../../application/snapshot.ts';
import type { DashboardRange } from './ranges.ts';
import { periodRangeStatus } from './ranges.ts';
import type { FieldText, Tone } from './common.ts';
import { collectRunTone, countField, formatCount, formatSystemStamp, noDataField, unavailableField } from './common.ts';

export interface ProviderFamilyLanes {
  readonly quota: boolean;
  readonly balance: boolean;
  readonly providerUsage: boolean;
  readonly billing: boolean;
}

export interface ProviderFamily {
  readonly id: string;
  readonly name: string;
  readonly kind: 'api' | 'consumer';
  readonly sourceIds: readonly string[];
  readonly lanes: ProviderFamilyLanes;
  /** Why a lane that has no collector in this build is unavailable. */
  readonly unsupportedLaneReason: string;
  readonly note?: string;
}

const NO_QUOTA_COLLECTOR = 'No quota collector for this provider in this build.';
const NO_BALANCE_COLLECTOR = 'No balance collector for this provider in this build.';
const NO_PROVIDER_USAGE_COLLECTOR = 'No provider-organization usage collector for this provider in this build.';
const NO_BILLING_COLLECTOR = 'No billing collector for this provider in this build.';

export const API_PROVIDER_FAMILIES: readonly ProviderFamily[] = [
  {
    id: 'b-ai',
    name: 'B.AI',
    kind: 'api',
    sourceIds: ['bai-quota', 'bai-balance'],
    lanes: { quota: true, balance: true, providerUsage: false, billing: false },
    unsupportedLaneReason: NO_PROVIDER_USAGE_COLLECTOR,
  },
  {
    id: 'xai',
    name: 'xAI',
    kind: 'api',
    sourceIds: ['xai-management-balance', 'xai-management-billing', 'xai-management-usage-costs'],
    lanes: { quota: false, balance: true, providerUsage: false, billing: true },
    unsupportedLaneReason: NO_QUOTA_COLLECTOR,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    kind: 'api',
    sourceIds: ['openai-org-costs', 'openai-org-usage'],
    lanes: { quota: false, balance: false, providerUsage: true, billing: true },
    unsupportedLaneReason: NO_QUOTA_COLLECTOR,
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'api',
    sourceIds: ['anthropic-org-cost-report', 'anthropic-org-usage'],
    lanes: { quota: false, balance: false, providerUsage: true, billing: true },
    unsupportedLaneReason: NO_QUOTA_COLLECTOR,
  },
];

/** Consumer subscription quota collectors that report `unavailable`. */
export const CONSUMER_SUBSCRIPTION_FAMILIES: readonly ProviderFamily[] = [
  {
    id: 'chatgpt-subscription',
    name: 'ChatGPT subscription',
    kind: 'consumer',
    sourceIds: ['chatgpt-subscription'],
    lanes: { quota: true, balance: false, providerUsage: false, billing: false },
    unsupportedLaneReason: NO_BALANCE_COLLECTOR,
    note: 'Consumer subscription quota has no documented programmatic source; the collector reports unavailable.',
  },
  {
    id: 'claude-subscription',
    name: 'Claude subscription',
    kind: 'consumer',
    sourceIds: ['claude-subscription'],
    lanes: { quota: true, balance: false, providerUsage: false, billing: false },
    unsupportedLaneReason: NO_BALANCE_COLLECTOR,
    note: 'Consumer subscription quota has no documented programmatic source; the collector reports unavailable.',
  },
  {
    id: 'grok-subscription',
    name: 'Grok subscription',
    kind: 'consumer',
    sourceIds: ['grok-subscription'],
    lanes: { quota: true, balance: false, providerUsage: false, billing: false },
    unsupportedLaneReason: NO_BALANCE_COLLECTOR,
    note: 'Consumer subscription quota has no documented programmatic source; the collector reports unavailable.',
  },
];

export interface ProviderSourceStatus {
  readonly sourceId: string;
  readonly status: string;
  readonly tone: Tone;
  readonly statusText: string;
  readonly startedAtText: string;
  readonly finishedAtText: string;
  /** Raw ISO finish time (empty when the run never finished); used only for ordering. */
  readonly finishedAtOrder: string;
  readonly records: number;
}

export interface QuotaView {
  readonly windowKind: string;
  readonly unit: string;
  readonly limitMode: FieldText;
  readonly role: FieldText;
  readonly allowance: FieldText;
  readonly consumed: FieldText;
  readonly remaining: FieldText;
  readonly windowText: string;
  readonly resetText: FieldText;
  readonly observedAtText: string;
  readonly provenance: string;
}

export interface BalanceView {
  readonly balanceKind: string;
  readonly balance: FieldText;
  readonly currency: string;
  readonly observedAtText: string;
  readonly provenance: string;
}

export interface LaneAvailability {
  readonly state: 'known' | 'no_data' | 'unavailable';
  readonly text: string;
  readonly tone: Tone;
}

export interface ProviderCard {
  readonly id: string;
  readonly name: string;
  readonly kind: 'api' | 'consumer';
  readonly note?: string;
  readonly sources: readonly ProviderSourceStatus[];
  readonly latestCollection: ProviderSourceStatus | undefined;
  readonly quotaLane: LaneAvailability;
  readonly quotas: readonly QuotaView[];
  readonly balanceLane: LaneAvailability;
  readonly balances: readonly BalanceView[];
  readonly providerUsageLane: LaneAvailability;
  readonly providerUsage: { readonly records: number; readonly inRange: number; readonly outsideRange: number };
  readonly billingLane: LaneAvailability;
  readonly billing: {
    readonly costReports: number;
    readonly costReportsInRange: number;
    readonly invoices: number;
    readonly invoicesInRange: number;
    readonly unsupportedReason?: string;
  };
}

const laneAvailability = (rows: number, observedAt: string | undefined, supported: boolean, reason: string, emptyText: string): LaneAvailability => {
  if (!supported) return { state: 'unavailable', text: reason, tone: 'unavailable' };
  const stamp = observedAt === undefined ? undefined : formatSystemStamp(observedAt);
  if (rows === 0 || stamp === undefined) {
    return { state: 'no_data', text: emptyText, tone: 'unavailable' };
  }
  return { state: 'known', text: `latest observed ${stamp}`, tone: 'ok' };
};

const latestObservedAt = (rows: readonly { readonly observedAt: string }[]): string | undefined => {
  let latest: string | undefined;
  for (const row of rows) {
    if (latest === undefined || row.observedAt > latest) latest = row.observedAt;
  }
  return latest;
};

const quotaRowsFor = (snapshot: DashboardSnapshot, providerName: string): readonly QuotaSnapshot[] =>
  snapshot.providerState.quotas.filter((quota) => valueOf(quota.provider) === providerName);

const balanceRowsFor = (snapshot: DashboardSnapshot, providerName: string): readonly BalanceSnapshot[] =>
  snapshot.providerState.balances.filter((balance) => valueOf(balance.provider) === providerName);

const providerUsageRowsFor = (snapshot: DashboardSnapshot, providerName: string): readonly StoredProviderUsageRecord[] =>
  snapshot.providerUsage.filter((record) => record.provider === providerName);

const billingRowsFor = (snapshot: DashboardSnapshot, providerName: string): readonly StoredBillingRecord[] =>
  snapshot.billing.filter((record) => record.provider === providerName);

const billingPeriod = (record: StoredBillingRecord): { start?: string; end?: string } => {
  const start = valueOf(record.periodStart);
  const end = valueOf(record.periodEnd);
  return {
    ...(start === undefined ? {} : { start }),
    ...(end === undefined ? {} : { end }),
  };
};

const inRangeCount = (records: readonly StoredBillingRecord[], range: DashboardRange): number =>
  records.filter((record) => periodRangeStatus(billingPeriod(record), range) === 'overlap').length;

export const quotaView = (quota: QuotaSnapshot): QuotaView => {
  const windowStart = valueOf(quota.windowStart);
  const windowEnd = valueOf(quota.windowEnd);
  return {
    windowKind: quota.windowKind,
    unit: quota.unit,
    limitMode: quota.limitMode.state === 'known' ? { state: 'known', text: quota.limitMode.value } : { state: quota.limitMode.state, text: quota.limitMode.state === 'unknown' ? 'unknown' : 'not provided' },
    role: quota.role.state === 'known' ? { state: 'known', text: quota.role.value } : { state: quota.role.state, text: quota.role.state === 'unknown' ? 'unknown' : 'not provided' },
    allowance: countField(quota.allowance),
    consumed: countField(quota.consumed),
    remaining: countField(quota.remaining),
    windowText:
      windowStart === undefined && windowEnd === undefined
        ? 'window not provided'
        : `${windowStart ?? 'unknown'} to ${windowEnd ?? 'unknown'}`,
    resetText:
      quota.resetAt.state === 'known'
        ? { state: 'known', text: formatSystemStamp(quota.resetAt.value) }
        : { state: quota.resetAt.state, text: quota.resetAt.state === 'not_applicable' ? 'n/a' : 'not provided' },
    observedAtText: formatSystemStamp(quota.observedAt),
    provenance: quota.provenance,
  };
};

export const balanceView = (balance: BalanceSnapshot): BalanceView => ({
  balanceKind: balance.balanceKind,
  balance: countField(balance.balance),
  currency: valueOf(balance.currency) ?? 'not provided',
  observedAtText: formatSystemStamp(balance.observedAt),
  provenance: balance.provenance,
});

export const buildProviderCards = (snapshot: DashboardSnapshot, range: DashboardRange): readonly ProviderCard[] => {
  const lastRunBySource = new Map<string, ProviderSourceStatus>();
  const runCounts = new Map<string, number>();
  for (const run of snapshot.collection.runs) {
    runCounts.set(run.sourceId, (runCounts.get(run.sourceId) ?? 0) + 1);
    if (lastRunBySource.has(run.sourceId)) continue;
    lastRunBySource.set(run.sourceId, {
      sourceId: run.sourceId,
      status: run.status,
      tone: collectRunTone(run.status),
      statusText: run.status,
      startedAtText: formatSystemStamp(run.startedAt),
      finishedAtText: run.finishedAt === null ? 'not finished' : formatSystemStamp(run.finishedAt),
      finishedAtOrder: run.finishedAt ?? '',
      records: run.records,
    });
  }

  const sourceStatusFor = (sourceIds: readonly string[]): readonly ProviderSourceStatus[] =>
    sourceIds.map((sourceId) => lastRunBySource.get(sourceId)).filter((entry): entry is ProviderSourceStatus => entry !== undefined);

  const latestOf = (sources: readonly ProviderSourceStatus[]): ProviderSourceStatus | undefined =>
    sources.reduce<ProviderSourceStatus | undefined>((latest, entry) => {
      if (latest === undefined) return entry;
      return entry.finishedAtOrder > latest.finishedAtOrder ? entry : latest;
    }, undefined);

  const usageLaneFor = (supported: boolean, reason: string, rows: readonly StoredProviderUsageRecord[], providerName: string): LaneAvailability => {
    if (!supported) return { state: 'unavailable', text: reason, tone: 'unavailable' };
    if (rows.length === 0) return { state: 'no_data', text: `no provider-reported usage records for ${providerName}`, tone: 'unavailable' };
    const stamp = latestObservedAt(rows);
    return {
      state: 'known',
      text: stamp === undefined ? `${formatCount(rows.length)} records` : `latest observed ${formatSystemStamp(stamp)}`,
      tone: 'ok',
    };
  };

  const cards = API_PROVIDER_FAMILIES.map((family): ProviderCard => {
    const quotas = quotaRowsFor(snapshot, family.name);
    const balances = balanceRowsFor(snapshot, family.name);
    const usageRows = providerUsageRowsFor(snapshot, family.name);
    const billingRows = billingRowsFor(snapshot, family.name);
    const costReports = billingRows.filter((record) => record.billingKind === 'cost_report');
    const invoices = billingRows.filter((record) => record.billingKind === 'invoice');
    const sources = sourceStatusFor(family.sourceIds);
    const usageInRange = usageRows.filter((record) => periodRangeStatus({ start: record.periodStart, end: record.periodEnd }, range) === 'overlap').length;

    return {
      id: family.id,
      name: family.name,
      kind: family.kind,
      ...(family.note === undefined ? {} : { note: family.note }),
      sources,
      latestCollection: latestOf(sources),
      quotaLane: family.lanes.quota
        ? laneAvailability(quotas.length, latestObservedAt(quotas), true, family.unsupportedLaneReason, 'no quota snapshots collected')
        : laneAvailability(0, undefined, false, family.unsupportedLaneReason, 'no quota snapshots collected'),
      quotas: quotas.map(quotaView),
      balanceLane: family.lanes.balance
        ? laneAvailability(balances.length, latestObservedAt(balances), true, family.unsupportedLaneReason, 'no balance snapshots collected')
        : laneAvailability(0, undefined, false, family.unsupportedLaneReason, 'no balance snapshots collected'),
      balances: balances.map(balanceView),
      providerUsageLane: usageLaneFor(family.lanes.providerUsage, family.unsupportedLaneReason, usageRows, family.name),
      providerUsage: {
        records: usageRows.length,
        inRange: usageInRange,
        outsideRange: usageRows.length - usageInRange,
      },
      billingLane: family.lanes.billing
        ? laneAvailability(billingRows.length, latestObservedAt(billingRows), true, family.unsupportedLaneReason, 'no billing records collected')
        : laneAvailability(0, undefined, false, family.unsupportedLaneReason, 'no billing records collected'),
      billing: {
        costReports: costReports.length,
        costReportsInRange: inRangeCount(costReports, range),
        invoices: invoices.length,
        invoicesInRange: inRangeCount(invoices, range),
        ...(family.lanes.billing ? {} : { unsupportedReason: NO_BILLING_COLLECTOR }),
      },
    };
  });

  const consumerCards = CONSUMER_SUBSCRIPTION_FAMILIES.map((family): ProviderCard | undefined => {
    const sources = sourceStatusFor(family.sourceIds);
    if (sources.length === 0) return undefined;
    const latest = latestOf(sources);
    const quotaLane: LaneAvailability =
      latest === undefined
        ? { state: 'no_data', text: 'collector has not reported yet', tone: 'unavailable' }
        : latest.status === 'unavailable'
          ? { state: 'unavailable', text: 'collector unavailable', tone: 'unavailable' }
          : { state: 'known', text: `collector reported ${latest.status}`, tone: latest.tone };
    return {
      id: family.id,
      name: family.name,
      kind: family.kind,
      ...(family.note === undefined ? {} : { note: family.note }),
      sources,
      latestCollection: latest,
      quotaLane,
      quotas: [],
      balanceLane: laneAvailability(0, undefined, false, family.unsupportedLaneReason, 'no balance snapshots collected'),
      balances: [],
      providerUsageLane: { state: 'unavailable', text: NO_PROVIDER_USAGE_COLLECTOR, tone: 'unavailable' },
      providerUsage: { records: 0, inRange: 0, outsideRange: 0 },
      billingLane: { state: 'unavailable', text: NO_BILLING_COLLECTOR, tone: 'unavailable' },
      billing: { costReports: 0, costReportsInRange: 0, invoices: 0, invoicesInRange: 0, unsupportedReason: NO_BILLING_COLLECTOR },
    };
  }).filter((card): card is ProviderCard => card !== undefined);

  return [...cards, ...consumerCards];
};

/** One-line collection summary for the Overview health strip. */
export const providerCollectionSummary = (card: ProviderCard): FieldText => {
  const latest = card.latestCollection;
  if (latest === undefined) return noDataField();
  return {
    state: latest.status === 'unavailable' ? 'unavailable' : 'known',
    text: `${latest.statusText} · ${latest.finishedAtText}`,
  };
};

/** Lane availability as a renderable field (states are a subset of FieldState). */
export const laneField = (lane: LaneAvailability): FieldText => ({ state: lane.state, text: lane.text });

export const providerUsageSummaryField = (card: ProviderCard): FieldText =>
  card.providerUsageLane.state === 'known'
    ? {
        state: 'known',
        text: `${formatCount(card.providerUsage.inRange)} in range / ${formatCount(card.providerUsage.records)} known`,
      }
    : laneField(card.providerUsageLane);

export const billingSummaryField = (card: ProviderCard): FieldText => {
  const total = card.billing.costReports + card.billing.invoices;
  if (total === 0) return card.billingLane.state === 'known' ? noDataField() : laneField(card.billingLane);
  return {
    state: 'known',
    text: `${formatCount(card.billing.costReportsInRange)} cost-report / ${formatCount(card.billing.invoicesInRange)} invoice in range`,
  };
};

export const unresolvedProviderLane = (): FieldText => unavailableField();
