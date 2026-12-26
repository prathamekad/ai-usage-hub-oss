/**
 * Overview read model.
 *
 * Uses only the existing `UsageSummary` lanes:
 *  - `byAgent`   headline cards (one row per agent, already the non-duplicating
 *                headline grain chosen by summarize())
 *  - `byDay`     the daily chart (daily grain only)
 *  - `byModel`   top models
 * Provider health is derived from `providerState`, `providerUsage`, `billing`
 * and `collection` runs. Nothing is summed across lanes, and a missing day is a
 * gap rather than a zero.
 */

import { known, mergeAvailability, notApplicable, notProvided, sumMetrics } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import { estimateApiEquivalentCost, estimateApiEquivalentModelCost } from '../../metrics/api-equivalent-cost.ts';
import type { DashboardSnapshot } from '../../application/snapshot.ts';
import type { UsageSummary, SummaryRow } from '../../storage/query.ts';
import { localCostDisplay, localTokenTotals } from './display.ts';
import type { LocalCostDisplay } from './display.ts';
import type { DashboardRange } from './ranges.ts';
import { dayKeysInRange } from './ranges.ts';
import type { FieldText } from './common.ts';
import { compactCountField, fieldText, knownMax, percentField } from './common.ts';
import type { ProviderCard } from './providers.ts';
import { buildProviderCards } from './providers.ts';

export const TOP_MODEL_LIMIT = 8;

export interface DailyPoint {
  readonly day: string;
  /** False when no observation exists for that day at all (a gap, not a zero). */
  readonly hasObservation: boolean;
  readonly total: Metric<number>;
  readonly input: Metric<number>;
  readonly output: Metric<number>;
}

export interface BarRow {
  readonly key: string;
  readonly label: string;
  /** Raw metric for chart scaling; display text stays separate. */
  readonly value: Metric<number>;
  readonly tokens: FieldText;
  readonly share: FieldText;
  readonly agents: readonly string[];
  readonly observations: number;
}

export interface ModelCostRow {
  readonly key: string;
  readonly label: string;
  readonly estimate: FieldText;
  readonly minimum: FieldText;
  readonly maximum: FieldText;
  readonly estimateBasis: 'fixed_rates' | 'midpoint_of_unresolved_tiers';
  readonly source?: string;
  readonly pricingDate: string;
}

export interface OverviewModel {
  readonly range: DashboardRange;
  readonly generatedAt: string;
  readonly totalTokens: FieldText;
  readonly inputTokens: FieldText;
  readonly outputTokens: FieldText;
  readonly cacheReadTokens: FieldText;
  readonly cacheReadShare: FieldText;
  readonly actualCost: FieldText;
  readonly estimatedCost: FieldText;
  readonly apiEquivalentCost: {
    readonly estimate: FieldText;
    readonly minimum: FieldText;
    readonly maximum: FieldText;
    readonly estimateBasis: 'fixed_rates' | 'midpoint_of_unresolved_tiers';
    readonly coverage: FieldText;
    readonly complete: boolean;
    readonly unpricedModels: readonly string[];
    readonly pricingDate: string;
  };
  readonly cost: LocalCostDisplay;
  readonly daily: readonly DailyPoint[];
  readonly dailyKnownMax: number;
  readonly dailyDaysWithObservation: number;
  readonly agents: readonly BarRow[];
  readonly topModels: readonly BarRow[];
  readonly modelCosts: readonly ModelCostRow[];
  readonly modelCount: number;
  readonly additionalModels: number;
  readonly providerCards: readonly ProviderCard[];
  readonly skippedObservations: number;
  readonly hasLocalData: boolean;
}

const shareText = (part: Metric<number>, whole: Metric<number>): FieldText => {
  if (part.state !== 'known' || whole.state !== 'known') {
    return { state: mergeAvailability([part.state, whole.state]), text: 'share unavailable' };
  }
  if (whole.value <= 0) return { state: notApplicable<number>().state, text: 'n/a' };
  return percentField(known(part.value / whole.value));
};

const barRow = (row: SummaryRow, whole: Metric<number>): BarRow => ({
  key: row.key,
  label: row.label,
  value: row.tokens.total,
  tokens: compactCountField(row.tokens.total),
  share: shareText(row.tokens.total, whole),
  agents: row.agents,
  observations: row.observations,
});

export const buildDailySeries = (summary: UsageSummary, range: DashboardRange): readonly DailyPoint[] => {
  const rowsByDay = new Map<string, SummaryRow>();
  for (const row of summary.byDay) rowsByDay.set(row.key, row);
  return dayKeysInRange(range).map((day): DailyPoint => {
    const row = rowsByDay.get(day);
    if (row === undefined) {
      // No observation for this day: a gap. Never a zero.
      return {
        day,
        hasObservation: false,
        total: notProvided<number>(),
        input: notProvided<number>(),
        output: notProvided<number>(),
      };
    }
    return {
      day,
      hasObservation: true,
      total: row.tokens.total,
      input: row.tokens.input,
      output: row.tokens.output,
    };
  });
};

export const buildOverviewModel = (snapshot: DashboardSnapshot, range: DashboardRange): OverviewModel => {
  const summary = snapshot.localUsage;
  const totals = localTokenTotals(summary.byAgent);
  const whole = sumMetrics(summary.byAgent.map((row) => row.tokens.total));
  const agents = summary.byAgent.map((row) => barRow(row, whole));
  const topModels = summary.byModel.slice(0, TOP_MODEL_LIMIT).map((row) => barRow(row, whole));
  const daily = buildDailySeries(summary, range);
  const knownTotals = daily
    .map((point) => point.total)
    .filter((metric): metric is { state: 'known'; value: number } => metric.state === 'known')
    .map((metric) => metric.value);
  const apiEquivalent = estimateApiEquivalentCost(summary.byModel);
  const modelCosts = summary.byModel
    .map((row) => ({ row, estimate: estimateApiEquivalentModelCost(row) }))
    .filter(
      (entry) =>
        entry.estimate.priced &&
        entry.estimate.estimatedUsd.state === 'known' &&
        entry.estimate.minimumUsd.state === 'known' &&
        entry.estimate.maximumUsd.state === 'known',
    )
    .sort((left, right) => {
      const leftValue =
        left.estimate.estimatedUsd.state === 'known' ? left.estimate.estimatedUsd.value : -1;
      const rightValue =
        right.estimate.estimatedUsd.state === 'known' ? right.estimate.estimatedUsd.value : -1;
      return rightValue - leftValue;
    })
    .slice(0, 6)
    .map(({ row, estimate }): ModelCostRow => ({
      key: row.key,
      label: row.label,
      estimate: fieldText(estimate.estimatedUsd, (value) => '$' + value.toFixed(2)),
      minimum: fieldText(estimate.minimumUsd, (value) => '$' + value.toFixed(2)),
      maximum: fieldText(estimate.maximumUsd, (value) => '$' + value.toFixed(2)),
      estimateBasis: estimate.estimateBasis,
      source: estimate.source,
      pricingDate: estimate.pricingDate,
    }));

  return {
    range,
    generatedAt: snapshot.metadata.generatedAt,
    totalTokens: compactCountField(totals.total),
    inputTokens: compactCountField(totals.input),
    outputTokens: compactCountField(totals.output),
    cacheReadTokens: compactCountField(sumMetrics(summary.byAgent.map((row) => row.tokens.cacheRead))),
    cacheReadShare: percentField(summary.cache.cacheReadShare),
    actualCost: fieldText(
      sumMetrics(summary.byAgent.map((row) => row.actualCostUsd)),
      (value) => '$' + value.toFixed(4),
    ),
    estimatedCost: fieldText(
      sumMetrics(summary.byAgent.map((row) => row.estimatedCostUsd)),
      (value) => '$' + value.toFixed(4),
    ),
    apiEquivalentCost: {
      estimate: fieldText(apiEquivalent.estimatedUsd, (value) => '$' + value.toFixed(2)),
      minimum: fieldText(apiEquivalent.minimumUsd, (value) => '$' + value.toFixed(2)),
      maximum: fieldText(apiEquivalent.maximumUsd, (value) => '$' + value.toFixed(2)),
      estimateBasis: apiEquivalent.estimateBasis,
      coverage: percentField(apiEquivalent.coverageShare),
      complete: apiEquivalent.complete,
      unpricedModels: apiEquivalent.unpricedModels,
      pricingDate: apiEquivalent.pricingDate,
    },
    cost: localCostDisplay(summary.byAgent),
    daily,
    dailyKnownMax: knownMax(knownTotals),
    dailyDaysWithObservation: daily.filter((point) => point.hasObservation).length,
    agents,
    topModels,
    modelCosts,
    modelCount: summary.byModel.length,
    additionalModels: Math.max(0, summary.byModel.length - topModels.length),
    providerCards: buildProviderCards(snapshot, range),
    skippedObservations: summary.skippedObservations,
    hasLocalData: summary.byAgent.length > 0,
  };
};
