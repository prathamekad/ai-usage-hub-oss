import { FolderGit2 } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { compactCountField } from '../../shared/common.ts';
import type { NeonViewModel } from '../../shared/neon-adapter.ts';
import { formatMoney, formatTokenNumber } from '../../shared/neon-adapter.ts';
import type { DisplayDensity } from '../../shared/protocol.ts';
import type { InspectedItem } from '../neon/InspectorDrawer.tsx';
import { ChartTooltip, DataTable, Panel, PresentationState, ProvenanceBadge } from '../neon/primitives.tsx';
import { getDensity, getTheme } from '../neon/theme.ts';

export function ProjectsWorkspace({
  vm,
  isDark,
  density,
  onInspect,
}: {
  readonly vm: NeonViewModel;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly onInspect: (item: InspectedItem) => void;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);

  const chartProjects = vm.projects.slice(0, 10).map((p) => ({
    name: p.label,
    tokens: p.tokens.total.state === 'known' ? p.tokens.total.value : null,
    cacheRead: p.tokens.cacheRead.state === 'known' ? p.tokens.cacheRead.value : null,
  }));

  const unattributed = vm.projects.find((p) => !p.attributed);
  const totalTok = vm.totals.total.state === 'known' ? vm.totals.total.value : null;
  const unattrTok = !unattributed ? 0 : unattributed.tokens.total.state === 'known' ? unattributed.tokens.total.value : null;
  const attrPct = totalTok && unattrTok !== null ? Math.max(0, Math.min(100, ((totalTok - unattrTok) / totalTok) * 100)) : null;

  return (
    <div className={d.sectionGap}>
      <div className={`grid grid-cols-1 xl:grid-cols-3 ${d.gridGap}`}>
        <Panel
          title="Top Workspaces & Projects by Token Volume"
          subtitle="Hashed workspace identities — unknown project directories remain explicitly unattributed"
          isDark={isDark}
          density={density}
          className="xl:col-span-2"
        >
          {chartProjects.some(row => row.tokens !== null || row.cacheRead !== null) ? (
            <div style={{ height: d.chartHeightSecondary + 24 }} className="w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} debounce={50}>
                <BarChart data={chartProjects} layout="vertical" margin={{ top: 4, right: 16, left: 20, bottom: 4 }} barGap={3}>
                  <CartesianGrid strokeDasharray="3 3" stroke={t.gridStroke} horizontal={false} />
                  <XAxis minTickGap={18} tickMargin={7} type="number" tickFormatter={(v) => formatTokenNumber(Number(v))} tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <YAxis type="category" dataKey="name" width={140} tickFormatter={(label: string) => label.length > 22 ? `${label.slice(0, 20)}…` : label} tick={{ fontSize: 11, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <Tooltip content={<ChartTooltip isDark={isDark} formatter={(v) => formatTokenNumber(Number(v))} />} />
                  <Bar isAnimationActive={false} dataKey="tokens" name="Total Tokens" fill={t.tokens.inputUncached} radius={[0, 3, 3, 0]} maxBarSize={14} />
                  <Bar isAnimationActive={false} dataKey="cacheRead" name="Cache Read" fill={t.accent} radius={[0, 3, 3, 0]} maxBarSize={14} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : <PresentationState isDark={isDark} title="No reported project token metrics in this selection" />}
        </Panel>

        <Panel
          title="Attribution Hygiene"
          subtitle="Tracking unattributed sessions & unmatched workspaces"
          isDark={isDark}
          density={density}
        >
          <div className="space-y-4">
            <div>
              <div className="flex items-baseline justify-between mb-2">
                <span style={{ color: t.textSecondary }} className="text-xs">
                  Project Attribution Coverage
                </span>
                <span style={{ color: attrPct === null ? t.textSecondary : t.positive }} className="font-mono text-xl font-semibold">
                  {attrPct === null ? 'Unavailable' : `${attrPct.toFixed(1)}%`}
                </span>
              </div>
              <div style={{ backgroundColor: t.trackBg }} className="h-2 rounded-[3px] overflow-hidden" aria-hidden="true">
                {attrPct !== null && <div className="h-full rounded-[3px]" style={{ width: `${attrPct}%`, backgroundColor: t.positive }} />}
              </div>
            </div>
            <div style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }} className="p-3.5 rounded-[5px] border text-xs space-y-2">
              <div style={{ color: t.textPrimary }} className="font-semibold">
                Explicitly Unattributed Lane
              </div>
              <div className="flex justify-between font-mono text-[11px]">
                <span style={{ color: t.textMuted }}>Observed Tokens:</span>
                <span style={{ color: t.textPrimary }}>{unattributed ? compactCountField(unattributed.tokens.total).text : 'No observations'}</span>
              </div>
              <div className="flex justify-between font-mono text-[11px]">
                <span style={{ color: t.textMuted }}>API-Eq Value:</span>
                <span style={{ color: t.textPrimary }}>
                  {unattributed?.apiEquivUsd !== null && unattributed?.apiEquivUsd !== undefined
                    ? `${unattributed.apiEquivPartial ? '~' : ''}${formatMoney(unattributed.apiEquivUsd, vm.currency, 2, vm.currencyProvenance)}`
                    : '—'}
                </span>
              </div>
              <p style={{ color: t.textMuted }} className="text-[11px] pt-1 leading-relaxed">
                Sessions from sources without workspace metadata remain isolated here instead of guessing a project.
              </p>
            </div>
          </div>
        </Panel>
      </div>

      <Panel
        title="Coding-Agent Harness Comparison"
        subtitle="Click any agent to view selected collector, skipped duplicates & token composition"
        isDark={isDark}
        density={density}
        noPad
      >
        <DataTable
          isDark={isDark}
          density={density}
          rows={vm.agents}
          rowKey={(r) => r.agent}
          onRowClick={(r) => onInspect({ type: 'agent', data: r })}
          columns={[
            {
              key: 'label',
              label: 'Coding Agent / Harness',
              render: (r) => <span className="font-semibold">{r.label}</span>,
            },
            {
              key: 'selectedSource',
              label: 'Authoritative Source',
              render: (r) => <span className="font-mono text-[11px]">{r.selectedSource}</span>,
            },
            {
              key: 'providers',
              label: 'Providers',
              sortValue: (r) => r.providers.join(', '),
              render: (r) => <span className="text-[11px]">{r.providers.join(', ') || 'Unattributed'}</span>,
            },
            {
              key: 'total',
              label: 'Observed Tokens',
              align: 'right',
              sortValue: (r) => (r.tokens.total.state === 'known' ? r.tokens.total.value : -1),
              render: (r) => compactCountField(r.tokens.total).text,
            },
            {
              key: 'apiEquivUsd',
              label: 'API-Eq Val',
              align: 'right',
              sortValue: (r) => r.apiEquivUsd ?? -1,
              render: (r) => (r.apiEquivUsd !== null ? `${r.apiEquivPartial ? '~' : ''}${formatMoney(r.apiEquivUsd, vm.currency, 2, vm.currencyProvenance)}` : 'Unknown'),
            },
          ]}
        />
      </Panel>

      <Panel
        title={`Project Attribution Ledger (${vm.projects.length})`}
        subtitle="Click any project to inspect models, agents, and exact token composition"
        isDark={isDark}
        density={density}
        noPad
      >
        <DataTable
          isDark={isDark}
          density={density}
          rows={vm.projects}
          rowKey={(r) => r.projectId}
          defaultSortKey="total"
          defaultSortDir="desc"
          onRowClick={(r) => onInspect({ type: 'project', data: r })}
          columns={[
            {
              key: 'label',
              label: 'Project / Workspace',
              render: (r) => (
                <div className="flex items-center gap-2">
                  <FolderGit2 className="w-3.5 h-3.5 shrink-0" style={{ color: r.attributed ? t.accent : t.textMuted }} />
                  <div>
                    <div className="font-medium flex items-center gap-2">
                      {r.label}
                      {!r.attributed && <ProvenanceBadge status="unknown" label="Unattributed" isDark={isDark} compact />}
                    </div>
                    <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono">
                      {r.agents.join(', ')} · {r.models.length} models
                    </div>
                  </div>
                </div>
              ),
            },
            {
              key: 'providers',
              label: 'Providers',
              sortValue: (r) => r.providers.join(', '),
              render: (r) => <span className="text-[11px]">{r.providers.join(', ') || '—'}</span>,
            },
            {
              key: 'total',
              label: 'Tokens',
              align: 'right',
              sortValue: (r) => (r.tokens.total.state === 'known' ? r.tokens.total.value : -1),
              render: (r) => compactCountField(r.tokens.total).text,
            },
            {
              key: 'cacheHitRatio',
              label: 'Cache Hit',
              align: 'right',
              sortValue: (r) => (r.tokens.cacheHitRatio.state === 'known' ? r.tokens.cacheHitRatio.value : -1),
              render: (r) =>
                r.tokens.cacheHitRatio.state === 'known' ? (
                  <span style={{ color: t.positive }}>{(r.tokens.cacheHitRatio.value * 100).toFixed(1)}%</span>
                ) : (
                  '—'
                ),
            },
            {
              key: 'apiEquivUsd',
              label: 'API-Eq Val',
              align: 'right',
              sortValue: (r) => r.apiEquivUsd ?? -1,
              render: (r) =>
                r.apiEquivUsd !== null ? (
                  <span className="font-semibold">{r.apiEquivPartial ? '~' : ''}{formatMoney(r.apiEquivUsd, vm.currency, 2, vm.currencyProvenance)}</span>
                ) : (
                  '—'
                ),
            },
          ]}
        />
      </Panel>
    </div>
  );
}
