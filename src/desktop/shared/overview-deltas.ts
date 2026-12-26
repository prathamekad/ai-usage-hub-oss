/**
 * Comparable-period headline changes. These are local-history estimates only:
 * no provider-reported usage is added, and missing metrics never imply zero.
 */
import type { Metric } from '../../domain/availability.ts';
import type { DashboardSnapshot } from '../../application/snapshot.ts';
import { estimateApiEquivalentCost } from '../../metrics/api-equivalent-cost.ts';
import { localTokenTotals } from './display.ts';

export type DeltaTone = 'positive' | 'negative' | 'neutral';
export interface HeadlineDelta {
  readonly label: string;
  readonly tone: DeltaTone;
  readonly title: string;
}
export interface OverviewDeltas {
  readonly total: HeadlineDelta;
  readonly cacheShare: HeadlineDelta;
  readonly estimatedCost: HeadlineDelta;
  readonly providers: HeadlineDelta;
}

const unavailable = (reason: string): HeadlineDelta => ({
  label: 'No prior comparison', tone: 'neutral', title: reason,
});
const value = (metric: Metric<number>): number | undefined =>
  metric.state === 'known' && Number.isFinite(metric.value) ? metric.value : undefined;
const close = (a: number, b: number): boolean => Math.abs(a - b) < 1e-10;

const percentDelta = (
  current: number | undefined,
  previous: number | undefined,
  increaseIsGood: boolean,
  metric: string,
): HeadlineDelta => {
  if (current === undefined || previous === undefined) {
    return unavailable(metric + ': comparable measured history is unavailable.');
  }
  if (close(current, previous)) {
    return { label: 'No change', tone: 'neutral', title: metric + ': no change vs previous period.' };
  }
  if (previous === 0) {
    return {
      label: 'New activity', tone: 'neutral',
      title: metric + ': previous period was zero; percent change is undefined.',
    };
  }
  const delta = ((current - previous) / previous) * 100;
  const up = delta > 0;
  return {
    label: (up ? '▲ +' : '▼ −') + Math.abs(delta).toFixed(1) + '%',
    tone: (up === increaseIsGood) ? 'positive' : 'negative',
    title: metric + ': ' + current.toLocaleString('en-US') + ' vs ' +
      previous.toLocaleString('en-US') + ' in the preceding equal-length period.',
  };
};

const shareDelta = (current: number | undefined, previous: number | undefined): HeadlineDelta => {
  if (current === undefined || previous === undefined) {
    return unavailable('Cache-read share is unavailable in one or both periods.');
  }
  const points = (current - previous) * 100;
  if (Math.abs(points) < 0.05) {
    return { label: 'No change', tone: 'neutral', title: 'Cache-read share is unchanged.' };
  }
  return {
    label: (points > 0 ? '▲ +' : '▼ −') + Math.abs(points).toFixed(1) + ' pp',
    tone: points > 0 ? 'positive' : 'negative',
    title: 'Cache-read efficiency: ' + (current * 100).toFixed(1) + '% vs ' +
      (previous * 100).toFixed(1) + '% in the previous period (percentage points).',
  };
};

export const buildOverviewDeltas = (
  current: DashboardSnapshot,
  prior: DashboardSnapshot | undefined,
): OverviewDeltas => {
  const providers: HeadlineDelta = {
    label: 'History unavailable',
    tone: 'neutral',
    title: 'Active providers is a latest-state metric; historical point-in-time provider counts are not stored.',
  };
  if (prior === undefined) {
    const absent = unavailable('Previous-period snapshot could not be loaded.');
    return { total: absent, cacheShare: absent, estimatedCost: absent, providers };
  }
  const totalCurrent = value(localTokenTotals(current.localUsage.byAgent).total);
  const totalPrior = value(localTokenTotals(prior.localUsage.byAgent).total);
  const cacheCurrent = value(current.localUsage.cache.cacheReadShare);
  const cachePrior = value(prior.localUsage.cache.cacheReadShare);
  const costCurrent = estimateApiEquivalentCost(current.localUsage.byModel);
  const costPrior = estimateApiEquivalentCost(prior.localUsage.byModel);
  const currentCoverage = value(costCurrent.coverageShare);
  const priorCoverage = value(costPrior.coverageShare);
  const comparableCoverage = currentCoverage !== undefined && priorCoverage !== undefined &&
    currentCoverage >= 0.9 && priorCoverage >= 0.9 &&
    Math.abs(currentCoverage - priorCoverage) <= 0.05;
  const costDelta = comparableCoverage
    ? percentDelta(value(costCurrent.estimatedUsd), value(costPrior.estimatedUsd), false, 'Priced API-equivalent subtotal')
    : unavailable('API-equivalent cost coverage is missing, below 90%, or differs by over 5 percentage points.');
  return {
    total: percentDelta(totalCurrent, totalPrior, true, 'Local tokens'),
    cacheShare: shareDelta(cacheCurrent, cachePrior),
    estimatedCost: costDelta,
    providers,
  };
};

