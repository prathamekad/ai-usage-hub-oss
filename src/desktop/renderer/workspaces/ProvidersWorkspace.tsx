import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { compactCountField, exactAmountText } from '../../shared/common.ts';
import type { NeonViewModel } from '../../shared/neon-adapter.ts';
import { formatMoney, formatSystemStamp, formatTokenNumber } from '../../shared/neon-adapter.ts';
import type { DisplayDensity } from '../../shared/protocol.ts';
import {
  ChartTooltip,
  DataTable,
  Panel,
  PresentationState,
  ProvenanceBadge,
  ProviderBadge,
  TokenSplitBar,
} from '../neon/primitives.tsx';
import { getDensity, getProviderColor, getTheme } from '../neon/theme.ts';

export function ProvidersWorkspace({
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

  const chartData = vm.providers.map((p) => ({
    name: p.label,
    tokens: p.tokens.total.state === 'known' ? p.tokens.total.value : null,
  }));

  const syncBadgeStatus = (outcome?: string) => {
    if (outcome === 'ok' || outcome === 'empty') return 'healthy' as const;
    if (outcome === 'partial' || outcome === 'needs_credential') return 'estimated' as const;
    if (outcome === 'error' || outcome === 'stale') return 'stale' as const;
    return 'unavailable' as const;
  };

  return (
    <div className={d.sectionGap}>
      <div className={`grid grid-cols-1 xl:grid-cols-2 ${d.gridGap}`}>
        <Panel
          title="Reported Local Token Volume by Provider"
          subtitle="Attribution from explicit source provider, single-provider harnesses, or model prefixes"
          isDark={isDark}
          density={density}
        >
          {chartData.some(row => row.tokens !== null) ? (
            <div style={{ height: d.chartHeightSecondary }} className="w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} debounce={50}>
                <BarChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 4 }} barGap={4}>
                  <CartesianGrid strokeDasharray="3 3" stroke={t.gridStroke} vertical={false} />
                  <XAxis minTickGap={18} tickMargin={7} dataKey="name" tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <YAxis tickFormatter={(v) => formatTokenNumber(Number(v))} tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <Tooltip content={<ChartTooltip isDark={isDark} formatter={(v) => formatTokenNumber(Number(v))} />} />
                  <Bar isAnimationActive={false} dataKey="tokens" name="Observed Tokens" fill={t.accent} radius={[3, 3, 0, 0]} maxBarSize={32} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : <PresentationState isDark={isDark} title="No reported provider token totals in this selection" />}
        </Panel>

        <Panel
          title="Provider Token Split & Prompt Cache Hit Rate"
          subtitle="Mutually exclusive categories per resolved provider"
          isDark={isDark}
          density={density}
        >
          <div className={d.isAnalyst ? 'space-y-2' : 'space-y-3'}>
            {vm.providers.length === 0 ? (
              <div style={{ color: t.textMuted }} className="py-10 text-center text-xs">
                No provider data in current filter range.
              </div>
            ) : (
              vm.providers.map((p) => (
                <div
                  key={p.key}
                  style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                  className={`${d.isAnalyst ? 'p-2.5' : 'p-3'} rounded-[5px] border space-y-2`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <ProviderBadge providerKey={p.key} providerLabel={p.label} brandId={p.brandId} isDark={isDark} />
                      <span style={{ color: t.textMuted }} className="text-[10.5px] font-mono">
                        ({p.modelCount} models)
                      </span>
                    </div>
                    <div className="flex items-center gap-3 font-mono text-xs shrink-0">
                      <span style={{ color: t.textPrimary }}>{compactCountField(p.tokens.total).text}</span>
                      <span style={{ color: t.positive }} className="text-[11px]">
                        {p.tokens.cacheHitRatio.state === 'known' ? `${(p.tokens.cacheHitRatio.value * 100).toFixed(1)}% hit` : '—'}
                      </span>
                    </div>
                  </div>
                  <TokenSplitBar metrics={p.tokens} isDark={isDark} density={density} showLegend={false} />
                </div>
              ))
            )}
          </div>
        </Panel>
      </div>

      <Panel
        title="Connected Provider Telemetry & Sync Matrix"
        subtitle="Preserves native balance units and official collector lane availability without cross-lane sums"
        isDark={isDark}
        density={density}
        noPad
      >
        <DataTable
          isDark={isDark}
          density={density}
          rows={vm.providerCards}
          rowKey={(r) => r.id}
          columns={[
            {
              key: 'name',
              label: 'Provider',
              render: (r) => (
                <div>
                  <ProviderBadge providerKey={r.id} providerLabel={r.name} brandId={r.brandId} isDark={isDark} />
                  {r.integration?.description && (
                    <div style={{ color: t.textMuted }} className="text-[10.5px] mt-0.5 max-w-[260px] text-ellipsis-1">
                      {r.integration.description}
                    </div>
                  )}
                </div>
              ),
            },
            {
              key: 'sync',
              label: 'Sync State',
              render: (r) =>
                r.syncHealth ? (
                  <ProvenanceBadge status={syncBadgeStatus(r.syncHealth.outcome)} label={r.syncHealth.outcome.toUpperCase()} isDark={isDark} compact />
                ) : (
                  <ProvenanceBadge status="local" label="Local Only" isDark={isDark} compact />
                ),
            },
            {
              key: 'observed',
              label: 'Local Observed',
              align: 'right',
              sortValue: (r) => (r.observedSummary?.tokens.total.state === 'known' ? r.observedSummary.tokens.total.value : -1),
              render: (r) => (r.observedSummary ? compactCountField(r.observedSummary.tokens.total).text : '—'),
            },
            {
              key: 'balances',
              label: 'Native Balance',
              align: 'right',
              render: (r) => {
                const first = r.balances[0];
                if (!first) return '—';
                const unit = first.currency.state === 'known' ? first.currency.value : '';
                return (
                  <span className="font-mono text-[11px]">
                    {compactCountField(first.balance).text} {unit}
                  </span>
                );
              },
            },
            {
              key: 'billingRows',
              label: 'Billing Records',
              align: 'right',
              render: (r) => {
                const first = r.billingRows[0];
                if (!first) return r.billingRows.length > 0 ? `${r.billingRows.length}` : '—';
                const cur = first.currency.state === 'known' ? first.currency.value : '';
                return (
                  <span className="font-mono text-[11px]">
                    {r.billingRows.length} ({exactAmountText(first.amount).text} {cur})
                  </span>
                );
              },
            },
            {
              key: 'apiEquiv',
              label: 'Local API-Eq',
              align: 'right',
              render: (r) =>
                r.observedSummary?.apiEquivUsd !== null && r.observedSummary?.apiEquivUsd !== undefined
                  ? `${r.observedSummary.apiEquivPartial ? '~' : ''}${formatMoney(r.observedSummary.apiEquivUsd, vm.currency, 2, vm.currencyProvenance)}`
                  : '—',
            },
            {
              key: 'latestAt',
              label: 'Latest Sync',
              align: 'right',
              render: (r) => (
                <span style={{ color: t.textMuted }} className="text-[11px] font-mono">
                  {r.syncHealth?.latestAt ? formatSystemStamp(r.syncHealth.latestAt) : '—'}
                </span>
              ),
            },
          ]}
        />
      </Panel>

      <Panel
        title="Consumer Plan Programmatic Telemetry Disclosure"
        subtitle="Why ChatGPT, Claude & Grok consumer plans do not invent background scraping quotas"
        isDark={isDark}
        density={density}
      >
        <div className={`grid grid-cols-1 md:grid-cols-3 ${d.gridGap}`}>
          {vm.consumerFamilies.map((fam) => (
            <div
              key={fam.id}
              style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
              className="p-3 rounded-[5px] border space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold" style={{ color: getProviderColor(fam.id, t) }}>
                  {fam.name}
                </span>
                <ProvenanceBadge status="unavailable" label="Unavailable" isDark={isDark} compact />
              </div>
              <p style={{ color: t.textMuted }} className="text-[11px] leading-relaxed">
                {fam.note}
              </p>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
