/**
 * Usage page read model: two permanently separate lanes.
 *
 *  - Local observed usage: the existing `UsageSummary` (agent/model/project
 *    headline rows, daily rows for the chart, session rows in their own table,
 *    cache metrics and source-selection diagnostics).
 *  - Provider-reported organization usage: `StoredProviderUsageRecord` rows,
 *    filtered by the selected range through period overlap.
 *
 * The two lanes are built by two functions that never see each other's input and
 * neither returns a combined figure. Daily and session grains are reported in
 * separate tables because they describe the same usage at different
 * resolutions — summing them would double count.
 */

import { known, mergeAvailability, notApplicable, sumMetrics } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import type { DashboardSnapshot } from '../../application/snapshot.ts';
import type { SummaryRow, SourceSelection, UsageSummary } from '../../storage/query.ts';
import type { CacheMetrics } from '../../metrics/cache.ts';
import { estimateApiEquivalentModelCost } from '../../metrics/api-equivalent-cost.ts';
import type { StoredProviderUsageRecord } from '../../storage/provider-usage-rows.ts';
import { localCostDisplay } from './display.ts';
import type { LocalCostDisplay } from './display.ts';
import type { DashboardRange } from './ranges.ts';
import { MS_PER_DAY, periodRangeStatus } from './ranges.ts';
import { parsePeriodBoundary } from './ranges.ts';
import type { FieldText } from './common.ts';
import { compactCountField, fieldText, formatCount, formatIsoDay, formatSystemStamp, knownMax, percentField, ratioField, textField } from './common.ts';
import type { DailyPoint } from './overview.ts';
import { buildDailySeries } from './overview.ts';

export interface SummaryTableRow {
  readonly key: string;
  readonly label: string;
  readonly agents: readonly string[];
  /** Raw total token metric, used for chart scaling; display text stays separate. */
  readonly rawValue: Metric<number>;
  readonly tokens: FieldText;
  readonly input: FieldText;
  readonly output: FieldText;
  readonly cacheRead: FieldText;
  readonly cacheWrite: FieldText;
  readonly estimatedCost: FieldText;
  readonly actualCost: FieldText;
  readonly costLabel: LocalCostDisplay['label'];
  readonly apiEquivalentCost: {
    readonly estimate: FieldText;
    readonly minimum: FieldText;
    readonly maximum: FieldText;
    readonly priced: boolean;
    readonly estimateBasis: 'fixed_rates' | 'midpoint_of_unresolved_tiers';
    readonly source?: string;
    readonly pricingDate: string;
  };
  readonly observations: number;
  /** Share of the known local total, when both sides are known. */
  readonly share: FieldText;
}

export interface CacheMetricRow {
  readonly id: string;
  readonly label: string;
  readonly note: string;
  readonly value: FieldText;
}

export interface LocalUsageModel {
  readonly range: DashboardRange;
  readonly hasData: boolean;
  readonly headline: {
    readonly totalTokens: FieldText;
    readonly inputTokens: FieldText;
    readonly outputTokens: FieldText;
    readonly cacheReadTokens: FieldText;
    readonly cacheReadShare: FieldText;
    readonly observations: number;
  };
  readonly daily: readonly DailyPoint[];
  readonly dailyKnownMax: number;
  readonly dailyDaysWithObservation: number;
  readonly agents: readonly SummaryTableRow[];
  readonly models: readonly SummaryTableRow[];
  readonly projects: readonly SummaryTableRow[];
  /** Session grain only — never combined with the daily rows or the headline. */
  readonly sessions: readonly SummaryTableRow[];
  readonly cache: readonly CacheMetricRow[];
  readonly selections: readonly SourceSelection[];
  readonly skippedObservations: number;
}

export interface ProviderUsageRow {
  readonly key: string;
  readonly provider: string;
  readonly account: FieldText;
  readonly periodText: string;
  readonly model: FieldText;
  readonly serviceTier: FieldText;
  readonly inputUncached: FieldText;
  readonly providerInputTotal: FieldText;
  readonly cacheRead: FieldText;
  readonly cacheWrite: FieldText;
  readonly output: FieldText;
  readonly total: FieldText;
  readonly modelRequests: FieldText;
  readonly webSearchRequests: FieldText;
  readonly provenance: string;
  readonly confidence: string;
  readonly observedAtText: string;
}

export interface ProviderUsageLaneModel {
  readonly range: DashboardRange;
  readonly rows: readonly ProviderUsageRow[];
  readonly totalRecords: number;
  readonly inRange: number;
  readonly outsideRange: number;
  readonly providers: readonly string[];
  readonly hasData: boolean;
}

const shareText = (part: Metric<number>, whole: Metric<number>): FieldText => {
  if (part.state !== 'known' || whole.state !== 'known') {
    return { state: mergeAvailability([part.state, whole.state]), text: 'share unavailable' };
  }
  if (whole.value <= 0) return { state: notApplicable<number>().state, text: 'n/a' };
  return percentField(known(part.value / whole.value));
};

/**
 * Local USD costs follow the same four-decimal display precision as Overview.
 * Costs are never compacted; token and request counts use the shared compact
 * count formatter (`compactCountField`) instead.
 */
const usdCostField = (metric: Metric<number>): FieldText => fieldText(metric, (value) => value.toFixed(4));

const distinctAgents = (rows: readonly SummaryRow[]): readonly string[] =>
  [...new Set(rows.flatMap((row) => row.agents))].sort();

const toTableRow = (row: SummaryRow, whole: Metric<number>): SummaryTableRow => {
  const cost = localCostDisplay([row]);
  const apiEquivalent = estimateApiEquivalentModelCost(row);
  return {
    key: row.key,
    label: row.label,
    agents: row.agents,
    rawValue: row.tokens.total,
    tokens: compactCountField(row.tokens.total),
    input: compactCountField(row.tokens.input),
    output: compactCountField(row.tokens.output),
    cacheRead: compactCountField(row.tokens.cacheRead),
    cacheWrite: compactCountField(row.tokens.cacheWrite),
    estimatedCost: usdCostField(row.estimatedCostUsd),
    actualCost: usdCostField(row.actualCostUsd),
    costLabel: cost.label,
    apiEquivalentCost: {
      estimate: usdCostField(apiEquivalent.estimatedUsd),
      minimum: usdCostField(apiEquivalent.minimumUsd),
      maximum: usdCostField(apiEquivalent.maximumUsd),
      priced: apiEquivalent.priced,
      estimateBasis: apiEquivalent.estimateBasis,
      source: apiEquivalent.source,
      pricingDate: apiEquivalent.pricingDate,
    },
    observations: row.observations,
    share: shareText(row.tokens.total, whole),
  };
};

const cacheRows = (cache: CacheMetrics): readonly CacheMetricRow[] => [
  {
    id: 'fresh-input',
    label: 'Fresh input tokens',
    note: 'Input tokens processed without a cache read.',
    value: compactCountField(cache.freshInput),
  },
  {
    id: 'cache-read-share',
    label: 'Cache-read share',
    note: 'cacheRead / (cacheRead + input).',
    value: percentField(cache.cacheReadShare),
  },
  {
    id: 'effective-uncached-input',
    label: 'Effective uncached input',
    note: 'input + cacheWrite. Not provided unless the source reports cache writes.',
    value: compactCountField(cache.effectiveUncachedInput),
  },
  {
    id: 'cache-write-to-read-ratio',
    label: 'Cache write / read ratio',
    note: 'Cache churn indicator; n/a when cache reads are a known zero.',
    value: ratioField(cache.cacheWriteToReadRatio),
  },
];

export const buildLocalUsageModel = (summary: UsageSummary, range: DashboardRange): LocalUsageModel => {
  const whole = (() => {
    const totals = summary.byAgent.map((row) => row.tokens.total);
    if (totals.length === 0) return { state: 'not_provided' as const };
    const state = mergeAvailability(totals.map((metric) => metric.state));
    if (state !== 'known') return { state } as Metric<number>;
    let sum = 0;
    for (const metric of totals) {
      if (metric.state === 'known') sum += metric.value;
    }
    return known(sum);
  })();

  const daily = buildDailySeries(summary, range);
  const dailyKnownTotals = daily
    .map((point) => point.total)
    .filter((metric): metric is { state: 'known'; value: number } => metric.state === 'known')
    .map((metric) => metric.value);

  const headlineObservations = summary.byAgent.reduce((total, row) => total + row.observations, 0);

  return {
    range,
    hasData: summary.byAgent.length > 0 || summary.bySession.length > 0,
    headline: {
      totalTokens: compactCountField(whole),
      inputTokens: compactCountField(sumMetrics(summary.byAgent.map((row) => row.tokens.input))),
      outputTokens: compactCountField(sumMetrics(summary.byAgent.map((row) => row.tokens.output))),
      cacheReadTokens: compactCountField(sumMetrics(summary.byAgent.map((row) => row.tokens.cacheRead))),
      cacheReadShare: percentField(summary.cache.cacheReadShare),
      observations: headlineObservations,
    },
    daily,
    dailyKnownMax: knownMax(dailyKnownTotals),
    dailyDaysWithObservation: daily.filter((point) => point.hasObservation).length,
    agents: summary.byAgent.map((row) => toTableRow(row, whole)),
    models: summary.byModel.map((row) => toTableRow(row, whole)),
    projects: summary.byProject.map((row) => toTableRow(row, whole)),
    sessions: summary.bySession.map((row) => toTableRow(row, whole)),
    cache: cacheRows(summary.cache),
    selections: summary.selections,
    skippedObservations: summary.skippedObservations,
  };
};

/** `2026-09-01` for a single UTC day, otherwise `start to end`. Never fabricates. */
export const describeProviderPeriod = (start: string, end: string): string => {
  const startBoundary = parsePeriodBoundary(start);
  const endBoundary = parsePeriodBoundary(end);
  if (startBoundary === undefined && endBoundary === undefined) return 'period not provided';
  if (startBoundary !== undefined && endBoundary !== undefined) {
    if (startBoundary.kind === 'instant' && endBoundary.kind === 'instant' && endBoundary.ms - startBoundary.ms === MS_PER_DAY) {
      return `${formatIsoDay(start)} (UTC day)`;
    }
    if (startBoundary.kind === 'date_key' && endBoundary.kind === 'date_key' && startBoundary.ms === endBoundary.ms) {
      return formatIsoDay(start);
    }
    return `${formatIsoDay(start)} to ${formatIsoDay(end)}`;
  }
  if (startBoundary !== undefined) return `from ${formatIsoDay(start)} (end not provided)`;
  return `to ${formatIsoDay(end)} (start not provided)`;
};

const toProviderUsageRow = (record: StoredProviderUsageRecord): ProviderUsageRow => ({
  key: record.naturalKey,
  provider: record.provider,
  account: textField(record.account),
  periodText: describeProviderPeriod(record.periodStart, record.periodEnd),
  model: textField(record.model),
  serviceTier: textField(record.serviceTier),
  inputUncached: compactCountField(record.tokens.input),
  providerInputTotal: compactCountField(record.providerInputTotal),
  cacheRead: compactCountField(record.tokens.cacheRead),
  cacheWrite: compactCountField(record.tokens.cacheWrite),
  output: compactCountField(record.tokens.output),
  total: compactCountField(record.tokens.total),
  modelRequests: compactCountField(record.modelRequests),
  webSearchRequests: compactCountField(record.webSearchRequests),
  provenance: record.provenance,
  confidence: record.confidence,
  observedAtText: formatSystemStamp(record.observedAt),
});

/** Rows whose period is not fully known are kept, never silently dropped. */
export const buildProviderUsageLane = (
  records: readonly StoredProviderUsageRecord[],
  range: DashboardRange,
): ProviderUsageLaneModel => {
  const rows: ProviderUsageRow[] = [];
  let outside = 0;
  for (const record of records) {
    const status = periodRangeStatus({ start: record.periodStart, end: record.periodEnd }, range);
    if (status === 'outside') {
      outside += 1;
      continue;
    }
    rows.push(toProviderUsageRow(record));
  }
  const providers = [...new Set(rows.map((row) => row.provider))].sort();
  return {
    range,
    rows,
    totalRecords: records.length,
    inRange: rows.length,
    outsideRange: outside,
    providers,
    hasData: rows.length > 0,
  };
};

export const usageObservationCount = (model: LocalUsageModel): number => model.headline.observations;

export const emptyLocalUsageNote = (): string =>
  'No local usage observations in the selected range. Collection status is on the Providers page.';

export const rangeExcludedNote = (count: number): string =>
  `${formatCount(count)} provider-reported record${count === 1 ? '' : 's'} outside the selected range.`;
