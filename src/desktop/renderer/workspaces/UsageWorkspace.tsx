import { useState } from 'react';
import { Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Upload } from 'lucide-react';
import { compactCountField } from '../../shared/common.ts';
import type { NeonViewModel, SessionAnalyticsItem } from '../../shared/neon-adapter.ts';
import { formatCredits, formatDurationMs, formatMoney, formatSystemStamp, formatTokenNumber } from '../../shared/neon-adapter.ts';
import type { ChatGptActivitySummary, DashboardSnapshot, DisplayDensity, T3CodeGrokActivity } from '../../shared/protocol.ts';
import type { InspectedItem } from '../neon/InspectorDrawer.tsx';
import {
  ChartTooltip,
  CreditsLane,
  DataTable,
  MetricRibbon,
  Panel,
  PresentationState,
  ProvenanceBadge,
  ProviderBadge,
  SegmentedControl,
} from '../neon/primitives.tsx';
import { getDensity, getTheme } from '../neon/theme.ts';
import { UsageCalendarView } from '../neon/CommandCenterPanels.tsx';
import { exportPreamble, toCsv } from '../../shared/command-center.ts';
export function UsageWorkspace({
  vm,
  snapshot,
  chatGptActivity,
  t3CodeGrok,
  desktopCapabilitiesAvailable,
  isDark,
  density,
  onInspect,
  onImportChatGpt,
  onSelectDay,
  paginationScope,
}: {
  readonly vm: NeonViewModel;
  readonly snapshot: DashboardSnapshot | null;
  readonly chatGptActivity: ChatGptActivitySummary | null;
  readonly t3CodeGrok: T3CodeGrokActivity | null;
  readonly desktopCapabilitiesAvailable: boolean;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly onInspect: (item: InspectedItem) => void;
  readonly onImportChatGpt?: (alias: string) => Promise<void>;
  readonly onSelectDay?: (day: string) => void;
  readonly paginationScope?: string;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  const [groupBy, setGroupBy] = useState<'date' | 'agent' | 'project'>('date');
  const [importAlias, setImportAlias] = useState('Personal ChatGPT');
  const [importing, setImporting] = useState(false);

  const chartData =
    groupBy === 'date'
      ? vm.dailySeries.map((day) => ({
          label: day.shortDay,
          cacheRead: day.cacheRead,
          inputUncached: day.input,
          cacheWrite: day.cacheWrite,
          outputVisible: day.output,
          reasoning: day.reasoning,
          cacheHitRate: day.cacheHitPct,
        }))
      : groupBy === 'agent'
        ? vm.agents.map((a) => ({
            label: a.label,
            cacheRead: a.tokens.cacheRead.state === 'known' ? a.tokens.cacheRead.value : null,
            inputUncached: a.tokens.input.state === 'known' ? a.tokens.input.value : null,
            cacheWrite: a.tokens.cacheWrite.state === 'known' ? a.tokens.cacheWrite.value : null,
            outputVisible: a.tokens.output.state === 'known' ? a.tokens.output.value : null,
            reasoning: a.tokens.reasoning.state === 'known' ? a.tokens.reasoning.value : null,
            cacheHitRate: a.tokens.cacheHitRatio.state === 'known' ? Math.round(a.tokens.cacheHitRatio.value * 1000) / 10 : null,
          }))
        : vm.projects.slice(0, 10).map((p) => ({
            label: p.label,
            cacheRead: p.tokens.cacheRead.state === 'known' ? p.tokens.cacheRead.value : null,
            inputUncached: p.tokens.input.state === 'known' ? p.tokens.input.value : null,
            cacheWrite: p.tokens.cacheWrite.state === 'known' ? p.tokens.cacheWrite.value : null,
            outputVisible: p.tokens.output.state === 'known' ? p.tokens.output.value : null,
            reasoning: p.tokens.reasoning.state === 'known' ? p.tokens.reasoning.value : null,
            cacheHitRate: p.tokens.cacheHitRatio.state === 'known' ? Math.round(p.tokens.cacheHitRatio.value * 1000) / 10 : null,
          }));

  const providerUsageRows = snapshot?.providerUsage ?? [];

  const handleImport = async () => {
    if (!onImportChatGpt || importing || !importAlias.trim()) return;
    setImporting(true);
    try {
      await onImportChatGpt(importAlias.trim());
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className={d.sectionGap}>
      <Panel title="Usage activity" subtitle="Missing days stay missing. Click an observed day to filter that day." isDark={isDark} density={density}>
        <UsageCalendarView
          days={vm.dailySeries.map((day) => ({ day: day.day, value: day.hasObservation ? day.total : null }))}
          cohort={Boolean(vm.hermesCalendar)}
          accent={t.accent}
          border={t.border}
          track={t.trackBg}
          onSelectDay={onSelectDay}
        />
        <button
          type="button"
          className="mt-3 text-xs underline"
          onClick={() => {
            const csv = toCsv(
              ['day', 'measuredTokens', 'note'],
              vm.dailySeries.map((day) => [day.day, day.hasObservation && day.total !== null ? String(day.total) : '', 'Redacted export. Missing is blank, not zero. Not actual expenditure.']),
            );
            const preamble = exportPreamble({
              from: vm.range.from,
              to: vm.range.to,
              currency: vm.currency,
              privacy: vm.privacyRedaction,
              valuationBasis: 'API-equivalent not actual expenditure',
              limitations: ['Missing days are blank, not zero.', 'Hermes cohorts are not exact request days.'],
            });
            const blob = new Blob([`${preamble}\r\n${csv}`], { type: 'text/csv;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'ai-usage-hub-usage.csv';
            link.click();
            URL.revokeObjectURL(url);
          }}
        >Export redacted CSV</button>
      </Panel>
      <MetricRibbon
        isDark={isDark}
        density={density}
        items={[
          {
            label: 'Uncached Input Tokens',
            value: compactCountField(vm.totals.input).text,
            subtext: 'Excludes cache reads & cache writes',
            accentBar: t.tokens.inputUncached,
          },
          {
            label: 'Cache Read (Hit)',
            value: compactCountField(vm.totals.cacheRead).text,
            subtext:
              vm.totals.cacheHitRatio.state === 'known'
                ? `${(vm.totals.cacheHitRatio.value * 100).toFixed(1)}% hit rate`
                : 'Cache read unavailable',
            accentBar: t.tokens.cacheRead,
            accentColor: vm.totals.cacheRead.state === 'known' ? t.tokens.cacheRead : t.textSecondary,
          },
          {
            label: 'Cache Write',
            value: compactCountField(vm.totals.cacheWrite).text,
            subtext: 'Prompt prefix write overhead',
            accentBar: t.tokens.cacheWrite,
          },
          {
            label: 'Visible Output Tokens',
            value: compactCountField(vm.totals.output).text,
            subtext: 'Completion tokens generated',
            accentBar: t.tokens.outputVisible,
          },
          {
            label: 'Reasoning Tokens',
            value: compactCountField(vm.totals.reasoning).text,
            subtext:
              vm.totals.reasoning.state === 'known'
                ? 'Tracked separately where emitted'
                : 'Unavailable across selected sources',
            provenance: vm.totals.reasoning.state === 'known' ? 'local' : 'unknown',
            accentColor: vm.totals.reasoning.state === 'known' ? t.tokens.reasoning : t.textSecondary,
            accentBar: t.tokens.reasoning,
          },
        ]}
      />
      <CreditsLane
        credits={vm.totals.credits}
        isDark={isDark}
        estimate={vm.costBilling.kiroCreditEstimate ? {
          valueText: formatMoney(vm.costBilling.kiroCreditEstimate.usd, vm.currency, 2, vm.currencyProvenance),
          label: vm.costBilling.kiroCreditEstimate.label,
          note: vm.costBilling.kiroCreditEstimate.note,
        } : undefined}
      />

      <Panel
        title="Token Accounting & Cache Hit Ratio"
        subtitle="Reported date cohorts, not exact daily usage for cumulative Hermes sessions"
        isDark={isDark}
        density={density}
        rightAction={
          <SegmentedControl
            isDark={isDark}
            value={groupBy}
            onChange={setGroupBy}
            options={[
              { id: 'date', label: 'Timeline' },
              { id: 'agent', label: 'By Agent' },
              { id: 'project', label: 'By Project' },
            ]}
          />
        }
      >
        {chartData.some(row => [row.inputUncached, row.cacheRead, row.cacheWrite, row.outputVisible, row.reasoning, row.cacheHitRate].some(value => value != null)) ? (
          <div style={{ height: d.chartHeightPrimary + 24 }} className="w-full">
            <ResponsiveContainer width="100%" height="100%" minWidth={0} debounce={50}>
              <ComposedChart data={chartData} margin={{ top: 10, right: 8, left: 0, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={t.gridStroke} vertical={false} />
                <XAxis minTickGap={18} tickMargin={7} dataKey="label" tickFormatter={(label: string) => label.length > 18 ? `${label.slice(0, 17)}…` : label} tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} dy={4} />
                <YAxis yAxisId="left" tickFormatter={(v) => formatTokenNumber(Number(v))} tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                <YAxis yAxisId="right" orientation="right" domain={[0, 100]} tickFormatter={(v) => `${v}%`} tick={{ fontSize: 10, fill: t.positive }} tickLine={false} axisLine={false} />
                <Tooltip
                  content={
                    <ChartTooltip
                      isDark={isDark}
                      formatter={(v, name) => (name === 'Cache Hit %' ? `${v}%` : formatTokenNumber(Number(v)))}
                    />
                  }
                />
                <Bar isAnimationActive={false} yAxisId="left" dataKey="cacheRead" name="Cache Read" stackId="tok" fill={t.tokens.cacheRead} fillOpacity={0.82} />
                <Bar isAnimationActive={false} yAxisId="left" dataKey="inputUncached" name="Uncached Input" stackId="tok" fill={t.tokens.inputUncached} fillOpacity={0.86} />
                <Bar isAnimationActive={false} yAxisId="left" dataKey="cacheWrite" name="Cache Write" stackId="tok" fill={t.tokens.cacheWrite} fillOpacity={0.86} />
                <Bar isAnimationActive={false} yAxisId="left" dataKey="outputVisible" name="Visible Output" stackId="tok" fill={t.tokens.outputVisible} fillOpacity={0.9} />
                <Bar isAnimationActive={false} yAxisId="left" dataKey="reasoning" name="Reasoning" stackId="tok" fill={t.tokens.reasoning} fillOpacity={0.9} radius={[2, 2, 0, 0]} />
                <Line isAnimationActive={false} connectNulls={false} yAxisId="right" type="monotone" dataKey="cacheHitRate" name="Cache Hit %" stroke={t.positive} strokeWidth={2} dot={false} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        ) : <PresentationState isDark={isDark} title="No reported token components in this selection" />}
      </Panel>

      <Panel
        title="Granular Session Ledger"
        subtitle={`${vm.sessions.length} captured sessions matching filters — click any row to inspect exact breakdown`}
        isDark={isDark}
        density={density}
        noPad
      >
        <DataTable
          isDark={isDark}
          density={density}
          rows={vm.sessions}
          tableLabel="Granular Session Ledger"
          paginationScope={paginationScope}
          rowActionColumn="displaySessionId"
          rowKey={(r) => r.sessionKey}
          defaultSortKey="date"
          defaultSortDir="desc"
          onRowClick={(r) => onInspect({ type: 'session', data: r })}
          columns={[
            {
              key: 'displaySessionId',
              label: 'Session',
              render: (r) => (
                <span style={{ color: t.accentText }} className="font-mono text-[11px]">
                  {r.displaySessionId}
                </span>
              ),
            },
            {
              key: 'agent',
              label: 'Agent / Project',
              render: (r) => (
                <div className="max-w-[240px]">
                  <div className="text-ellipsis-1 font-medium">
                    {r.agent} · {r.date}
                  </div>
                  <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono text-ellipsis-1">
                    {r.projectLabel}
                  </div>
                </div>
              ),
            },
            {
              key: 'models',
              label: 'Provider & Model',
              sortValue: (r) => r.models[0] ?? '',
              render: (r) => (
                <div className="flex items-center gap-2">
                  <ProviderBadge providerKey={r.providerKey} providerLabel={r.providerLabel} brandId={r.brandId} modelKey={r.models[0]} isDark={isDark} compact />
                  <span className="font-mono text-[11px] text-ellipsis-1 max-w-[150px]">{r.models[0] ?? 'Aggregate'}</span>
                </div>
              ),
            },
            {
              key: 'durationMs',
              label: 'Span',
              align: 'right',
              sortValue: (r) => r.durationMs ?? -1,
              render: (r) => <span className="font-mono text-[11px]">{formatDurationMs(r.durationMs)}</span>,
            },
            {
              key: 'input',
              label: 'In (Fresh)',
              align: 'right',
              sortValue: (r) => (r.tokens.input.state === 'known' ? r.tokens.input.value : -1),
              render: (r) => compactCountField(r.tokens.input).text,
            },
            {
              key: 'cacheRead',
              label: 'Cache Read',
              align: 'right',
              sortValue: (r) => (r.tokens.cacheRead.state === 'known' ? r.tokens.cacheRead.value : -1),
              render: (r) => <span style={{ color: t.tokens.cacheRead }}>{compactCountField(r.tokens.cacheRead).text}</span>,
            },
            {
              key: 'output',
              label: 'Output',
              align: 'right',
              sortValue: (r) => (r.tokens.output.state === 'known' ? r.tokens.output.value : -1),
              render: (r) => compactCountField(r.tokens.output).text,
            },
            {
              key: 'reasoning',
              label: 'Reasoning',
              align: 'right',
              sortValue: (r) => (r.tokens.reasoning.state === 'known' ? r.tokens.reasoning.value : -1),
              render: (r) =>
                r.tokens.reasoning.state === 'known' ? (
                  <span style={{ color: t.tokens.reasoning }}>{compactCountField(r.tokens.reasoning).text}</span>
                ) : (
                  <ProvenanceBadge status="unknown" label="UNK" isDark={isDark} compact />
                ),
            },
            {
              key: 'total',
              label: 'Total',
              align: 'right',
              sortValue: (r) => (r.tokens.total.state === 'known' ? r.tokens.total.value : -1),
              render: (r) => <span className="font-semibold">{compactCountField(r.tokens.total).text}</span>,
            },
            // Kiro meters turns in credits and records no tokens; the column appears only when credits exist.
            ...(vm.sessions.some((s) => s.credits.state === 'known')
              ? [{
                  key: 'credits',
                  label: 'Credits',
                  align: 'right' as const,
                  sortValue: (r: SessionAnalyticsItem) => (r.credits.state === 'known' ? r.credits.value : -1),
                  render: (r: SessionAnalyticsItem) => formatCredits(r.credits) ?? '—',
                }]
              : []),
          ]}
        />
      </Panel>

      <div className={`grid grid-cols-1 xl:grid-cols-2 ${d.gridGap}`}>
        <Panel
          title="Provider-Reported Organization Usage (Isolated Lane)"
          subtitle="Never added to local history totals — separate authoritative API telemetry"
          isDark={isDark}
          density={density}
          noPad
        >
          <DataTable
            isDark={isDark}
            density={density}
            rows={providerUsageRows}
            rowKey={(r) => r.naturalKey}
            defaultSortKey="periodStart"
            defaultSortDir="desc"
            emptyTitle="No provider-reported org usage records collected yet"
            columns={[
              { key: 'provider', label: 'Provider', render: (r) => <span className="font-medium">{r.provider}</span> },
              {
                key: 'model',
                label: 'Model',
                sortValue: (r) => (r.model.state === 'known' ? r.model.value : ''),
                render: (r) => <span className="font-mono text-[11px]">{r.model.state === 'known' ? r.model.value : 'All'}</span>,
              },
              {
                key: 'requests',
                label: 'Requests',
                align: 'right',
                sortValue: (r) => (r.modelRequests.state === 'known' ? r.modelRequests.value : -1),
                render: (r) => compactCountField(r.modelRequests).text,
              },
              {
                key: 'total',
                label: 'Org Tokens',
                align: 'right',
                sortValue: (r) => (r.tokens.total.state === 'known' ? r.tokens.total.value : -1),
                render: (r) => compactCountField(r.tokens.total).text,
              },
            ]}
          />
        </Panel>

        <div className={d.sectionGap}>
          <Panel
            title="ChatGPT Visible-Text Activity Import (Separate Consumer Lane)"
            subtitle="Local count & estimate from user-selected export archive — never prompt content"
            isDark={isDark}
            density={density}
            rightAction={
              desktopCapabilitiesAvailable && onImportChatGpt ? (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={importAlias}
                    onChange={(e) => setImportAlias(e.target.value)}
                    aria-label="Account alias"
                    style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                    className="px-2 py-1 text-[11px] rounded-[4px] border w-32"
                  />
                  <button
                    type="button"
                    disabled={importing}
                    onClick={handleImport}
                    style={{ backgroundColor: t.accent, color: t.onAccent }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] rounded-[4px] hover:opacity-90 disabled:opacity-50"
                  >
                    <Upload className="w-3 h-3" />
                    {importing ? 'Importing…' : 'Import Export'}
                  </button>
                </div>
              ) : (
                <ProvenanceBadge status="unavailable" label="Desktop Only" isDark={isDark} compact />
              )
            }
          >
            {chatGptActivity && chatGptActivity.accounts.length > 0 ? (
              <div className="space-y-2 text-xs font-mono">
                {chatGptActivity.accounts.slice(0, 5).map((acc) => (
                  <div
                    key={acc.accountAlias}
                    style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                    className="px-3 py-2 rounded-[4px] border flex items-center justify-between"
                  >
                    <span>
                      {vm.privacyRedaction ? 'Redacted Account' : acc.accountAlias} · {acc.lastObservedDay ?? 'n/a'}
                    </span>
                    <span style={{ color: t.textSecondary }}>
                      {acc.messages} msgs · ~{formatTokenNumber(acc.estimatedVisibleTokens)} vis tok
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ color: t.textMuted }} className="text-xs">
                No imported ChatGPT consumer export accounts recorded yet.
              </div>
            )}
          </Panel>

          <Panel
            title="T3 Code Grok Desktop Activity"
            subtitle="Local measured conversation counts from T3 Code state — isolated from billing"
            isDark={isDark}
            density={density}
          >
            {t3CodeGrok && t3CodeGrok.models.length > 0 ? (
              <div className="space-y-2 text-xs font-mono">
                <div className="flex justify-between" style={{ color: t.textSecondary }}>
                  <span>Completed Turns</span>
                  <span style={{ color: t.textPrimary }}>{t3CodeGrok.completedTurns}</span>
                </div>
                <div className="flex justify-between" style={{ color: t.textSecondary }}>
                  <span>Turns Without Token Data</span>
                  <span style={{ color: t.textPrimary }}>{t3CodeGrok.turnsWithoutTokenData}</span>
                </div>
                <div className="flex justify-between" style={{ color: t.textSecondary }}>
                  <span>Last Checked</span>
                  <span>{formatSystemStamp(t3CodeGrok.checkedAt)}</span>
                </div>
              </div>
            ) : (
              <div style={{ color: t.textMuted }} className="text-xs">
                No T3 Code Grok session summary recorded on disk.
              </div>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
