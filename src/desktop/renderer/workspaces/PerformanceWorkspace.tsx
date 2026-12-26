import { useState } from 'react';
import { Activity, AlertTriangle, Check, Gauge, Minus } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { NeonViewModel } from '../../shared/neon-adapter.ts';
import { formatDurationMs, formatTokenNumber } from '../../shared/neon-adapter.ts';
import type { PerformanceGroupRow, SourceCapabilitySupport } from '../../shared/perf-analytics.ts';
import type { DisplayDensity } from '../../shared/protocol.ts';
import {
  ChartTooltip,
  DataTable,
  MetricRibbon,
  Panel,
  PresentationState,
  ProvenanceBadge,
  SegmentedControl,
} from '../neon/primitives.tsx';
import type { DataTableColumn } from '../neon/primitives.tsx';
import { getDensity, getTheme } from '../neon/theme.ts';

const fmtDur = (ms: number | null): string => {
  if (ms === null || !Number.isFinite(ms)) return 'Unavailable';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
};

const fmtTps = (tps: number | null): string =>
  tps !== null && Number.isFinite(tps) && tps > 0 ? `${tps.toFixed(1)} tok/s` : '—';

const supportBadge = (support: SourceCapabilitySupport, isDark: boolean) => {
  if (support === 'supported') {
    return <ProvenanceBadge status="ok" label="Observed" isDark={isDark} compact />;
  }
  if (support === 'partial') {
    return <ProvenanceBadge status="partial" label="Partial" isDark={isDark} compact />;
  }
  return <ProvenanceBadge status="unavailable" label="Unavailable" isDark={isDark} compact />;
};

export function PerformanceWorkspace({
  vm,
  isDark,
  density,
}: {
  readonly vm: NeonViewModel;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  const [breakdownTab, setBreakdownTab] = useState<'agent' | 'provider' | 'effort'>('agent');

  const perf = vm.performance;
  const hasStreaming = perf.streamingMetricsAvailable;
  const hasLatency = perf.latencyMetricsAvailable;

  const latencyTrendData = perf.dailyTrend.map((pt) => ({
    date: pt.date.slice(5),
    ttftSec: pt.ttftP50Ms !== null ? Math.round((pt.ttftP50Ms / 1000) * 100) / 100 : null,
    e2eP50Sec: pt.e2eP50Ms !== null ? Math.round((pt.e2eP50Ms / 1000) * 100) / 100 : null,
    e2eP95Sec: pt.e2eP95Ms !== null ? Math.round((pt.e2eP95Ms / 1000) * 100) / 100 : null,
    tpsWeighted: pt.tpsWeighted,
    events: pt.events,
  }));

  const hasTpsSeries = latencyTrendData.some((p) => p.tpsWeighted !== null);

  const sessionSpanHistogram = vm.sessions
    .filter((s) => s.durationMs !== null && s.durationMs > 0)
    .slice(0, 14)
    .map((s) => ({
      label: s.displaySessionId.length > 10 ? `${s.displaySessionId.slice(0, 10)}…` : s.displaySessionId,
      durationSec: Math.round((s.durationMs ?? 0) / 1000),
      tokens: s.tokens.total.state === 'known' ? s.tokens.total.value : 0,
    }));

  const breakdownRows: readonly PerformanceGroupRow[] =
    breakdownTab === 'agent'
      ? perf.byAgent
      : breakdownTab === 'provider'
        ? perf.byProvider
        : perf.byReasoningEffort;

  const groupColumns: readonly DataTableColumn<PerformanceGroupRow>[] = [
    {
      key: 'label',
      label: breakdownTab === 'agent' ? 'Agent' : breakdownTab === 'provider' ? 'Provider' : 'Reasoning Effort',
      sortable: true,
      sortValue: (r) => r.label,
      render: (r) => (
        <div>
          <div className="font-medium">{r.label}</div>
          {r.subLabel && (
            <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono">
              {r.subLabel}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'events',
      label: 'Events',
      align: 'right',
      sortable: true,
      sortValue: (r) => r.events,
      render: (r) => <span className="font-mono tabular-nums">{r.events.toLocaleString()}</span>,
    },
    {
      key: 'tps',
      label: 'Visible TPS',
      align: 'right',
      sortable: true,
      sortValue: (r) => r.tpsWeighted ?? -1,
      render: (r) => (
        <span className="font-mono tabular-nums" style={{ color: r.tpsWeighted !== null ? t.textPrimary : t.textMuted }}>
          {fmtTps(r.tpsWeighted)}
        </span>
      ),
    },
    {
      key: 'ttftP50',
      label: 'TTFT P50',
      align: 'right',
      sortable: true,
      sortValue: (r) => r.ttftP50Ms ?? -1,
      render: (r) => (
        <span className="font-mono tabular-nums" style={{ color: r.ttftP50Ms !== null ? t.textPrimary : t.textMuted }}>
          {r.ttftP50Ms !== null ? fmtDur(r.ttftP50Ms) : '—'}
        </span>
      ),
    },
    {
      key: 'e2eP50',
      label: 'E2E P50 / P95',
      align: 'right',
      sortable: true,
      sortValue: (r) => r.e2eP50Ms ?? -1,
      render: (r) => (
        <span className="font-mono tabular-nums">
          {r.e2eP50Ms !== null ? `${fmtDur(r.e2eP50Ms)} / ${fmtDur(r.e2eP95Ms)}` : '—'}
        </span>
      ),
    },
    {
      key: 'compacted',
      label: breakdownTab === 'effort' ? 'Reasoning P50' : 'Compactions',
      align: 'right',
      sortable: true,
      sortValue: (r) => (breakdownTab === 'effort' ? (r.reasoningP50Ms ?? -1) : r.compactedCount),
      render: (r) => (
        <span className="font-mono tabular-nums" style={{ color: t.textSecondary }}>
          {breakdownTab === 'effort'
            ? r.reasoningP50Ms !== null
              ? fmtDur(r.reasoningP50Ms)
              : '—'
            : r.compactedCount > 0
              ? r.compactedCount.toLocaleString()
              : '—'}
        </span>
      ),
    },
  ];

  return (
    <div className={d.sectionGap}>
      <div
        style={{
          backgroundColor: hasStreaming ? t.accentSoft : t.warningSoft,
          borderColor: hasStreaming ? t.accentBorder : `${t.warning}45`,
          color: t.textPrimary,
        }}
        className={`${d.isAnalyst ? 'px-3.5 py-2.5' : 'px-4 py-3'} rounded-[6px] border flex items-start gap-2.5 text-xs`}
      >
        {hasStreaming ? (
          <Gauge className="w-4 h-4 shrink-0 mt-0.5" style={{ color: t.accent }} />
        ) : hasLatency ? (
          <Activity className="w-4 h-4 shrink-0 mt-0.5" style={{ color: t.warning }} />
        ) : (
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: t.warning }} />
        )}
        <div className="space-y-1">
          <div className="font-semibold">
            {hasStreaming
              ? `Measured Performance Telemetry (${perf.streamingEvents.toLocaleString()} Streaming + ${perf.turnCompletionEvents.toLocaleString()} Turn Events)`
              : hasLatency
                ? `Turn-Completion Latency Measured (${perf.e2eCoverage.covered.toLocaleString()} Events) — Streaming TTFT/TPS Unavailable`
                : 'Streaming Performance Telemetry Unavailable'}
          </div>
          <p style={{ color: t.textSecondary }} className="leading-relaxed">
            {perf.reason}
          </p>
        </div>
      </div>

      <MetricRibbon
        isDark={isDark}
        density={density}
        items={[
          {
            label: 'Visible Output TPS',
            value: perf.tokensPerSecond.text,
            subtext: hasStreaming && perf.tokensPerSecondCoverage.covered > 0
              ? `P50: ${perf.tokensPerSecondP50 ?? '—'} • P95: ${perf.tokensPerSecondP95 ?? '—'} tok/s (${perf.tokensPerSecondCoverage.pct}% cov)`
              : 'Requires streaming chunk timing',
            provenance: hasStreaming && perf.tokensPerSecondCoverage.covered > 0 ? 'local' : 'unavailable',
            provenanceLabel: hasStreaming && perf.tokensPerSecondCoverage.covered > 0 ? `${perf.tokensPerSecondCoverage.covered} Req` : 'Unavailable',
            accentBar: hasStreaming ? t.accent : undefined,
          },
          {
            label: 'Time to First Token (TTFT P50)',
            value: perf.timeToFirstToken.text,
            subtext: perf.ttftCoverage.covered > 0
              ? `P95: ${fmtDur(perf.ttftP95Ms)} • Mean: ${fmtDur(perf.ttftMeanMs)} (${perf.ttftCoverage.pct}% cov)`
              : '0% TTFT coverage in selection',
            provenance: perf.ttftCoverage.covered > 0 ? 'local' : 'unavailable',
            provenanceLabel: perf.ttftCoverage.covered > 0 ? `${perf.ttftCoverage.covered} Req` : 'Unavailable',
          },
          {
            label: 'E2E Latency (P50 / P95)',
            value: perf.p50Latency.text,
            subtext: hasLatency
              ? `P95: ${perf.p95Latency.text} • Mean: ${fmtDur(perf.e2eMeanMs)} (${perf.e2eCoverage.covered}/${perf.totalEvents})`
              : 'No request/turn latency samples',
            provenance: hasLatency ? 'local' : 'unavailable',
            provenanceLabel: hasLatency ? `${perf.e2eCoverage.pct}% Cov` : 'Unavailable',
          },
          perf.contextUtilCoverage.covered > 0 || perf.compactionCount > 0
            ? {
                label: 'Context Utilization & Compactions',
                value: perf.contextUtilAvgPct !== null ? `${perf.contextUtilAvgPct}% avg` : `${perf.compactionCount.toLocaleString()} compactions`,
                subtext:
                  perf.contextUtilAvgPct !== null
                    ? `P95 ctx: ${perf.contextUtilP95Pct ?? '—'}% (${perf.contextUtilCoverage.covered} req) • Compactions: ${perf.compactionCount}`
                    : `${perf.compactedSessions} compacted sessions • Session Span P50: ${formatDurationMs(perf.measurableVolume.p50SessionSpanMs)}`,
                provenance: 'local',
                provenanceLabel: 'Local SQLite',
                accentBar: t.violet,
              }
            : {
                label: 'Session Wall-Clock P50 Span',
                value: formatDurationMs(perf.measurableVolume.p50SessionSpanMs),
                subtext: `P95: ${formatDurationMs(perf.measurableVolume.p95SessionSpanMs)} (session span, not TTFT)`,
                provenance: perf.measurableVolume.sessionsWithDuration > 0 ? 'local' : 'unavailable',
                provenanceLabel: perf.measurableVolume.sessionsWithDuration > 0 ? 'Session Span' : 'Unavailable',
                accentBar: t.accent,
              },
        ]}
      />

      <div className={`grid grid-cols-1 xl:grid-cols-2 ${d.gridGap}`}>
        <Panel
          title="TTFT & End-to-End Latency Trend (P50 / P95)"
          subtitle="Direct quantile computation per day from raw event timestamps; missing days render as explicit gaps"
          isDark={isDark}
          density={density}
        >
          {latencyTrendData.some((p) => p.e2eP50Sec !== null || p.ttftSec !== null) ? (<>
            <div className="neon-chart-legend flex flex-wrap gap-x-3 gap-y-1 text-xs mb-2" style={{ color: t.textSecondary }} aria-label="Latency chart legend">
              {[
                { label: 'TTFT P50', color: t.accent, visible: latencyTrendData.some((p) => p.ttftSec !== null) },
                { label: 'E2E P50', color: t.positive, visible: latencyTrendData.some((p) => p.e2eP50Sec !== null) },
                { label: 'E2E P95', color: t.warning, visible: latencyTrendData.some((p) => p.e2eP95Sec !== null), dashed: true },
              ].filter((series) => series.visible).map((series) => (
                <span key={series.label} className="inline-flex items-center gap-1.5"><i aria-hidden="true" className="w-3" style={{ borderTop: `2px ${series.dashed ? 'dashed' : 'solid'} ${series.color}` }} />{series.label}</span>
              ))}
            </div>
            <div style={{ height: d.chartHeightSecondary }} className="w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} debounce={50}>
                <LineChart data={latencyTrendData} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={t.gridStroke} vertical={false} />
                  <XAxis minTickGap={18} tickMargin={7} dataKey="date" tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <YAxis tickFormatter={(v) => `${v}s`} tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <Tooltip content={<ChartTooltip isDark={isDark} formatter={(v) => (v !== null && v !== undefined ? `${v}s` : '—')} />} />
                  <Line isAnimationActive={false} connectNulls={false} type="monotone" dataKey="ttftSec" name="TTFT P50 (s)" stroke={t.accent} strokeWidth={2} dot={{ r: 2.5 }} />
                  <Line isAnimationActive={false} connectNulls={false} type="monotone" dataKey="e2eP50Sec" name="E2E P50 (s)" stroke={t.positive} strokeWidth={2} dot={{ r: 2.5 }} />
                  <Line isAnimationActive={false} connectNulls={false} type="monotone" dataKey="e2eP95Sec" name="E2E P95 (s)" stroke={t.warning} strokeWidth={1.6} strokeDasharray="4 3" dot={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </>) : <PresentationState isDark={isDark} title="No timestamped latency events in this range" />}
        </Panel>

        <Panel
          title={hasTpsSeries ? 'Visible Output Throughput Trend (tok/s)' : 'Observed Session Wall-Clock Durations'}
          subtitle={
            hasTpsSeries
              ? 'Weighted visible output tokens / generation duration (>= 50 ms stream span)'
              : `${perf.measurableVolume.sessionsWithDuration} of ${perf.measurableVolume.observedSessions} sessions record start/end timestamps`
          }
          isDark={isDark}
          density={density}
        >
          {hasTpsSeries ? (
            <div style={{ height: d.chartHeightSecondary }} className="w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} debounce={50}>
                <BarChart data={latencyTrendData} margin={{ top: 8, right: 10, left: 0, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={t.gridStroke} vertical={false} />
                  <XAxis minTickGap={18} tickMargin={7} dataKey="date" tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <YAxis tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <Tooltip content={<ChartTooltip isDark={isDark} formatter={(v) => (v !== null && v !== undefined ? `${v} tok/s` : 'Unavailable')} />} />
                  <Bar isAnimationActive={false} dataKey="tpsWeighted" name="Visible TPS" fill={t.accent} radius={[3, 3, 0, 0]} maxBarSize={26} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : sessionSpanHistogram.length > 0 ? (
            <div style={{ height: d.chartHeightSecondary }} className="w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} debounce={50}>
                <BarChart data={sessionSpanHistogram} margin={{ top: 8, right: 10, left: 0, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={t.gridStroke} vertical={false} />
                  <XAxis minTickGap={18} tickMargin={7} dataKey="label" tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <YAxis tickFormatter={(v) => `${v}s`} tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <Tooltip content={<ChartTooltip isDark={isDark} formatter={(v) => `${v}s`} />} />
                  <Bar isAnimationActive={false} dataKey="durationSec" name="Session Span (sec)" fill={t.accent} radius={[3, 3, 0, 0]} maxBarSize={26} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : <PresentationState isDark={isDark} title="No session spans or throughput samples in this range" detail="Streaming throughput is unavailable when the source does not provide chunk timing." />}
        </Panel>
      </div>

      <div className={`grid grid-cols-1 xl:grid-cols-2 ${d.gridGap}`}>
        <Panel
          title="Model Performance Comparison"
          subtitle="Observed throughput, TTFT, E2E latency quantiles, and context fill per model"
          isDark={isDark}
          density={density}
          noPad
        >
          <DataTable
            isDark={isDark}
            density={density}
            rows={perf.byModel}
            rowKey={(r) => r.key}
            defaultSortKey="events"
            emptyTitle="No model performance events in current filter slice"
            columns={[
              {
                key: 'model',
                label: 'Model',
                sortable: true,
                sortValue: (r) => r.label,
                render: (r) => (
                  <div>
                    <div className="font-mono text-[11.5px] font-medium">{r.label}</div>
                    {r.subLabel && (
                      <div style={{ color: t.textMuted }} className="text-[10.5px]">
                        {r.subLabel} • {r.events.toLocaleString()} evt
                      </div>
                    )}
                  </div>
                ),
              },
              {
                key: 'tps',
                label: 'Visible TPS',
                align: 'right',
                sortable: true,
                sortValue: (r) => r.tpsWeighted ?? -1,
                render: (r) => (
                  <span className="font-mono tabular-nums" style={{ color: r.tpsWeighted !== null ? t.textPrimary : t.textMuted }}>
                    {fmtTps(r.tpsWeighted)}
                  </span>
                ),
              },
              {
                key: 'ttft',
                label: 'TTFT P50 / P95',
                align: 'right',
                sortable: true,
                sortValue: (r) => r.ttftP50Ms ?? -1,
                render: (r) => (
                  <span className="font-mono tabular-nums" style={{ color: r.ttftP50Ms !== null ? t.textPrimary : t.textMuted }}>
                    {r.ttftP50Ms !== null ? `${fmtDur(r.ttftP50Ms)} / ${fmtDur(r.ttftP95Ms)}` : 'Unavailable'}
                  </span>
                ),
              },
              {
                key: 'e2e',
                label: 'E2E P50 / P95',
                align: 'right',
                sortable: true,
                sortValue: (r) => r.e2eP50Ms ?? -1,
                render: (r) => (
                  <span className="font-mono tabular-nums">
                    {r.e2eP50Ms !== null ? `${fmtDur(r.e2eP50Ms)} / ${fmtDur(r.e2eP95Ms)}` : '—'}
                  </span>
                ),
              },
              {
                key: 'ctx',
                label: 'Ctx %',
                align: 'right',
                sortable: true,
                sortValue: (r) => r.avgContextUtilPct ?? -1,
                render: (r) => (
                  <span className="font-mono tabular-nums" style={{ color: r.avgContextUtilPct !== null ? t.textPrimary : t.textMuted }}>
                    {r.avgContextUtilPct !== null ? `${r.avgContextUtilPct}%` : '—'}
                  </span>
                ),
              },
            ]}
          />
        </Panel>

        <Panel
          title="Agent, Provider & Reasoning-Effort Breakdown"
          subtitle="Recorded configuration when exposed; not verified effective provider reasoning effort"
          isDark={isDark}
          density={density}
          rightAction={
            <SegmentedControl
              isDark={isDark}
              size="xs"
              value={breakdownTab}
              onChange={setBreakdownTab}
              options={[
                { id: 'agent', label: 'Agents' },
                { id: 'provider', label: 'Providers' },
                { id: 'effort', label: 'Effort' },
              ]}
            />
          }
          noPad
        >
          <DataTable
            isDark={isDark}
            density={density}
            rows={breakdownRows}
            rowKey={(r) => r.key}
            defaultSortKey="events"
            columns={groupColumns}
            emptyTitle="No performance events for this dimension"
          />
        </Panel>
      </div>

      <div className={`grid grid-cols-1 xl:grid-cols-3 ${d.gridGap}`}>
        <div className="xl:col-span-2">
          <Panel
            title="Session Performance & Context Inspector"
            subtitle="Per-session streaming TPS, TTFT, E2E latency quantiles, context utilization, and compactions"
            isDark={isDark}
            density={density}
            noPad
          >
            <DataTable
              isDark={isDark}
              density={density}
              rows={perf.recentSessions}
              rowKey={(r) => `${r.sourceId}:${r.sessionKey}`}
              defaultSortKey="events"
              emptyTitle="No session-level performance records in range"
              columns={[
                {
                  key: 'session',
                  label: 'Session',
                  render: (r) => (
                    <div>
                      <div className="font-mono text-[11px] font-medium">{r.displaySessionId}</div>
                      <div style={{ color: t.textMuted }} className="text-[10.5px]">
                        {r.agent} • {r.model}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'kind',
                  label: 'Signal',
                  render: (r) =>
                    r.measurementKind === 'streaming_generation' ? (
                      <ProvenanceBadge status="ok" label="Streaming" isDark={isDark} compact />
                    ) : r.measurementKind === 'mixed' ? (
                      <ProvenanceBadge status="partial" label="Mixed" isDark={isDark} compact />
                    ) : (
                      <ProvenanceBadge status="local" label="Turn E2E" isDark={isDark} compact />
                    ),
                },
                {
                  key: 'events',
                  label: 'Events',
                  align: 'right',
                  sortable: true,
                  sortValue: (r) => r.events,
                  render: (r) => <span className="font-mono tabular-nums">{r.events}</span>,
                },
                {
                  key: 'tps',
                  label: 'TPS',
                  align: 'right',
                  sortable: true,
                  sortValue: (r) => r.tpsWeighted ?? -1,
                  render: (r) => <span className="font-mono tabular-nums">{fmtTps(r.tpsWeighted)}</span>,
                },
                {
                  key: 'ttft',
                  label: 'TTFT P50',
                  align: 'right',
                  sortable: true,
                  sortValue: (r) => r.ttftP50Ms ?? -1,
                  render: (r) => (
                    <span className="font-mono tabular-nums" style={{ color: r.ttftP50Ms !== null ? t.textPrimary : t.textMuted }}>
                      {r.ttftP50Ms !== null ? fmtDur(r.ttftP50Ms) : '—'}
                    </span>
                  ),
                },
                {
                  key: 'e2e',
                  label: 'E2E P50 / P95',
                  align: 'right',
                  sortable: true,
                  sortValue: (r) => r.e2eP50Ms ?? -1,
                  render: (r) => (
                    <span className="font-mono tabular-nums">
                      {r.e2eP50Ms !== null ? `${fmtDur(r.e2eP50Ms)} / ${fmtDur(r.e2eP95Ms)}` : '—'}
                    </span>
                  ),
                },
                {
                  key: 'compacted',
                  label: 'Ctx / Comp.',
                  align: 'right',
                  render: (r) => (
                    <span className="font-mono tabular-nums text-[11px]" style={{ color: t.textSecondary }}>
                      {r.avgContextUtilPct !== null ? `${r.avgContextUtilPct}%` : r.compactedCount > 0 ? `${r.compactedCount} comp` : '—'}
                    </span>
                  ),
                },
              ]}
            />
          </Panel>
        </div>

        <Panel
          title="Measurable Volume & Activity Summary"
          subtitle="Reconciled counters & session-level volume metrics"
          isDark={isDark}
          density={density}
        >
          <div className="space-y-2.5 text-xs font-mono">
            <div style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }} className="p-2.5 rounded-[5px] border flex justify-between">
              <span style={{ color: t.textSecondary }}>Performance Events</span>
              <span className="font-semibold">{perf.totalEvents.toLocaleString()}</span>
            </div>
            <div style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }} className="p-2.5 rounded-[5px] border flex justify-between">
              <span style={{ color: t.textSecondary }}>Streaming vs Turn Events</span>
              <span className="font-semibold">
                {perf.streamingEvents.toLocaleString()} / {perf.turnCompletionEvents.toLocaleString()}
              </span>
            </div>
            <div style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }} className="p-2.5 rounded-[5px] border flex justify-between">
              <span style={{ color: t.textSecondary }}>Reasoning Dur P50</span>
              <span className="font-semibold">
                {perf.reasoningDurationP50Ms !== null ? `${fmtDur(perf.reasoningDurationP50Ms)} (${perf.reasoningDurationCoverage.covered})` : 'Unavailable'}
              </span>
            </div>
            <div style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }} className="p-2.5 rounded-[5px] border flex justify-between">
              <span style={{ color: t.textSecondary }}>Sessions With Start & End</span>
              <span className="font-semibold">
                {perf.measurableVolume.sessionsWithDuration} / {perf.measurableVolume.observedSessions}
              </span>
            </div>
            <div style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }} className="p-2.5 rounded-[5px] border flex justify-between">
              <span style={{ color: t.textSecondary }}>Mean Tokens / Session</span>
              <span className="font-semibold">{formatTokenNumber(perf.measurableVolume.tokensPerSession)}</span>
            </div>
            <div style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }} className="p-2.5 rounded-[5px] border flex justify-between">
              <span style={{ color: t.textSecondary }}>Org Model Requests</span>
              <span className="font-semibold">
                {perf.measurableVolume.orgModelRequests !== null
                  ? formatTokenNumber(perf.measurableVolume.orgModelRequests)
                  : 'Unavailable'}
              </span>
            </div>
          </div>
        </Panel>
      </div>

      <Panel
        title="Verified Collector Telemetry Capability Matrix (M3.1 Audit)"
        subtitle="Strict capability disclosure per local coding harness — unsupported metrics remain explicitly Unavailable"
        isDark={isDark}
        density={density}
        noPad
      >
        <DataTable
          isDark={isDark}
          density={density}
          rows={perf.collectorCapabilities}
          rowKey={(r) => r.sourceId}
          columns={[
            {
              key: 'label',
              label: 'Source',
              render: (r) => (
                <div>
                  <div className="font-medium">{r.label}</div>
                  <div style={{ color: t.textMuted }} className="text-[10.5px]">
                    {r.evidenceNote}
                  </div>
                </div>
              ),
            },
            {
              key: 'tokens',
              label: 'Tokens',
              render: (r) => (r.tokens ? <Check className="w-4 h-4" style={{ color: t.positive }} /> : <Minus className="w-4 h-4" style={{ color: t.textMuted }} />),
            },
            {
              key: 'ttft',
              label: 'TTFT',
              render: (r) => supportBadge(r.ttftSupport, isDark),
            },
            {
              key: 'tps',
              label: 'Visible TPS',
              render: (r) => supportBadge(r.visibleTpsSupport, isDark),
            },
            {
              key: 'e2e',
              label: 'E2E Latency',
              render: (r) => supportBadge(r.e2eSupport, isDark),
            },
            {
              key: 'reasoningTiming',
              label: 'Reasoning Time',
              render: (r) => supportBadge(r.reasoningTimingSupport, isDark),
            },
            {
              key: 'contextCompaction',
              label: 'Ctx / Compact',
              render: (r) => (
                <div className="flex items-center gap-1">
                  {r.contextSupport === 'supported' ? (
                    <ProvenanceBadge status="ok" label="Ctx %" isDark={isDark} compact />
                  ) : r.compactionSupport === 'supported' ? (
                    <ProvenanceBadge status="local" label="Compact" isDark={isDark} compact />
                  ) : (
                    <ProvenanceBadge status="unavailable" label="Unavailable" isDark={isDark} compact />
                  )}
                </div>
              ),
            },
          ]}
        />
      </Panel>
    </div>
  );
}
