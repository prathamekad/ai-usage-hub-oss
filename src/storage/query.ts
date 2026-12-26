/**
 * Read path: preferred-source selection and summaries.
 *
 * ## Source selection (cross-source dedup)
 * Two collectors can describe the same agent (ccusage parses Claude/Codex/
 * OpenCode/Hermes logs; the Hermes collector reads the Hermes state database
 * directly). Storing both is honest, but *summing* both would double count.
 *
 * Rule: for every agent, the source with the lowest `collector_priority` that
 * has any data in the queried range wins; other sources for that agent are
 * reported as skipped, never silently dropped. Priority is declared per
 * collector (`hermes-statedb` = 10 beats `ccusage` = 20 for Hermes because it
 * reads Hermes' own accounting rather than a parse of it).
 *
 * ## Cost aggregation rule
 * For a (agent, period) group, the aggregate observation (model = not
 * applicable) carries the row-level cost and the model observations carry
 * per-model costs when the source priced them. Period cost therefore sums the
 * aggregate observations when present, and only falls back to summing model
 * costs when the source provided no row-level cost. This is a "prefer", never an
 * "add both", so a day is never double counted.
 *
 * ## Currency rule
 * `estimatedCostUsd` and `actualCostUsd` only ever sum amounts whose currency
 * is `USD`. Kiro credits (`CREDITS`) are a settlement unit with no USD rate, so
 * they are aggregated separately into `credits` and never converted or added
 * to a USD column.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { Metric } from '../domain/availability.ts';
import { known, mergeAvailability, notProvided } from '../domain/availability.ts';
import { CREDITS_CURRENCY } from '../domain/cost.ts';
import { rowToObservation } from './rows.ts';
import type { StoredObservation } from './rows.ts';
import { cacheMetrics } from '../metrics/cache.ts';
import type { CacheMetrics } from '../metrics/cache.ts';
import type { TokenCounts } from '../domain/tokens.ts';
import { formatDateKey } from '../domain/grain.ts';
import type { Grain } from '../domain/grain.ts';
import { resolveProvider } from '../attribution/provider.ts';
import { loadPerformanceEvents } from './perf-store.ts';
import type { StoredPerformanceEvent } from './perf-store.ts';
import { parseSourceInstant, type InstantWindow } from '../domain/period.ts';

export interface ObservationFilter {
  readonly from?: string;
  readonly to?: string;
  readonly rolling24h?: InstantWindow;
  readonly agents?: readonly string[];
  readonly grains?: readonly Grain[];
  readonly models?: readonly string[];
  readonly projects?: readonly string[];
}

export const loadObservations = (db: DatabaseSync, filter: ObservationFilter = {}): StoredObservation[] => {
  const conditions: string[] = [];
  const params: Record<string, string> = {};
  if (filter.from || filter.to) {
    // Phase 1 date filters are defined on daily observations only. Session
    // period keys are opaque ids and must never be compared lexicographically
    // with YYYY-MM-DD values.
    conditions.push("grain = 'daily'");
  }
  if (filter.rolling24h) {
    // Only these sources attest both ends of the interval covered by the
    // session/turn counter. A collection stamp or the last event in an
    // aggregate is not an accounting boundary. Legacy unbounded rows stay out.
    conditions.push("grain = 'session' AND source_id IN ('hermes-statedb', 't3code-antigravity', 'antigravity-native', 'codex-usage') AND started_at IS NOT NULL AND ended_at IS NOT NULL");
  }
  if (filter.from) {
    conditions.push('period_key >= $from');
    params['from'] = filter.from;
  }
  if (filter.to) {
    conditions.push('period_key <= $to');
    params['to'] = filter.to;
  }
  if (filter.agents && filter.agents.length > 0) {
    conditions.push(`agent IN (${filter.agents.map((_, index) => `$agent${index}`).join(', ')})`);
    filter.agents.forEach((agent, index) => {
      params[`agent${index}`] = agent;
    });
  }
  if (filter.grains && filter.grains.length > 0) {
    conditions.push(`grain IN (${filter.grains.map((_, index) => `$grain${index}`).join(', ')})`);
    filter.grains.forEach((grain, index) => {
      params[`grain${index}`] = grain;
    });
  }
  if (filter.models && filter.models.length > 0) {
    conditions.push(`model IN (${filter.models.map((_, index) => `$model${index}`).join(', ')})`);
    filter.models.forEach((model, index) => {
      params[`model${index}`] = model;
    });
  }
  if (filter.projects && filter.projects.length > 0) {
    conditions.push(`project_id IN (${filter.projects.map((_, index) => `$project${index}`).join(', ')})`);
    filter.projects.forEach((project, index) => {
      params[`project${index}`] = project;
    });
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const statement = db.prepare(`SELECT * FROM usage_observations ${where} ORDER BY agent, grain, period_key, model`);
  if (!filter.rolling24h) return statement.all(params).map(rowToObservation);
  const start = Date.parse(filter.rolling24h.start);
  const end = Date.parse(filter.rolling24h.end);
  const observations: StoredObservation[] = [];
  for (const row of statement.iterate(params)) {
    const first = parseSourceInstant(row['started_at'] as string);
    const last = parseSourceInstant(row['ended_at'] as string);
    if (first !== undefined && last !== undefined && first >= start && last >= first && last <= end) {
      observations.push(rowToObservation(row));
    }
  }
  return observations;
};

export interface SourceSelection {
  readonly agent: string;
  readonly selectedSourceId: string;
  readonly skippedSourceIds: readonly string[];
}

export interface SourceCoverageIssue {
  readonly agent: string;
  readonly date: string;
  readonly reason: 'ambiguous_equal_priority_sources';
  readonly sourceIds: readonly string[];
}

export interface SelectedObservations {
  readonly coverageIssues: readonly SourceCoverageIssue[];
  readonly selected: readonly StoredObservation[];
  readonly skipped: readonly StoredObservation[];
  readonly selections: readonly SourceSelection[];
}

/** Applies source precedence. For Antigravity and Hermes daily history, prefer native
 * evidence on dates it covers without hiding older ccusage-only dates.
 * Session reports retain conservative agent-wide source precedence. */
export const selectPreferredObservations = (observations: readonly StoredObservation[]): SelectedObservations => {
  // Daily overlap can be resolved only at the observed date grain. Do not
  // infer disjoint models or accounts within a date from incomplete evidence.
  const dailyScoped = (o: StoredObservation): boolean =>
    o.grain === 'daily' && (o.agent === 'antigravity' || o.agent === 'hermes');
  const scope = (o: StoredObservation): string => dailyScoped(o)
    ? JSON.stringify([o.agent, o.periodKey]) : o.agent;
  const bestPriority = new Map<string, number>();
  const hermesDailySources = new Map<string, Map<string, StoredObservation>>();
  const hermesDailySource = new Map<string, string>();
  const coverageIssues: SourceCoverageIssue[] = [];
  for (const observation of observations) {
    const key = scope(observation);
    const current = bestPriority.get(key);
    if (observation.agent === 'hermes' && dailyScoped(observation)) {
      const group = hermesDailySources.get(key) ?? new Map<string, StoredObservation>();
      const prior = group.get(observation.sourceId);
      if (!prior || observation.collectorPriority < prior.collectorPriority) group.set(observation.sourceId, observation);
      hermesDailySources.set(key, group);
    }
    if (current === undefined || observation.collectorPriority < current) {
      bestPriority.set(key, observation.collectorPriority);
    }
  }

  for (const [key, sources] of hermesDailySources) {
    const winners = [...sources.values()].filter(o => o.collectorPriority === bestPriority.get(key));
    const direct = winners.find(o => o.sourceId === 'hermes-statedb');
    if (direct || winners.length === 1) {
      hermesDailySource.set(key, (direct ?? winners[0]!).sourceId);
    } else {
      // No authority for choosing between equal-priority archival sources.
      // Withhold the day rather than present either as a verified total.
      hermesDailySource.set(key, '');
      coverageIssues.push({
        agent: 'hermes', date: winners[0]!.periodKey,
        reason: 'ambiguous_equal_priority_sources',
        sourceIds: winners.map(o => o.sourceId).sort(),
      });
    }
  }
  coverageIssues.sort((a, b) => a.date.localeCompare(b.date));
  const selected: StoredObservation[] = [];
  const skipped: StoredObservation[] = [];
  const skippedByAgent = new Map<string, Set<string>>();
  const selectedByAgent = new Map<string, Set<string>>();

  for (const observation of observations) {
    if (observation.collectorPriority === bestPriority.get(scope(observation)) &&
        (!hermesDailySource.has(scope(observation)) ||
          hermesDailySource.get(scope(observation)) === observation.sourceId)) {
      selected.push(observation);
      const set = selectedByAgent.get(observation.agent) ?? new Set<string>();
      set.add(observation.sourceId);
      selectedByAgent.set(observation.agent, set);
    } else {
      skipped.push(observation);
      const set = skippedByAgent.get(observation.agent) ?? new Set<string>();
      set.add(observation.sourceId);
      skippedByAgent.set(observation.agent, set);
    }
  }
  const selections: SourceSelection[] = [...selectedByAgent.entries()].map(([agent, sourceIds]) => ({
    agent,
    selectedSourceId: [...sourceIds].join(', '),
    skippedSourceIds: [...(skippedByAgent.get(agent) ?? new Set<string>())],
  }));
  return { selected, skipped, selections, coverageIssues };
};

export interface MetricTotals extends TokenCounts {
  readonly observations: number;
}

export interface SummaryRow {
  readonly key: string;
  readonly label: string;
  readonly agents: readonly string[];
  readonly tokens: TokenCounts;
  readonly estimatedCostUsd: Metric<number>;
  readonly actualCostUsd: Metric<number>;
  /** Kiro credits recorded as `CREDITS` actual cost; never part of the USD totals. */
  readonly credits: Metric<number>;
  readonly observations: number;
}

export interface ObservationSlice {
  readonly date: string;
  /** A cross-day interval contributes to the 24H total, but not to either day. */
  readonly unallocatedByDay?: true;
  readonly interval?: InstantWindow;
  readonly agent: string;
  readonly sourceId: string;
  readonly provider: Metric<string>;
  readonly channel: Metric<string>;
  readonly model: Metric<string>;
  readonly account: Metric<string>;
  readonly projectId?: string;
  readonly projectLabel?: string;
  readonly tokens: TokenCounts;
  readonly estimatedCostUsd: Metric<number>;
  readonly actualCostUsd: Metric<number>;
  /** Always set by `summarize`; slices synthesized elsewhere may omit it, which reads as not_provided. */
  readonly credits?: Metric<number>;
}

export interface HermesCalendarCoverage {
  readonly basis: 'cumulative_session_model_start_cohort';
  readonly timeZone: string;
  readonly rows: number;
  readonly cohortTotal: Metric<number>;
  readonly unallocated: Metric<number>;
  readonly boundedByDay: readonly {date: string; total: Metric<number>}[];
  readonly crossDayRows: number;
  readonly openOrInvalidRows: number;
  readonly unanchoredOutsideRangeRows: number;
}

export interface SessionDetailRow {
  readonly dateBasis?: 'session_start' | 'completion_or_fallback';
  readonly sessionKey: string;
  readonly sessionId: string;
  readonly agent: string;
  readonly sourceId: string;
  readonly provider: Metric<string>;
  readonly models: readonly string[];
  readonly account: Metric<string>;
  readonly projectId?: string;
  readonly projectLabel?: string;
  readonly date: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly recordedAt: string;
  readonly durationMs: number | null;
  readonly tokens: TokenCounts;
  readonly estimatedCostUsd: Metric<number>;
  readonly actualCostUsd: Metric<number>;
  readonly credits: Metric<number>;
}

export interface UsageSummary {
  readonly hermesCalendar?: HermesCalendarCoverage;
  readonly generatedAt: string;
  readonly filter: ObservationFilter;
  readonly byAgent: readonly SummaryRow[];
  readonly byModel: readonly SummaryRow[];
  readonly byDay: readonly SummaryRow[];
  readonly byProject: readonly SummaryRow[];
  readonly bySession: readonly SummaryRow[];
  readonly cache: CacheMetrics;
  readonly selections: readonly SourceSelection[];
  readonly skippedObservations: number;
  readonly coverageIssues?: readonly SourceCoverageIssue[];
  readonly observations?: readonly ObservationSlice[];
  readonly recentSessions?: readonly SessionDetailRow[];
  readonly performanceEvents?: readonly StoredPerformanceEvent[];
}

const sumMetric = (values: readonly Metric<number>[]): Metric<number> => {
  if (values.length === 0) return notProvided<number>();
  const state = mergeAvailability(values.map((value) => value.state));
  if (state !== 'known') return { state } as Metric<number>;
  return known(values.reduce((total, value) => total + (value.state === 'known' ? value.value : 0), 0));
};

const sumTokens = (observations: readonly StoredObservation[]): TokenCounts => ({
  input: sumMetric(observations.map((observation) => observation.tokens.input)),
  output: sumMetric(observations.map((observation) => observation.tokens.output)),
  reasoning: sumMetric(observations.map((observation) => observation.tokens.reasoning)),
  cacheRead: sumMetric(observations.map((observation) => observation.tokens.cacheRead)),
  cacheWrite: sumMetric(observations.map((observation) => observation.tokens.cacheWrite)),
  total: sumMetric(observations.map((observation) => observation.tokens.total)),
});

/**
 * Cost for one group, following the documented prefer-aggregate rule.
 * Only costs in `currency` (USD unless asked otherwise) are summed; costs in
 * any other unit are ignored rather than mixed in.
 * Returns `notProvided` when no cost data exists at all.
 */
export const groupCost = (
  observations: readonly StoredObservation[],
  kind: 'estimated' | 'actual',
  wholeIntervals = false,
  currency = 'USD',
): Metric<number> => {
  const costsFor = (observation: StoredObservation) => {
    const cost = kind === 'estimated' ? observation.estimatedCost : observation.actualCost;
    return cost?.currency === currency ? cost : null;
  };

  const withCost = observations.filter((observation) => costsFor(observation) !== null);
  if (withCost.length === 0) return notProvided<number>();
  if (wholeIntervals) return sumMetric(withCost.map(observation => costsFor(observation)!.amount));

  const aggregates = withCost.filter((observation) => observation.model.state !== 'known');
  const models = withCost.filter((observation) => observation.model.state === 'known');
  const source = aggregates.length > 0 ? aggregates : models;
  return sumMetric(source.map((observation) => costsFor(observation)!.amount));
};

/** Credits for one group, with the same prefer-aggregate rule as USD costs. */
export const groupCredits = (observations: readonly StoredObservation[], wholeIntervals = false): Metric<number> =>
  groupCost(observations, 'actual', wholeIntervals, CREDITS_CURRENCY);

const amountIn = (cost: StoredObservation['actualCost'], currency: string): Metric<number> =>
  cost?.currency === currency ? cost.amount : notProvided<number>();

const buildRow = (key: string, label: string, observations: readonly StoredObservation[], wholeIntervals: boolean): SummaryRow => ({
  key,
  label,
  agents: [...new Set(observations.map((observation) => observation.agent))].sort(),
  tokens: sumTokens(observations),
  estimatedCostUsd: groupCost(observations, 'estimated', wholeIntervals),
  actualCostUsd: groupCost(observations, 'actual', wholeIntervals),
  credits: groupCredits(observations, wholeIntervals),
  observations: observations.length,
});

const groupBy = <T>(items: readonly T[], keyOf: (item: T) => string | undefined): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === undefined) continue;
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return groups;
};

const resolveSliceDate = (observation: StoredObservation, timeZone?: string): string => {
  if (observation.grain === 'daily') return observation.periodKey;
  const iso = observation.agent === 'hermes' ? (observation.startedAt ?? observation.endedAt ?? observation.recordedAt) : (observation.endedAt ?? observation.startedAt ?? observation.recordedAt);
  const parsed = Date.parse(iso);
  if (Number.isFinite(parsed)) {
    return formatDateKey(parsed, observation.agent === 'hermes' ? timeZone ?? 'Asia/Kolkata' : timeZone);
  }
  return observation.periodKey;
};

const rollingDay = (observation: StoredObservation, timeZone?: string): string | undefined => {
  const start = formatDateKey(Date.parse(observation.startedAt!), timeZone);
  return start === formatDateKey(Date.parse(observation.endedAt!), timeZone) ? start : undefined;
};

const toObservationSlice = (observation: StoredObservation, timeZone?: string, rolling = false): ObservationSlice => {
  const resolvedProvider = resolveProvider({
    reported: observation.provider,
    agent: observation.agent,
    model: observation.model.state === 'known' ? observation.model.value : undefined,
  });
  return {
    date: rolling ? formatDateKey(Date.parse(observation.startedAt!), timeZone) : resolveSliceDate(observation, timeZone),
    ...(rolling ? {
      interval: { start: observation.startedAt!, end: observation.endedAt! },
      ...(rollingDay(observation, timeZone) === undefined ? { unallocatedByDay: true as const } : {}),
    } : {}),
    agent: observation.agent,
    sourceId: observation.sourceId,
    provider: resolvedProvider.provider,
    channel: observation.channel,
    model: observation.model,
    account: observation.account,
    ...(observation.project === null
      ? {}
      : {
          projectId: observation.project.projectId,
          projectLabel: observation.project.label,
        }),
    tokens: observation.tokens,
    estimatedCostUsd: amountIn(observation.estimatedCost, 'USD'),
    actualCostUsd: amountIn(observation.actualCost, 'USD'),
    credits: amountIn(observation.actualCost, CREDITS_CURRENCY),
  };
};

const loadScopedSessionObservations = (db: DatabaseSync, filter: ObservationFilter): readonly StoredObservation[] => {
  if (filter.grains && !filter.grains.includes('session')) return [];
  return selectPreferredObservations(loadObservations(db, {
    grains: ['session'],
    ...(filter.agents === undefined ? {} : { agents: filter.agents }),
    ...(filter.models === undefined ? {} : { models: filter.models }),
    ...(filter.projects === undefined ? {} : { projects: filter.projects }),
  })).selected;
};

const inRange = (day: string, filter: ObservationFilter): boolean =>
  (!filter.from || day >= filter.from) && (!filter.to || day <= filter.to);

// Separate analytical lane: never add these totals to the daily/headline grain.
// A closed same-day interval bounds its cumulative counters to that day; an
// open, invalid or cross-day interval is not a verified request-day allocation.
// This lane covers direct Hermes session/model observations only, not archives
// or ccusage. Native first-seen cohorts need not equal session-start headlines.
const buildHermesCalendar = (
  rows: readonly StoredObservation[], filter: ObservationFilter, timeZone?: string,
): HermesCalendarCoverage | undefined => {
  const zone = timeZone ?? 'Asia/Kolkata';
  const direct = rows.filter(o => o.agent === 'hermes' && o.sourceId === 'hermes-statedb');
  if (direct.length === 0) return undefined;
  const cohort: StoredObservation[] = [];
  const unallocated: StoredObservation[] = [];
  const byDay = new Map<string, StoredObservation[]>();
  let crossDayRows = 0, openOrInvalidRows = 0, unanchoredOutsideRangeRows = 0;
  for (const o of direct) {
    const start = o.startedAt ? Date.parse(o.startedAt) : NaN;
    const end = o.endedAt ? Date.parse(o.endedAt) : NaN;
    // Without a valid start we cannot place this row in a bounded range.
    if (!Number.isFinite(start) && (filter.from || filter.to)) { unanchoredOutsideRangeRows++; continue; }
    const date = Number.isFinite(start) ? formatDateKey(start, zone) : '';
    if (date && !inRange(date, filter)) continue;
    cohort.push(o);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      openOrInvalidRows++; unallocated.push(o); continue;
    }
    if (formatDateKey(end, zone) !== date) {
      crossDayRows++; unallocated.push(o); continue;
    }
    const a = byDay.get(date) ?? []; a.push(o); byDay.set(date, a);
  }
  const total = (items: readonly StoredObservation[]): Metric<number> =>
    items.length === 0 ? known(0) : sumMetric(items.map(o => o.tokens.total));
  return {
    basis: 'cumulative_session_model_start_cohort', timeZone: zone, rows: cohort.length,
    cohortTotal: total(cohort), unallocated: total(unallocated),
    boundedByDay: [...byDay.entries()].sort(([a],[b]) => a.localeCompare(b))
      .map(([date, items]) => ({date, total: total(items)})),
    crossDayRows, openOrInvalidRows, unanchoredOutsideRangeRows,
  };
};

const buildRecentSessions = (
  observations: readonly StoredObservation[],
  timeZone?: string,
  rolling = false,
): readonly SessionDetailRow[] => {
  const grouped = groupBy(
    observations,
    (observation) => `${observation.sourceId}|${observation.agent}|${observation.periodKey}`,
  );
  const rows: SessionDetailRow[] = [];
  for (const [sessionKey, items] of grouped.entries()) {
    const first = items[0]!;
    const models = [...new Set(items.flatMap((item) => (item.model.state === 'known' ? [item.model.value] : [])))].sort();
    const resolvedProviders = items
      .map((item) =>
        resolveProvider({
          reported: item.provider,
          agent: item.agent,
          model: item.model.state === 'known' ? item.model.value : undefined,
        }).provider,
      )
      .filter((provider): provider is { state: 'known'; value: string } => provider.state === 'known');
    const provider: Metric<string> = resolvedProviders.length > 0 ? resolvedProviders[0]! : first.provider;
    const startedMs = items
      .map((item) => (item.startedAt ? Date.parse(item.startedAt) : Number.NaN))
      .filter((ms) => Number.isFinite(ms));
    const endedMs = items
      .map((item) => (item.endedAt ? Date.parse(item.endedAt) : Number.NaN))
      .filter((ms) => Number.isFinite(ms));
    const recordedMs = items
      .map((item) => Date.parse(item.recordedAt))
      .filter((ms) => Number.isFinite(ms));
    const minStart = startedMs.length > 0 ? Math.min(...startedMs) : null;
    const maxEnd = endedMs.length > 0 ? Math.max(...endedMs) : null;
    const maxRecorded = recordedMs.length > 0 ? Math.max(...recordedMs) : Date.now();
    const startedAt = minStart !== null ? new Date(minStart).toISOString() : null;
    const endedAt = maxEnd !== null ? new Date(maxEnd).toISOString() : null;
    const recordedAt = new Date(maxRecorded).toISOString();
    const durationMs = minStart !== null && maxEnd !== null && maxEnd >= minStart ? maxEnd - minStart : null;
    const projectItem = items.find((item) => item.project !== null);
    const accountItem = items.find((item) => item.account.state === 'known');
    const dateBasis = first.agent === 'hermes' && minStart !== null ? 'session_start' : 'completion_or_fallback';
    const date = formatDateKey(dateBasis === 'session_start' ? minStart! : maxEnd ?? minStart ?? maxRecorded,
      !rolling && first.agent === 'hermes' ? timeZone ?? 'Asia/Kolkata' : timeZone);

    rows.push({
      sessionKey,
      sessionId: first.sessionId.state === 'known' ? first.sessionId.value : first.periodKey,
      agent: first.agent,
      sourceId: first.sourceId,
      provider,
      models,
      account: accountItem?.account ?? first.account,
      ...(projectItem?.project
        ? {
            projectId: projectItem.project.projectId,
            projectLabel: projectItem.project.label,
          }
        : {}),
      date,
      dateBasis,
      startedAt,
      endedAt,
      recordedAt,
      durationMs,
      tokens: sumTokens(items),
      estimatedCostUsd: groupCost(items, 'estimated', rolling),
      actualCostUsd: groupCost(items, 'actual', rolling),
      credits: groupCredits(items, rolling),
    });
  }
  rows.sort((left, right) => {
    const leftStamp = left.endedAt ?? left.startedAt ?? left.recordedAt;
    const rightStamp = right.endedAt ?? right.startedAt ?? right.recordedAt;
    return rightStamp.localeCompare(leftStamp);
  });
  return rows.slice(0, 250);
};

export const summarize = (
  db: DatabaseSync,
  filter: ObservationFilter = {},
  now = () => new Date().toISOString(),
  timeZone?: string,
): UsageSummary => {
  const observations = loadObservations(db, filter);
  const { selected, skipped, selections, coverageIssues } = selectPreferredObservations(observations);
  const rolling = filter.rolling24h !== undefined;
  const summarizeRows = (key: string, label: string, rows: StoredObservation[]) => buildRow(key, label, rows, rolling);

  // Daily and session grains describe the same usage at different resolutions;
  // summing them would double count. Headline summaries use the daily grain;
  // session detail is reported separately.
  const explicitGrains = filter.grains;
  const dailySelected = explicitGrains && !explicitGrains.includes('daily') ? [] : selected.filter((observation) => observation.grain === 'daily');
  const sessionSelected = selected.filter((observation) => observation.grain === 'session');

  // Pick the highest-resolution non-duplicating headline grain per agent. A
  // partial collection may have session rows for one agent while another agent
  // has daily rows; a global daily/non-daily switch would silently hide the
  // session-only agent.
  const headline: StoredObservation[] = [];
  for (const rows of groupBy(selected, (observation) => observation.agent).values()) {
    const daily = rows.filter((observation) => observation.grain === 'daily');
    if (daily.length > 0) {
      headline.push(...daily);
      continue;
    }
    const nonSession = rows.filter((observation) => observation.grain !== 'session');
    if (nonSession.length > 0) {
      headline.push(...nonSession);
      continue;
    }
    headline.push(...rows.filter((observation) => observation.grain === 'session'));
  }

  const byAgent = [...groupBy(headline, (observation) => observation.agent).entries()]
    .map(([agent, rows]) => summarizeRows(agent, agent, rows))
    .sort((left, right) => compareByTotal(right, left));

  const byModel = [...groupBy(headline, (observation) => (observation.model.state === 'known' ? observation.model.value : undefined)).entries()]
    .map(([model, rows]) => summarizeRows(model, model, rows))
    .sort((left, right) => compareByTotal(right, left));

  const byDayGroups = filter.rolling24h
    ? groupBy(headline, observation => rollingDay(observation, timeZone))
    : groupBy(dailySelected, observation => observation.periodKey);
  const byDay = [...byDayGroups.entries()]
    .map(([day, rows]) => summarizeRows(day, day, rows))
    .sort((left, right) => (left.key < right.key ? -1 : 1));

  const byProject = [...groupBy(headline, (observation) => observation.project?.projectId).entries()]
    .map(([projectId, rows]) => summarizeRows(projectId, rows[0]?.project?.label ?? projectId, rows))
    .sort((left, right) => compareByTotal(right, left));

  const bySession = [...groupBy(sessionSelected, (observation) => observation.periodKey).entries()]
    .map(([sessionId, rows]) => summarizeRows(sessionId, sessionId, rows))
    .sort((left, right) => compareByTotal(right, left));

  const scopedSessions = filter.rolling24h ? sessionSelected : loadScopedSessionObservations(db, filter);
  const recentSessionSource = filter.from || filter.to
    ? scopedSessions.filter(o => inRange(resolveSliceDate(o, timeZone), filter))
    : scopedSessions;
  const hermesCalendar = filter.rolling24h ? undefined : buildHermesCalendar(scopedSessions, filter, timeZone);
  const perfEvents = loadPerformanceEvents(db, filter);

  return {
    generatedAt: now(),
    ...(hermesCalendar ? { hermesCalendar } : {}),
    filter,
    byAgent,
    byModel,
    byDay,
    byProject,
    bySession,
    cache: cacheMetrics(sumTokens(headline)),
    selections,
    skippedObservations: skipped.length,
    ...(coverageIssues.length > 0 ? { coverageIssues } : {}),
    observations: headline.map((observation) => toObservationSlice(observation, timeZone, rolling)),
    recentSessions: buildRecentSessions(recentSessionSource, timeZone, rolling),
    ...(perfEvents.length > 0 ? { performanceEvents: perfEvents } : {}),
  };
};

const compareByTotal = (left: SummaryRow, right: SummaryRow): number => {
  const leftValue = left.tokens.total.state === 'known' ? left.tokens.total.value : -1;
  const rightValue = right.tokens.total.state === 'known' ? right.tokens.total.value : -1;
  return leftValue - rightValue;
};
