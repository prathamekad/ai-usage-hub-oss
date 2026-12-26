/**
 * Pure performance analytics aggregator for Neon V2 Workspace 3 (`Performance`).
 *
 * Computes TTFT, visible output tokens/sec (TPS), E2E latency, reasoning
 * duration, context utilization, and compaction telemetry strictly from raw
 * normalized `performance_events` sample arrays.
 *
 * Statistical invariants:
 *  - P50 / P95 percentiles are NEVER averaged across days or groups; every
 *    group computes quantiles directly from its own raw sample array.
 *  - Metrics unavailable in a given source (e.g., TTFT and streaming TPS in
 *    Hermes state.db) remain explicitly Unavailable rather than synthesized.
 */

import { performanceEffortLanes, recordedEffort, type EffortLane } from './model-intelligence.ts';
import { known, notProvided } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import type { StoredPerformanceEvent } from '../../storage/perf-store.ts';
import type { FieldText } from './common.ts';
import { formatDateKey } from '../../domain/grain.ts';
import { dayKeysInRange, completionInRange } from './ranges.ts';
import type { DashboardRange } from './ranges.ts';

const MIN_STREAM_DURATION_MS = 50;

export interface PerformanceCoverage {
  readonly covered: number;
  readonly total: number;
  readonly pct: number;
}

export interface PerformanceTrendPoint {
  readonly date: string;
  readonly events: number;
  readonly streamingEvents: number;
  readonly tpsWeighted: number | null;
  readonly ttftP50Ms: number | null;
  readonly ttftP95Ms: number | null;
  readonly e2eP50Ms: number | null;
  readonly e2eP95Ms: number | null;
  readonly compactedCount: number;
}

export interface PerformanceGroupRow {
  readonly key: string;
  readonly label: string;
  readonly subLabel?: string;
  readonly events: number;
  readonly streamingEvents: number;
  readonly turnCompletionEvents: number;
  readonly tpsWeighted: number | null;
  readonly tpsP50: number | null;
  readonly ttftP50Ms: number | null;
  readonly ttftP95Ms: number | null;
  readonly e2eP50Ms: number | null;
  readonly e2eP95Ms: number | null;
  readonly reasoningP50Ms: number | null;
  readonly avgContextUtilPct: number | null;
  readonly compactedCount: number;
  readonly streamingCoveragePct: number;
}

export interface PerformanceSessionRow {
  readonly sessionKey: string;
  readonly displaySessionId: string;
  readonly agent: string;
  readonly sourceId: string;
  readonly model: string;
  readonly events: number;
  readonly measurementKind: 'streaming_generation' | 'turn_completion' | 'mixed';
  readonly tpsWeighted: number | null;
  readonly ttftP50Ms: number | null;
  readonly e2eP50Ms: number | null;
  readonly e2eP95Ms: number | null;
  readonly avgContextUtilPct: number | null;
  readonly compactedCount: number;
  readonly latestAt: string | null;
}

export type SourceCapabilitySupport = 'supported' | 'partial' | 'unavailable';

export interface SourceCapabilityMatrixRow {
  readonly sourceId: string;
  readonly label: string;
  readonly tokens: boolean;
  readonly cacheSplit: boolean;
  readonly reasoningSplit: boolean;
  readonly timestamps: boolean;
  readonly streamingTtftTps: boolean;
  readonly ttftSupport: SourceCapabilitySupport;
  readonly visibleTpsSupport: SourceCapabilitySupport;
  readonly e2eSupport: SourceCapabilitySupport;
  readonly reasoningTimingSupport: SourceCapabilitySupport;
  readonly contextSupport: SourceCapabilitySupport;
  readonly compactionSupport: SourceCapabilitySupport;
  readonly evidenceNote: string;
}

export interface PerformanceWorkspaceViewModel {
  readonly streamingMetricsAvailable: boolean;
  readonly latencyMetricsAvailable: boolean;
  readonly tokensPerSecond: FieldText;
  readonly tokensPerSecondP50: number | null;
  readonly tokensPerSecondP95: number | null;
  readonly tokensPerSecondCoverage: PerformanceCoverage;
  readonly timeToFirstToken: FieldText;
  readonly ttftMeanMs: number | null;
  readonly ttftP50Ms: number | null;
  readonly ttftP95Ms: number | null;
  readonly ttftCoverage: PerformanceCoverage;
  readonly p50Latency: FieldText;
  readonly p95Latency: FieldText;
  readonly e2eMeanMs: number | null;
  readonly e2eP50Ms: number | null;
  readonly e2eP95Ms: number | null;
  readonly e2eCoverage: PerformanceCoverage;
  readonly streamingE2eP50Ms: number | null;
  readonly turnCompletionE2eP50Ms: number | null;
  readonly reasoningDurationP50Ms: number | null;
  readonly reasoningDurationCoverage: PerformanceCoverage;
  readonly contextUtilAvgPct: number | null;
  readonly contextUtilP95Pct: number | null;
  readonly contextUtilCoverage: PerformanceCoverage;
  readonly compactionCount: number;
  readonly compactedSessions: number;
  readonly totalEvents: number;
  readonly streamingEvents: number;
  readonly turnCompletionEvents: number;
  readonly reason: string;
  readonly dailyTrend: readonly PerformanceTrendPoint[];
  readonly byModel: readonly PerformanceGroupRow[];
  readonly byAgent: readonly PerformanceGroupRow[];
  readonly byProvider: readonly PerformanceGroupRow[];
  readonly byReasoningEffort: readonly PerformanceGroupRow[];
  readonly effortLanes: readonly EffortLane[];
  readonly recentSessions: readonly PerformanceSessionRow[];
  readonly measurableVolume: {
    readonly observedSessions: number;
    readonly sessionsWithDuration: number;
    readonly avgDurationMs: number | null;
    readonly p50SessionSpanMs: number | null;
    readonly p95SessionSpanMs: number | null;
    readonly orgModelRequests: number | null;
    readonly tokensPerSession: number | null;
  };
  readonly collectorCapabilities: readonly SourceCapabilityMatrixRow[];
}

export const percentileRaw = (sortedAsc: readonly number[], p: number): number | null => {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor((sortedAsc.length - 1) * (p / 100))));
  return sortedAsc[idx] ?? null;
};

const meanRaw = (values: readonly number[]): number | null =>
  values.length > 0 ? values.reduce((s, v) => s + v, 0) / values.length : null;

const formatShortDur = (ms: number | null): FieldText => {
  if (ms === null || !Number.isFinite(ms)) return { state: 'not_provided', text: 'Unavailable' };
  if (ms < 1000) return { state: 'known', text: `${Math.round(ms)}ms` };
  if (ms < 60_000) return { state: 'known', text: `${(ms / 1000).toFixed(2)}s` };
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return { state: 'known', text: `${mins}m ${secs}s` };
};

const formatTpsText = (tps: number | null): FieldText => {
  if (tps === null || !Number.isFinite(tps) || tps <= 0) {
    return { state: 'not_provided', text: 'Unavailable' };
  }
  return { state: 'known', text: `${tps.toFixed(1)} tok/s` };
};

const summarizeGroupEvents = (events: readonly StoredPerformanceEvent[]): {
  streamingEvents: number;
  turnCompletionEvents: number;
  tpsWeighted: number | null;
  tpsP50: number | null;
  tpsP95: number | null;
  tpsCovered: number;
  ttftMeanMs: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  ttftCovered: number;
  e2eMeanMs: number | null;
  e2eP50Ms: number | null;
  e2eP95Ms: number | null;
  e2eCovered: number;
  streamingE2eP50Ms: number | null;
  turnCompletionE2eP50Ms: number | null;
  reasoningP50Ms: number | null;
  reasoningCovered: number;
  ctxAvgPct: number | null;
  ctxP95Pct: number | null;
  ctxCovered: number;
  compactedCount: number;
} => {
  const ttfts: number[] = [];
  const tpsList: number[] = [];
  const e2es: number[] = [];
  const streamingE2es: number[] = [];
  const turnE2es: number[] = [];
  const reasonDurs: number[] = [];
  const ctxUtils: number[] = [];

  let streamingEvents = 0;
  let turnCompletionEvents = 0;
  let sumVisTokens = 0;
  let sumGenMs = 0;
  let compactedCount = 0;

  for (const ev of events) {
    if (ev.measurementKind === 'streaming_generation') streamingEvents += 1;
    else turnCompletionEvents += 1;

    if (ev.ttftMs !== null && ev.ttftMs > 0) ttfts.push(ev.ttftMs);
    if (ev.e2eLatencyMs !== null && ev.e2eLatencyMs > 0) {
      e2es.push(ev.e2eLatencyMs);
      if (ev.measurementKind === 'streaming_generation') streamingE2es.push(ev.e2eLatencyMs);
      else turnE2es.push(ev.e2eLatencyMs);
    }
    if (ev.reasoningDurationMs !== null && ev.reasoningDurationMs > 0) {
      reasonDurs.push(ev.reasoningDurationMs);
    }
    if (
      ev.visibleOutputTokens !== null &&
      ev.visibleOutputTokens > 0 &&
      ev.generationDurationMs !== null &&
      ev.generationDurationMs >= MIN_STREAM_DURATION_MS
    ) {
      sumVisTokens += ev.visibleOutputTokens;
      sumGenMs += ev.generationDurationMs;
      tpsList.push(ev.visibleOutputTokens / (ev.generationDurationMs / 1000));
    }
    if (
      ev.contextUsedTokens !== null &&
      ev.contextWindowTokens !== null &&
      ev.contextWindowTokens > 0
    ) {
      const pct = (ev.contextUsedTokens / ev.contextWindowTokens) * 100;
      if (pct >= 0 && pct <= 100) ctxUtils.push(pct);
    }
    if (ev.compactedCount !== null && ev.compactedCount > 0) {
      compactedCount += ev.compactedCount;
    }
  }

  ttfts.sort((a, b) => a - b);
  tpsList.sort((a, b) => a - b);
  e2es.sort((a, b) => a - b);
  streamingE2es.sort((a, b) => a - b);
  turnE2es.sort((a, b) => a - b);
  reasonDurs.sort((a, b) => a - b);
  ctxUtils.sort((a, b) => a - b);

  const primaryE2es = streamingE2es.length > 0 ? streamingE2es : turnE2es;

  return {
    streamingEvents,
    turnCompletionEvents,
    tpsWeighted: sumGenMs > 0 && sumVisTokens > 0 ? Math.round((sumVisTokens / (sumGenMs / 1000)) * 10) / 10 : null,
    tpsP50: percentileRaw(tpsList, 50),
    tpsP95: percentileRaw(tpsList, 95),
    tpsCovered: tpsList.length,
    ttftMeanMs: meanRaw(ttfts),
    ttftP50Ms: percentileRaw(ttfts, 50),
    ttftP95Ms: percentileRaw(ttfts, 95),
    ttftCovered: ttfts.length,
    e2eMeanMs: meanRaw(primaryE2es),
    e2eP50Ms: percentileRaw(primaryE2es, 50),
    e2eP95Ms: percentileRaw(primaryE2es, 95),
    e2eCovered: primaryE2es.length,
    streamingE2eP50Ms: percentileRaw(streamingE2es, 50),
    turnCompletionE2eP50Ms: percentileRaw(turnE2es, 50),
    reasoningP50Ms: percentileRaw(reasonDurs, 50),
    reasoningCovered: reasonDurs.length,
    ctxAvgPct: ctxUtils.length > 0 ? Math.round((meanRaw(ctxUtils) ?? 0) * 10) / 10 : null,
    ctxP95Pct: ctxUtils.length > 0 ? Math.round((percentileRaw(ctxUtils, 95) ?? 0) * 10) / 10 : null,
    ctxCovered: ctxUtils.length,
    compactedCount,
  };
};

export interface BuildPerformanceViewModelInput {
  readonly events: readonly StoredPerformanceEvent[];
  readonly range: DashboardRange;
  readonly timeZone?: string | undefined;
  readonly privacyRedaction: boolean;
  readonly observedSessionsCount: number;
  readonly sessionDurationsSorted: readonly number[];
  readonly orgModelRequests: number | null;
  readonly knownGrandTotal: number | null;
  readonly normalizeProviderKey: (rawProvider: string | undefined, modelName?: string | undefined) => string;
  readonly providerDisplayName: (providerKey: string) => string;
  readonly accountFilterKeyForMetric: (account: Metric<string>, kindHint?: 'local' | 'external') => string;
  readonly redactIdentifier: (value: string, kind: 'account' | 'project' | 'session', redact: boolean) => string;
}

const SOURCE_CAPABILITY_MATRIX: readonly SourceCapabilityMatrixRow[] = [
  {
    sourceId: 'antigravity-native',
    label: 'Antigravity Native LS (Protobuf)',
    tokens: true,
    cacheSplit: true,
    reasoningSplit: true,
    timestamps: true,
    streamingTtftTps: true,
    ttftSupport: 'supported',
    visibleTpsSupport: 'supported',
    e2eSupport: 'supported',
    reasoningTimingSupport: 'unavailable',
    contextSupport: 'supported',
    compactionSupport: 'unavailable',
    evidenceNote: 'Protobuf gen_metadata tag 11 (TTFT) & tag 12 (stream duration) verified within 1.6ms against step metadata.',
  },
  {
    sourceId: 'codex',
    label: 'Codex CLI Session JSONL',
    tokens: true,
    cacheSplit: true,
    reasoningSplit: true,
    timestamps: true,
    streamingTtftTps: true,
    ttftSupport: 'partial',
    visibleTpsSupport: 'partial',
    e2eSupport: 'supported',
    reasoningTimingSupport: 'supported',
    contextSupport: 'supported',
    compactionSupport: 'unavailable',
    evidenceNote: 'Reconstructed from task_started + item_completed boundaries (not raw first-token stream timestamp); turn_context + token_usage_record.',
  },
  {
    sourceId: 'hermes-statedb',
    label: 'Hermes State DB (SQLite)',
    tokens: true,
    cacheSplit: true,
    reasoningSplit: true,
    timestamps: true,
    streamingTtftTps: false,
    ttftSupport: 'unavailable',
    visibleTpsSupport: 'unavailable',
    e2eSupport: 'partial',
    reasoningTimingSupport: 'unavailable',
    contextSupport: 'unavailable',
    compactionSupport: 'supported',
    evidenceNote: 'Persisted message timestamps yield turn-completion E2E latency & compacted flags; zero chunk/TTFT timestamps.',
  },
  {
    sourceId: 't3code-antigravity',
    label: 'T3 Code (SQLite Projections)',
    tokens: true,
    cacheSplit: false,
    reasoningSplit: false,
    timestamps: true,
    streamingTtftTps: false,
    ttftSupport: 'unavailable',
    visibleTpsSupport: 'unavailable',
    e2eSupport: 'partial',
    reasoningTimingSupport: 'unavailable',
    contextSupport: 'unavailable',
    compactionSupport: 'unavailable',
    evidenceNote: 'projection_turns started_at/completed_at expose turn-level latency only when installed; zero TTFT/TPS.',
  },
  {
    sourceId: 't3code-grok-usage',
    label: 'T3 Code (Grok State)',
    tokens: true,
    cacheSplit: false,
    reasoningSplit: false,
    timestamps: true,
    streamingTtftTps: false,
    ttftSupport: 'unavailable',
    visibleTpsSupport: 'unavailable',
    e2eSupport: 'unavailable',
    reasoningTimingSupport: 'unavailable',
    contextSupport: 'unavailable',
    compactionSupport: 'unavailable',
    evidenceNote: 'Session counters and day buckets only; no request-level timing.',
  },
  {
    sourceId: 'ccusage',
    label: 'ccusage Logs (Claude / Codex)',
    tokens: true,
    cacheSplit: true,
    reasoningSplit: false,
    timestamps: true,
    streamingTtftTps: false,
    ttftSupport: 'unavailable',
    visibleTpsSupport: 'unavailable',
    e2eSupport: 'unavailable',
    reasoningTimingSupport: 'unavailable',
    contextSupport: 'unavailable',
    compactionSupport: 'unavailable',
    evidenceNote: 'Daily/session rollups with lastActivity only; Codex JSONL adapter supplies request/segment timing.',
  },
  {
    sourceId: 'grok-cli',
    label: 'Grok CLI Logs',
    tokens: false,
    cacheSplit: false,
    reasoningSplit: false,
    timestamps: true,
    streamingTtftTps: false,
    ttftSupport: 'unavailable',
    visibleTpsSupport: 'unavailable',
    e2eSupport: 'unavailable',
    reasoningTimingSupport: 'unavailable',
    contextSupport: 'unavailable',
    compactionSupport: 'unavailable',
    evidenceNote: 'Local CLI operational logs (~/.grok) do not record token or latency telemetry.',
  },
  {
    sourceId: 'opencode',
    label: 'OpenCode Local Logs',
    tokens: true,
    cacheSplit: false,
    reasoningSplit: false,
    timestamps: true,
    streamingTtftTps: false,
    ttftSupport: 'unavailable',
    visibleTpsSupport: 'unavailable',
    e2eSupport: 'unavailable',
    reasoningTimingSupport: 'unavailable',
    contextSupport: 'unavailable',
    compactionSupport: 'unavailable',
    evidenceNote: 'Not actively installed in current environment; historical rollups lack streaming TTFT/TPS.',
  },
];

export const selectPerformanceEvents = (input: Pick<BuildPerformanceViewModelInput,
  'events' | 'range' | 'normalizeProviderKey' | 'accountFilterKeyForMetric' | 'providerDisplayName' | 'redactIdentifier' | 'privacyRedaction'> & {
  readonly filters: Readonly<Record<'provider' | 'account' | 'agent' | 'model' | 'project' | 'search', string>>;
  readonly apiProfileFilterKeys: ReadonlySet<string>;
  readonly projectLabels: ReadonlyMap<string, string>;
}): readonly StoredPerformanceEvent[] => {
  const { events, range, filters, privacyRedaction } = input;
  const searchTerm = filters.search.trim().toLowerCase();

  return events.filter((ev) => {
    if (!completionInRange(ev.completedAt, ev.periodKey, range)) return false;
    if (filters.agent !== 'all' && ev.agent !== filters.agent) return false;
    if (filters.model !== 'all' && (ev.model ?? '') !== filters.model) return false;
    const pKey = input.normalizeProviderKey(ev.provider ?? undefined, ev.model ?? undefined);
    if (filters.provider !== 'all' && pKey !== filters.provider) return false;
    if (filters.account !== 'all') {
      if (input.apiProfileFilterKeys.has(filters.account)) return false;
      const acctMetric = ev.account ? known(ev.account) : notProvided<string>();
      const evAcctKey = input.accountFilterKeyForMetric(acctMetric, 'local');
      if (evAcctKey !== filters.account) return false;
    }
    if (filters.project !== 'all') {
      const evProj = ev.projectId ?? '__unattributed__';
      if (evProj !== filters.project) return false;
    }
    if (searchTerm) {
      const project = ev.projectId ? input.projectLabels.get(ev.projectId) ?? '' : 'unattributed';
      const account = ev.account ? input.redactIdentifier(ev.account, 'account', privacyRedaction) : 'unattributed';
      const haystack = [ev.agent, pKey, input.providerDisplayName(pKey), ev.model, ev.sourceId, ev.reasoningEffort, project, account].join(' ').toLowerCase();
      if (!haystack.includes(searchTerm)) return false;
    }
    return true;
  });
};

export const buildPerformanceViewModel = (
  input: BuildPerformanceViewModelInput,
): PerformanceWorkspaceViewModel => {
  const { events: filteredEvents, range, privacyRedaction } = input;
  const overall = summarizeGroupEvents(filteredEvents);
  const totalEvents = filteredEvents.length;
  const pct = (c: number, t: number): number => (t > 0 ? Math.round((c / t) * 1000) / 10 : 0);

  const compactedSessions = new Set(
    filteredEvents.filter((e) => (e.compactedCount ?? 0) > 0).map((e) => e.sessionKey),
  ).size;

  const avgDurationMs =
    input.sessionDurationsSorted.length > 0
      ? input.sessionDurationsSorted.reduce((s, v) => s + v, 0) / input.sessionDurationsSorted.length
      : null;

  // Daily trend over selected date range (null points for missing days -> honest chart gaps)
  const eventsByDay = new Map<string, StoredPerformanceEvent[]>();
  for (const ev of filteredEvents) {
    const day = range.rolling24h ? formatDateKey(Date.parse(ev.completedAt!), input.timeZone) : ev.periodKey;
    const arr = eventsByDay.get(day) ?? [];
    arr.push(ev);
    eventsByDay.set(day, arr);
  }
  const rangeDays = dayKeysInRange(range);
  const allDays =
    rangeDays.length > 0
      ? rangeDays
      : [...eventsByDay.keys()].sort();
  const dailyTrend: PerformanceTrendPoint[] = allDays.map((date) => {
    const dayEvs = eventsByDay.get(date) ?? [];
    if (dayEvs.length === 0) {
      return {
        date,
        events: 0,
        streamingEvents: 0,
        tpsWeighted: null,
        ttftP50Ms: null,
        ttftP95Ms: null,
        e2eP50Ms: null,
        e2eP95Ms: null,
        compactedCount: 0,
      };
    }
    const g = summarizeGroupEvents(dayEvs);
    return {
      date,
      events: dayEvs.length,
      streamingEvents: g.streamingEvents,
      tpsWeighted: g.tpsWeighted,
      ttftP50Ms: g.ttftP50Ms,
      ttftP95Ms: g.ttftP95Ms,
      e2eP50Ms: g.e2eP50Ms,
      e2eP95Ms: g.e2eP95Ms,
      compactedCount: g.compactedCount,
    };
  });

  const buildGroups = (
    keyFn: (ev: StoredPerformanceEvent) => string | null,
    labelFn: (key: string, sample: StoredPerformanceEvent) => { label: string; subLabel?: string },
  ): PerformanceGroupRow[] => {
    const map = new Map<string, StoredPerformanceEvent[]>();
    for (const ev of filteredEvents) {
      const k = keyFn(ev);
      if (k === null) continue;
      const arr = map.get(k) ?? [];
      arr.push(ev);
      map.set(k, arr);
    }
    return [...map.entries()]
      .map(([key, list]): PerformanceGroupRow => {
        const g = summarizeGroupEvents(list);
        const labels = labelFn(key, list[0]!);
        return {
          key,
          label: labels.label,
          ...(labels.subLabel ? { subLabel: labels.subLabel } : {}),
          events: list.length,
          streamingEvents: g.streamingEvents,
          turnCompletionEvents: g.turnCompletionEvents,
          tpsWeighted: g.tpsWeighted,
          tpsP50: g.tpsP50 !== null ? Math.round(g.tpsP50 * 10) / 10 : null,
          ttftP50Ms: g.ttftP50Ms,
          ttftP95Ms: g.ttftP95Ms,
          e2eP50Ms: g.e2eP50Ms,
          e2eP95Ms: g.e2eP95Ms,
          reasoningP50Ms: g.reasoningP50Ms,
          avgContextUtilPct: g.ctxAvgPct,
          compactedCount: g.compactedCount,
          streamingCoveragePct: pct(g.tpsCovered, list.length),
        };
      })
      .sort((a, b) => b.events - a.events);
  };

  const byModel = buildGroups(
    (e) => e.model ?? '__unknown_model__',
    (key, sample) => {
      const pKey = input.normalizeProviderKey(sample.provider ?? undefined, sample.model ?? undefined);
      return {
        label: key === '__unknown_model__' ? 'Unknown Model' : key,
        subLabel: input.providerDisplayName(pKey),
      };
    },
  );

  const byAgent = buildGroups(
    (e) => e.agent,
    (key, sample) => ({
      label: key,
      subLabel: sample.measurementKind === 'streaming_generation' ? 'Streaming' : 'Turn Completion',
    }),
  );

  const byProvider = buildGroups(
    (e) => input.normalizeProviderKey(e.provider ?? undefined, e.model ?? undefined),
    (key) => ({ label: input.providerDisplayName(key) }),
  );

  const byReasoningEffort = buildGroups(
    (e) => recordedEffort(e.reasoningEffort) ?? 'unreported',
    (key) => ({
      label: key === 'unreported' ? 'Unknown / Not reported' : key.toUpperCase(),
    }),
  );

  // Recent Sessions ordered by latest timestamp/event count
  const sessMap = new Map<string, StoredPerformanceEvent[]>();
  for (const ev of filteredEvents) {
    const arr = sessMap.get(ev.sessionKey) ?? [];
    arr.push(ev);
    sessMap.set(ev.sessionKey, arr);
  }
  const recentSessions: PerformanceSessionRow[] = [...sessMap.entries()]
    .map(([sessionKey, list]): PerformanceSessionRow => {
      const g = summarizeGroupEvents(list);
      const first = list[0]!;
      const kinds = new Set(list.map((e) => e.measurementKind));
      const measurementKind: PerformanceSessionRow['measurementKind'] =
        kinds.size > 1 ? 'mixed' : first.measurementKind;
      const models = [...new Set(list.map((e) => e.model).filter((m): m is string => Boolean(m)))];
      return {
        sessionKey,
        displaySessionId: input.redactIdentifier(sessionKey, 'session', privacyRedaction),
        agent: first.agent,
        sourceId: first.sourceId,
        model: models[0] ?? 'unknown',
        events: list.length,
        measurementKind,
        tpsWeighted: g.tpsWeighted,
        ttftP50Ms: g.ttftP50Ms,
        e2eP50Ms: g.e2eP50Ms,
        e2eP95Ms: g.e2eP95Ms,
        avgContextUtilPct: g.ctxAvgPct,
        compactedCount: g.compactedCount,
        latestAt: list.map((e) => e.completedAt ?? e.startedAt).filter((x): x is string => Boolean(x)).sort().reverse()[0] ?? null,
      };
    })
    .sort((a, b) => (b.latestAt ?? '').localeCompare(a.latestAt ?? '') || b.events - a.events)
    .slice(0, 40);

  const streamingAvailable = overall.streamingEvents > 0 && (overall.ttftCovered > 0 || overall.tpsCovered > 0);
  const latencyAvailable = overall.e2eCovered > 0;

  let reason: string;
  if (totalEvents === 0) {
    reason =
      '0% streaming latency coverage: Hermes state.db, Antigravity native protobuf, T3 Code projections, and ccusage session logs store completed request/session counters and wall-clock boundaries, or no matching performance events exist in the active filter slice.';
  } else if (streamingAvailable) {
    reason = `Active streaming coverage across ${overall.ttftCovered}/${totalEvents} events (${pct(overall.ttftCovered, totalEvents)}%) for TTFT and ${overall.tpsCovered}/${totalEvents} events (${pct(overall.tpsCovered, totalEvents)}%) for visible output TPS (Antigravity protobuf & Codex JSONL). ${overall.turnCompletionEvents > 0 ? `${overall.turnCompletionEvents.toLocaleString()} turn-completion events (Hermes) contribute E2E latency & compaction telemetry while TTFT/TPS stay Unavailable for turn-only sources.` : ''}`.trim();
  } else {
    reason = `Filtered slice has ${totalEvents.toLocaleString()} turn-completion events with E2E latency (${overall.e2eCovered}/${totalEvents} covered), while streaming TTFT and visible output TPS remain Unavailable for this source (no chunk timestamps stored).`;
  }

  return {
    streamingMetricsAvailable: streamingAvailable,
    latencyMetricsAvailable: latencyAvailable,
    tokensPerSecond: streamingAvailable ? formatTpsText(overall.tpsWeighted) : { state: 'not_provided', text: 'Unavailable' },
    tokensPerSecondP50: overall.tpsP50 !== null ? Math.round(overall.tpsP50 * 10) / 10 : null,
    tokensPerSecondP95: overall.tpsP95 !== null ? Math.round(overall.tpsP95 * 10) / 10 : null,
    tokensPerSecondCoverage: {
      covered: overall.tpsCovered,
      total: totalEvents,
      pct: pct(overall.tpsCovered, totalEvents),
    },
    timeToFirstToken: streamingAvailable ? formatShortDur(overall.ttftP50Ms) : { state: 'not_provided', text: 'Unavailable' },
    ttftMeanMs: overall.ttftMeanMs !== null ? Math.round(overall.ttftMeanMs) : null,
    ttftP50Ms: overall.ttftP50Ms,
    ttftP95Ms: overall.ttftP95Ms,
    ttftCoverage: {
      covered: overall.ttftCovered,
      total: totalEvents,
      pct: pct(overall.ttftCovered, totalEvents),
    },
    p50Latency: latencyAvailable ? formatShortDur(overall.e2eP50Ms) : { state: 'not_provided', text: 'Unavailable' },
    p95Latency: latencyAvailable ? formatShortDur(overall.e2eP95Ms) : { state: 'not_provided', text: 'Unavailable' },
    e2eMeanMs: overall.e2eMeanMs !== null ? Math.round(overall.e2eMeanMs) : null,
    e2eP50Ms: overall.e2eP50Ms,
    e2eP95Ms: overall.e2eP95Ms,
    e2eCoverage: {
      covered: overall.e2eCovered,
      total: totalEvents,
      pct: pct(overall.e2eCovered, totalEvents),
    },
    streamingE2eP50Ms: overall.streamingE2eP50Ms,
    turnCompletionE2eP50Ms: overall.turnCompletionE2eP50Ms,
    reasoningDurationP50Ms: overall.reasoningP50Ms,
    reasoningDurationCoverage: {
      covered: overall.reasoningCovered,
      total: totalEvents,
      pct: pct(overall.reasoningCovered, totalEvents),
    },
    contextUtilAvgPct: overall.ctxAvgPct,
    contextUtilP95Pct: overall.ctxP95Pct,
    contextUtilCoverage: {
      covered: overall.ctxCovered,
      total: totalEvents,
      pct: pct(overall.ctxCovered, totalEvents),
    },
    compactionCount: overall.compactedCount,
    compactedSessions,
    totalEvents,
    streamingEvents: overall.streamingEvents,
    turnCompletionEvents: overall.turnCompletionEvents,
    reason,
    dailyTrend,
    byModel,
    byAgent,
    byProvider,
    byReasoningEffort,
    effortLanes: performanceEffortLanes(filteredEvents),
    recentSessions,
    measurableVolume: {
      observedSessions: input.observedSessionsCount,
      sessionsWithDuration: input.sessionDurationsSorted.length,
      avgDurationMs,
      p50SessionSpanMs: percentileRaw(input.sessionDurationsSorted, 50),
      p95SessionSpanMs: percentileRaw(input.sessionDurationsSorted, 95),
      orgModelRequests: input.orgModelRequests,
      tokensPerSession:
        input.knownGrandTotal !== null && input.observedSessionsCount > 0
          ? Math.round(input.knownGrandTotal / input.observedSessionsCount)
          : null,
    },
    collectorCapabilities: SOURCE_CAPABILITY_MATRIX,
  };
};
