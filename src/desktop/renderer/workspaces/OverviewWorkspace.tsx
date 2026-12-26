import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { subscriptionRoi, quotaAvailability, hermesPoolStatus, periodFeeAllocations } from '../../shared/overview-subscription-kpis.ts';
import { ArrowDown, ArrowUp, ChevronRight, Info, SlidersHorizontal } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { compactCountField, localDayResetLabel } from '../../shared/common.ts';
import type { NeonViewModel, WorkspaceId } from '../../shared/neon-adapter.ts';
import {
  formatCredits,
  formatDurationMs,
  formatMoney,
  formatTokenNumber,
} from '../../shared/neon-adapter.ts';
import type { DisplayDensity } from '../../shared/protocol.ts';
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
  TokenSplitBar,
} from '../neon/primitives.tsx';
import { getDensity, getProviderColor, getTheme } from '../neon/theme.ts';
import { InsightList, RoiBars } from '../neon/CommandCenterPanels.tsx';
import {
  comparePeriods,
  defaultLayout,
  leadingKnown,
  LOCKED_WIDGETS,
  moveWidget,
  pricingCoverageInsight,
  quotaInsight,
  redactFinancialText,
  sharePresentation,
  staleCollectorInsight,
  toggleWidget,
  trendPoint,
  unusualUsageInsight,
} from '../../shared/command-center.ts';
import type { DashboardLayout, ObservedDay, WidgetId } from '../../shared/command-center.ts';

const widgetLabels: Record<WidgetId, string> = {
  kpi: 'Key metrics',
  availability: 'Quota source comparison',
  intelligence: 'Model and effort',
  roiQuota: 'Subscription details',
  composition: 'Token composition',
  trend: 'Usage trend and providers',
  insights: 'Measured insights',
};

export function LocalDaySummary({ day, timeZone, isDark }: {
  readonly day: string;
  readonly timeZone?: string;
  readonly isDark: boolean;
}) {
  const t = getTheme(isDark);
  return (
    <p className="text-xs" style={{ color: t.textSecondary }}>
      <span className="font-semibold">{localDayResetLabel(day, timeZone)}</span>
    </p>
  );
}

function OverviewInfo({ label, isDark, children }: { label: string; isDark: boolean; children: ReactNode }) {
  const id = useId();
  const t = getTheme(isDark);
  return (
    <>
      <button type="button" className="overview-info-trigger inline-grid size-6 shrink-0 place-items-center rounded" aria-label={label} title={label} popoverTarget={id} style={{ color: t.textSecondary }}>
        <Info aria-hidden="true" className="size-4" />
      </button>
      <div id={id} popover="auto" className="overview-info border rounded-md p-3 text-xs leading-relaxed" style={{ backgroundColor: t.surface, borderColor: t.border, color: t.textPrimary }}>
        {children}
      </div>
    </>
  );
}

function DashboardLayoutControl({ layout, onLayout, isDark }: {
  layout: DashboardLayout;
  onLayout: (layout: DashboardLayout) => void;
  isDark: boolean;
}) {
  const t = getTheme(isDark);
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const actionClass = 'hub-action rounded-md border px-2.5 py-1.5';
  return (
    <>
      <button type="button" className={`${actionClass} ml-auto inline-flex items-center gap-1.5`} aria-label="Edit dashboard layout" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
        <SlidersHorizontal aria-hidden="true" className="size-4" /> Layout
      </button>
      <dialog ref={dialog} aria-labelledby={titleId} className="overview-layout rounded-lg border p-4 text-sm" style={{ backgroundColor: t.surface, borderColor: t.border, color: t.textPrimary }}>
        <h2 id={titleId} className="font-semibold">Dashboard layout</h2>
        <p className="mt-1 text-xs" style={{ color: t.textSecondary }}>Reorder sections or choose which to show. Subscription details appear only when data is available.</p>
        <ol className="my-3">
          {layout.order.map((id, index) => {
            const label = widgetLabels[id];
            const required = LOCKED_WIDGETS.some((locked) => locked === id);
            return (
              <li key={id} className="flex min-w-0 items-center justify-between gap-3 border-b py-2" style={{ borderColor: t.borderSubtle }}>
                {required ? <span>{label}</span> : <label className="flex min-w-0 items-center gap-2">
                  <input type="checkbox" className="shrink-0" style={{ accentColor: t.accent }} checked={!layout.hidden.includes(id)} onChange={() => onLayout(toggleWidget(layout, id))} />
                  {label}
                </label>}
                <span className="flex shrink-0 gap-1">
                  <button type="button" className={`${actionClass} disabled:opacity-40`} aria-label={`Move ${label} up`} disabled={index === 0} onClick={() => onLayout(moveWidget(layout, id, -1))}><ArrowUp aria-hidden="true" className="size-3.5" /></button>
                  <button type="button" className={`${actionClass} disabled:opacity-40`} aria-label={`Move ${label} down`} disabled={index === layout.order.length - 1} onClick={() => onLayout(moveWidget(layout, id, 1))}><ArrowDown aria-hidden="true" className="size-3.5" /></button>
                </span>
              </li>
            );
          })}
        </ol>
        <form method="dialog" className="flex flex-wrap justify-between gap-2 text-xs">
          <button type="button" className={actionClass} onClick={() => onLayout(defaultLayout())}>Reset layout</button>
          <button className={`${actionClass} font-semibold`} autoFocus>Done</button>
        </form>
      </dialog>
    </>
  );
}

export function OverviewWorkspace({
  vm,
  isDark,
  density,
  quotaAlertThreshold,
  rangeSummary,
  onNavigate,
  onInspect,
  comparisonDays = null,
  comparisonStatus = 'idle',
  onCompare,
  layout = defaultLayout(),
  onLayout,
  layoutRecovered = false,
}: {
  readonly vm: NeonViewModel;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly quotaAlertThreshold: number;
  readonly rangeSummary?: ReactNode;
  readonly onNavigate: (id: WorkspaceId) => void;
  readonly onInspect: (item: InspectedItem) => void;
  readonly comparisonDays?: readonly ObservedDay[] | null;
  readonly comparisonStatus?: 'idle' | 'loading' | 'unavailable' | 'ready';
  readonly onCompare?: () => void;
  readonly layout?: DashboardLayout;
  readonly onLayout?: (layout: DashboardLayout) => void;
  readonly layoutRecovered?: boolean;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);

  const [now,setNow]=useState(Date.now());
  useEffect(()=>{const id=window.setInterval(()=>setNow(Date.now()),30000);return ()=>window.clearInterval(id);},[]);
  const profiles=vm.subscriptions.profiles;
  const roi=subscriptionRoi(profiles.map(p=>p.profile),profiles.flatMap(p=>p.allReadings),vm.range,vm.currencyProvenance,vm.activeFilterCount>0);
  const recordedFees=periodFeeAllocations(profiles.map(p=>p.profile),profiles.flatMap(p=>p.allReadings),vm.range,vm.activeFilterCount>0);
  const feeOnly=roi.ratio===null && recordedFees.readingCount>0;
  const quota=quotaAvailability(vm.subscriptions.providerQuotas,profiles,quotaAlertThreshold,now);
  const measured=quota.ready+quota.low+quota.exhausted;
  const pool=hermesPoolStatus(vm.subscriptions.providerQuotas,now);
  const roiMoney=(v:number|null)=>v===null?'Unavailable':(roi.currency??'')+' '+v.toLocaleString('en-IN',{maximumFractionDigits:2});

  const apiEquivDisplay =
    vm.costBilling.apiEquivalent.estimateUsd !== null
      ? `${vm.costBilling.apiEquivalent.unpricedModels.length > 0 ? '~' : ''}${formatMoney(vm.costBilling.apiEquivalent.estimateUsd, vm.currency, 2, vm.currencyProvenance)}`
      : vm.models.length > 0
        ? 'Pricing Unknown'
        : 'Unavailable';

  const chartData = vm.dailySeries.map((day) => {
    const point = trendPoint(day);
    return {
      label: day.shortDay,
      ...point,
      hasObservation: day.hasObservation,
    };
  });

  const cacheHitText =
    vm.totals.cacheHitRatio.state === 'known'
      ? `${(vm.totals.cacheHitRatio.value * 100).toFixed(1)}%`
      : 'Unavailable';

  const intel=vm.modelIntelligence;
  const topModel=intel.leaders.length===1?intel.leaders[0]:null;
  const effort=vm.hermesSessionEffort;
  const topEffort=effort?.leaders.length===1?effort.leaders[0]:null;
  const money = (text: string) => redactFinancialText(text, vm.privacyRedaction);
  const kiroEstimate = vm.costBilling.kiroCreditEstimate;
  const kiroEstimateLane = kiroEstimate
    ? { valueText: money(formatMoney(kiroEstimate.usd, vm.currency, 2, vm.currencyProvenance)), label: kiroEstimate.label, note: kiroEstimate.note }
    : undefined;
  const roiScale = roi.ratio !== null && roi.valueAmount !== null && roi.spendAmount !== null
    ? { ratio: roi.ratio, value: roi.valueAmount, fee: roi.spendAmount }
    : null;
  const currentDays: ObservedDay[] = vm.dailySeries.map((day) => ({
    day: day.day,
    tokens: day.hasObservation ? day.total : null,
    value: day.hasObservation ? day.estimatedCostUsd : null,
  }));
  const comparison = comparisonStatus === 'ready' && comparisonDays && comparisonDays.length === currentDays.length
    ? comparePeriods(currentDays, comparisonDays, false)
    : null;
  const agentLeaders = leadingKnown(vm.agents, (agent) => agent.tokens.total.state === 'known' ? agent.tokens.total.value : null);
  const showComparison = onCompare !== undefined;
  const widgets: Record<WidgetId, ReactNode> = {
    insights: <Panel title="Measured insights" subtitle="Measured local data" isDark={isDark} density={density}><InsightList insights={[
        pricingCoverageInsight(vm.costBilling.apiEquivalent.unpricedModels.length, 'unpriced'),
        quotaInsight({ low: quota.low, exhausted: quota.exhausted, measured: measured > 0 }),
        staleCollectorInsight(vm.collectors.items.filter((item) => item.status === 'stale').length, vm.collectors.items.filter((item) => item.status === 'error').length),
        unusualUsageInsight(currentDays),
      ]} onOpen={(action) => onNavigate(action as WorkspaceId)} /></Panel>,
    kpi: <><div className="overview-kpis"><MetricRibbon
        isDark={isDark}
        density={density}
        items={[
          {
            label: 'Reported Usage Tokens',
            value: compactCountField(vm.totals.total).text,
            subtext: 'Reported in the selected period',
            provenance: vm.totals.total.state === 'known' ? 'local' : 'unknown',
            provenanceLabel: vm.totals.total.state === 'known' ? 'Local' : 'Unknown',
            onClick: () => onNavigate('usage'),
          },
          {
            label: 'Subscription ROI',
            value: roi.ratio===null?(feeOnly?'Fee recorded':'Unavailable'):roi.ratio.toFixed(1)+'×',
            subtext: roi.ratio === null ? (feeOnly ? 'Manual fee only · API value not recorded' : 'No comparable fee and value') : 'API value vs. period fee',
            detail: roi.ratio === null ? undefined : money(`~${roiMoney(roi.valueAmount)} value · ${roiMoney(roi.spendAmount)} fee`),
            provenance: roi.ratio===null?(feeOnly?'manual':'unknown'):'estimated',
            provenanceLabel: roi.ratio===null?(feeOnly?'Manual':roi.matched<roi.profiles?'Partial':'Not set'):roi.matched<roi.profiles?'Partial':'Estimated',
            provenanceTitle: roi.reason+' '+roi.matched+'/'+roi.profiles+' profiles matched.',
            accentBar: t.tokens.inputUncached,
            accentColor: roi.ratio===null?t.textSecondary:t.accentText,
            onClick:()=>onNavigate('subscriptions'),
          },
          {
            label: 'API-Equivalent Value',
            value: money(apiEquivDisplay),
            subtext: vm.costBilling.apiEquivalent.coverageText,
            detail: kiroEstimate
              ? money(`Token-measured only · ~${formatMoney(kiroEstimate.combinedApiEquivalentUsd, vm.currency, 2, vm.currencyProvenance)} incl. ${kiroEstimate.label}`)
              : undefined,
            provenance:
              vm.costBilling.apiEquivalent.estimateUsd === null
                ? 'unknown'
                : vm.costBilling.apiEquivalent.unpricedModels.length > 0
                  ? 'estimated'
                  : 'verified',
            provenanceLabel:
              vm.costBilling.apiEquivalent.estimateUsd === null
                ? 'Unknown'
                : vm.costBilling.apiEquivalent.unpricedModels.length > 0
                  ? 'Partial'
                  : 'Catalog',
            accentBar: t.accent,
            accentColor: t.accentText,
            onClick: () => onNavigate('models'),
          },
          {
            label: 'Cache Hit Efficiency',
            value: cacheHitText,
            subtext:
              vm.costBilling.estimatedCacheSavings.usd !== null
                ? `Est. saved ${formatMoney(vm.costBilling.estimatedCacheSavings.usd, vm.currency, 2, vm.currencyProvenance)}`
                : 'Cache Read / (Uncached In + Cache Read)',
            provenance: vm.totals.cacheHitRatio.state === 'known' ? 'verified' : 'unknown',
            accentColor: vm.totals.cacheHitRatio.state === 'known' ? t.positive : t.textSecondary,
            onClick: () => onNavigate('usage'),
          },
          {
            label: 'Quota Availability',
            value: measured?quota.ready+' / '+quota.total+' ready':pool.available+pool.blocked>0?pool.available+' / '+pool.total+' eligible':'Unavailable',
            subtext: measured?quota.low+' low · '+quota.exhausted+' exhausted · '+quota.unknown+' unknown':quota.total?quota.total+' stale or unmeasured windows':quota.statusOnly?pool.blocked+' blocked · '+pool.unknown+' unknown (Hermes status)':'No measured quota windows',
            detail: measured ? quota.nextReset : undefined,
            provenance: measured?(quota.source==='manual'?'manual':'estimated'):'unknown',
            provenanceLabel: measured?(quota.source==='manual'?'Manual':'Tracked'):pool.available+pool.blocked>0?'Pool status':'Unknown',
            provenanceTitle: measured
              ? 'Measured quota windows (not accounts). Provider and manual windows are separate. Readings must be fresh within 15 minutes. Usage filters do not apply.'
              : pool.total ? 'Hermes routing status only; capacity is unknown.' : 'No current measured quota windows.',
            accentColor: measured&&quota.low+quota.exhausted===0&&quota.unknown===0?t.positive:t.textPrimary,
            onClick:()=>onNavigate('subscriptions'),
          },
        ]}
      /></div><CreditsLane credits={vm.totals.credits} isDark={isDark} estimate={kiroEstimateLane} /></>,

    availability: quota.manualWindows.total > 0 && quota.providerWindows.total > 0 ? <p className="text-xs" style={{ color: t.textSecondary }}>Ready windows: {quota.providerWindows.ready}/{quota.providerWindows.total} provider · {quota.manualWindows.ready}/{quota.manualWindows.total} manual (shown separately)</p> : null,
    intelligence: <div className="overview-pair grid gap-3">
        <div className="neon-leader min-w-0 rounded-md border p-4" style={{borderColor:t.border,backgroundColor:t.surface}}>
          <div className="flex items-center justify-between gap-2 text-xs" style={{ color: t.textSecondary }}>
            <h3>Leading model by measured tokens</h3>
            <OverviewInfo label="About leading model" isDark={isDark}>
              <p>{intel.coverageNote}</p>
              <p className="mt-1">{intel.modelCoverage === null ? 'Model coverage unavailable.' : `${(intel.modelCoverage * 100).toFixed(1)}% of measured tokens have model labels.`}</p>
            </OverviewInfo>
          </div>
          <button type="button" className="mt-1 font-semibold text-base hover:underline text-left [overflow-wrap:anywhere]" onClick={() => onNavigate('models')}>{topModel?.model ?? (intel.leaders.length > 1 ? 'Tied leaders' : 'Unavailable')}</button>
          <p className="mt-1 text-xs [overflow-wrap:anywhere]" style={{ color: t.textSecondary }}>
            {intel.leaders.length > 0 ? `${formatTokenNumber(intel.leaders[0]!.tokens)} measured tokens${topModel?.provider ? ` · ${topModel.provider}` : intel.leaders.length > 1 ? ' each' : ''}` : 'No model ranking available'}
          </p>
        </div>
        <div className="neon-leader min-w-0 rounded-md border p-4" style={{borderColor:t.border,backgroundColor:t.surface}}>
          <div className="flex items-center justify-between gap-2 text-xs" style={{ color: t.textSecondary }}>
            <h3>Hermes recorded session effort</h3>
            <OverviewInfo label="About Hermes recorded session effort" isDark={isDark}>
              <p>Most common recorded setting among eligible Hermes sessions in scope. Reasoning-token counts and turn timings are not settings or evidence of effective request effort.</p>
              <p className="mt-1">Versioned effective-request rows: {vm.provenance.evidenceClasses.effective_request.rows}. Legacy isolated: {vm.provenance.legacyIsolated.rows}.</p>
              <p className="mt-1">Leading agent by measured tokens: {agentLeaders.leaders.length === 1 ? agentLeaders.leaders[0]?.label : agentLeaders.leaders.length > 1 ? 'Tied agents' : 'Unavailable'}. Unknown agent totals withheld: {agentLeaders.withheldUnknown}. Model names are not roles.</p>
            </OverviewInfo>
          </div>
          <button type="button" className="mt-1 font-semibold text-base capitalize hover:underline text-left" onClick={() => onNavigate('models')}>{topEffort?.effort ?? ((effort?.leaders.length ?? 0) > 1 ? 'Tied settings' : 'Unavailable')}</button>
          <p className="mt-1 text-xs" style={{ color: t.textSecondary }}>
            {effort ? `${effort.known} of ${effort.total} eligible sessions have settings` : 'No session settings available in this scope'}
          </p>
        </div>
      </div>,
    roiQuota: (roiScale || quota.total > 0) ? <div className={`grid gap-3 ${roiScale && quota.total > 0 ? 'overview-pair' : ''}`}>
        {roiScale && <Panel title="Subscription ROI" subtitle="API-equivalent value vs. recorded fee" isDark={isDark} density={density}>
            <RoiBars
              value={roiScale.value}
              fee={roiScale.fee}
              valueLabel={`API-equivalent value ${money(roiMoney(roiScale.value))}`}
              feeLabel={`Recorded fee ${money(roiMoney(roiScale.fee))}`}
              ratioLabel={`${roiScale.ratio.toFixed(1)}× · ${roi.matched}/${roi.profiles} profiles`}
              accent={t.accent}
              valueColor={t.tokens.inputUncached}
              track={t.border}
            />
        </Panel>}
        {quota.total > 0 && <Panel title="Quota availability" subtitle={`${quota.source === 'manual' ? 'Manual' : 'Provider'} windows`} isDark={isDark} density={density}>
          <div className="overview-quota-counts grid gap-2" aria-label="Quota availability chart">
            {[['Ready',quota.ready,t.positive],['Low',quota.low,t.warning],['Exhausted',quota.exhausted,t.danger],['Unknown',quota.unknown,t.textMuted]].map(([label,count,color]) => (
              <div key={String(label)} className="rounded border p-2" style={{borderColor:t.border}}>
                <div className="text-[10px] uppercase" style={{color:t.textSecondary}}>{label}</div>
                <div className="font-mono text-lg" style={{color:String(color)}}>{count}</div>
              </div>
            ))}
          </div>
        </Panel>}
      </div> : null,
    composition: <>
      {vm.sourceCoverageIssues?.length ? <p role="status" className="text-xs" style={{ color: t.textSecondary }}>Source coverage incomplete: {vm.sourceCoverageIssues.length} ambiguous archive {vm.sourceCoverageIssues.length === 1 ? 'date' : 'dates'} withheld.</p> : null}
      {vm.hermesCalendar && <details className="rounded-md border px-3 py-2 text-xs" style={{ borderColor: t.border, color: t.textSecondary }}>
        <summary className="cursor-pointer font-medium">Hermes calendar coverage</summary>
        <p className="mt-2">Direct session/model start cohort ({vm.hermesCalendar.timeZone}): {compactCountField(vm.hermesCalendar.cohortTotal).text} reported tokens; {compactCountField(vm.hermesCalendar.unallocated).text} not allocatable to a single day ({vm.hermesCalendar.crossDayRows} cross-day and {vm.hermesCalendar.openOrInvalidRows} open or invalid intervals). {vm.hermesCalendar.unanchoredOutsideRangeRows ? `${vm.hermesCalendar.unanchoredOutsideRangeRows} rows lack a usable date. ` : ''}Separate evidence; do not add to headline totals.</p>
      </details>}
      <Panel
        title="Token Accounting Composition"
        subtitle="Mutually exclusive categories — Uncached Input + Cache Read + Cache Write + Visible Output + Reasoning"
        isDark={isDark}
        density={density}
        rightAction={
          <button
            type="button"
            onClick={() => onNavigate('usage')}
            style={{ color: t.accentText }}
            className="text-[11px] font-mono hover:underline flex items-center gap-1"
          >
            Deep Token Ledger <ChevronRight className="w-3.5 h-3.5" />
          </button>
        }
      >
        <TokenSplitBar metrics={vm.totals} isDark={isDark} density={density} />
      </Panel>
    </>,

    trend: <div className={`grid grid-cols-1 xl:grid-cols-3 ${d.gridGap}`}>
        <Panel
          title="Reported Token Volume by Date Cohort"
          subtitle="Hermes totals may span dates; not exact request-day usage"
          isDark={isDark}
          density={density}
          className="xl:col-span-2"
          rightAction={
            <div className="neon-chart-legend flex items-center gap-3.5 text-[11px]" style={{ color: t.textSecondary }}>
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-[2px]" style={{ backgroundColor: t.tokens.cacheRead }} />
                Cache Read
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-[2px]" style={{ backgroundColor: t.tokens.inputUncached }} />
                Uncached In
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-[2px]" style={{ backgroundColor: t.tokens.cacheWrite }} />
                Cache Write
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-[2px]" style={{ backgroundColor: t.tokens.outputVisible }} />
                Output
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-[2px]" style={{ backgroundColor: t.tokens.reasoning }} />
                Reasoning
              </span>
            </div>
          }
        >
          {chartData.some(day => [day.inputUncached, day.cacheRead, day.cacheWrite, day.outputVisible, day.reasoning].some(value => value !== null)) ? (
            <div style={{ height: d.chartHeightPrimary }} className="w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} debounce={50}>
                <AreaChart data={chartData} margin={{ top: 6, right: 8, left: 0, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={t.gridStroke} vertical={false} />
                  <XAxis minTickGap={18} tickMargin={7} dataKey="label" tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} dy={4} />
                  <YAxis tickFormatter={(v) => formatTokenNumber(Number(v))} tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
                  <Tooltip content={<ChartTooltip isDark={isDark} formatter={(v) => formatTokenNumber(Number(v))} />} />
                  <Area isAnimationActive={false} connectNulls={false} type="linear" dataKey="cacheRead" name="Cache Read" stackId="1" stroke={t.tokens.cacheRead} strokeWidth={1.5} fill={t.tokens.cacheRead} fillOpacity={0.34} />
                  <Area isAnimationActive={false} connectNulls={false} type="linear" dataKey="inputUncached" name="Uncached Input" stackId="1" stroke={t.tokens.inputUncached} strokeWidth={1.5} fill={t.tokens.inputUncached} fillOpacity={0.42} />
                  <Area isAnimationActive={false} connectNulls={false} type="linear" dataKey="cacheWrite" name="Cache Write" stackId="1" stroke={t.tokens.cacheWrite} strokeWidth={1.5} fill={t.tokens.cacheWrite} fillOpacity={0.42} />
                  <Area isAnimationActive={false} connectNulls={false} type="linear" dataKey="outputVisible" name="Visible Output" stackId="1" stroke={t.tokens.outputVisible} strokeWidth={1.5} fill={t.tokens.outputVisible} fillOpacity={0.5} />
                  <Area isAnimationActive={false} connectNulls={false} type="linear" dataKey="reasoning" name="Reasoning" stackId="1" stroke={t.tokens.reasoning} strokeWidth={1.5} fill={t.tokens.reasoning} fillOpacity={0.5} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          ) : <PresentationState isDark={isDark} title="No reported usage cohorts in this range" />}
        </Panel>

        <Panel
          title="Provider Distribution & Utilization"
          subtitle={`Alert threshold set to ${quotaAlertThreshold}%`}
          isDark={isDark}
          density={density}
          rightAction={
            <button
              type="button"
              onClick={() => onNavigate('providers')}
              style={{ color: t.accentText }}
              className="text-[11px] font-mono hover:underline"
            >
              Providers →
            </button>
          }
        >
          <div className={d.isAnalyst ? 'space-y-2' : 'space-y-2.5'}>
            {vm.providers.length === 0 ? (
              <div style={{ color: t.textMuted }} className="text-xs py-8 text-center">
                No provider-attributed local telemetry in selected window.
              </div>
            ) : (
              vm.providers.slice(0, 6).map((prov) => {
                const share = sharePresentation(prov.shareOfTokens);
                const provColor = getProviderColor(prov.key, t);
                return (
                  <div
                    key={prov.key}
                    style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                    className={`${d.isAnalyst ? 'p-2' : 'p-2.5'} rounded-[5px] border space-y-1.5`}
                  >
                    <div className="neon-provider-distribution-heading">
                      <ProviderBadge
                        providerKey={prov.key}
                        providerLabel={prov.label}
                        brandId={prov.brandId}
                        isDark={isDark}
                      />
                      <span style={{ color: t.textPrimary }} className="neon-provider-distribution-value font-mono text-[11px] font-semibold">
                        {compactCountField(prov.tokens.total).text}
                      </span>
                    </div>
                    <div style={{ backgroundColor: t.trackBg }} className="h-1.5 w-full rounded-[2px] overflow-hidden">
                      {share.widthPct === null ? null : <div className="h-full rounded-[2px]" style={{ width: `${share.widthPct}%`, backgroundColor: provColor }} />}
                    </div>
                    <div style={{ color: t.textMuted }} className="flex items-center justify-between text-[10px] font-mono">
                      <span>{prov.modelCount} {prov.modelCount === 1 ? 'model' : 'models'} · {share.label}</span>
                      <span>
                        {prov.apiEquivUsd !== null
                          ? money(`${prov.apiEquivPartial ? '~' : ''}${formatMoney(prov.apiEquivUsd, vm.currency, 2, vm.currencyProvenance)}`)
                          : 'Unpriced'}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </Panel>
      </div>,
  };

  return (
    <div className={`overview-workspace ${d.sectionGap} flex flex-col`}>
      {(rangeSummary || onLayout || layoutRecovered || showComparison) && <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs" style={{ color: t.textSecondary }}>
        {rangeSummary}
        {showComparison && <button type="button" className="hub-action px-2.5 py-1.5 border rounded-md" onClick={onCompare}>Compare preceding period</button>}
        {layoutRecovered && <span role="status">Default layout restored.</span>}
        {showComparison && comparisonStatus === 'loading' && <span role="status">Loading preceding period…</span>}
        {showComparison && comparisonStatus === 'unavailable' && <span role="status">Preceding period unavailable.</span>}
        {showComparison && comparison && <span title={comparison.reason}>Measured tokens: {comparison.currentTokens?.toLocaleString() ?? 'unavailable'} vs. {comparison.previousTokens?.toLocaleString() ?? 'unavailable'}. {comparison.tokenDeltaPct === null ? 'Change unavailable.' : `${comparison.tokenDeltaPct.toFixed(1)}% change.`}</span>}
        {onLayout && <DashboardLayoutControl layout={layout} onLayout={onLayout} isDark={isDark} />}
      </div>}
      {layout.order.filter((id) => !layout.hidden.includes(id)).map((id) => <Fragment key={id}>{widgets[id]}</Fragment>)}
      <div className={`grid grid-cols-1 xl:grid-cols-3 ${d.gridGap}`}>
        <Panel
          title="Coding Agent & Harness Split"
          subtitle="Preferred collector selection prevents double-counting overlapping agent logs"
          isDark={isDark}
          density={density}
          rightAction={
            <button
              type="button"
              onClick={() => onNavigate('projects')}
              style={{ color: t.accentText }}
              className="text-[11px] font-mono hover:underline"
            >
              Projects →
            </button>
          }
        >
          <div className={d.isAnalyst ? 'space-y-2.5' : 'space-y-3.5'}>
            {vm.agents.length === 0 ? (
              <div style={{ color: t.textMuted }} className="text-xs py-8 text-center">
                No agent observations recorded in selected range.
              </div>
            ) : (
              vm.agents.map((a) => {
                const knownTokens = a.tokens.total.state === 'known' ? a.tokens.total.value : null;
                const share = sharePresentation(a.shareOfTokens);
                const color = a.providers[0] ? getProviderColor(a.providers[0].toLowerCase(), t) : t.accent;
                return (
                  <div
                    key={a.agent}
                    onClick={() => onInspect({ type: 'agent', data: a })}
                    className="space-y-1.5 cursor-pointer"
                  >
                    <div className="flex items-center justify-between text-xs gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="w-2 h-2 rounded-[2px] shrink-0" style={{ backgroundColor: color }} />
                        <span style={{ color: t.textPrimary }} className="font-medium text-ellipsis-1">
                          {a.label}
                        </span>
                        <span style={{ color: t.textMuted }} className="text-[10px] font-mono text-ellipsis-1">
                          ({a.selectedSource})
                        </span>
                      </div>
                      <div className="flex items-center gap-3 font-mono tabular-nums text-[11px] shrink-0">
                        <span style={{ color: t.textMuted }}>{compactCountField(a.tokens.total).text}</span>
                        <span style={{ color: t.textPrimary }} className="font-semibold min-w-16 text-right">
                          {a.apiEquivUsd !== null
                            ? money(`${a.apiEquivPartial ? '~' : ''}${formatMoney(a.apiEquivUsd, vm.currency, 2, vm.currencyProvenance)}`)
                            : formatCredits(a.tokens.credits) ?? '—'}
                        </span>
                      </div>
                    </div>
                    <div style={{ backgroundColor: t.trackBg }} className="h-1.5 w-full rounded-[2px] overflow-hidden">
                      {share.widthPct === null ? null : <div className="h-full rounded-[2px]" style={{ width: `${share.widthPct}%`, backgroundColor: color }} />}
                    </div>
                    <div style={{ color: t.textMuted }} className="text-[10px] font-mono">{knownTokens === null ? 'Token total unknown' : share.label}</div>
                  </div>
                );
              })
            )}
          </div>
        </Panel>

        <Panel
          title="Recent Telemetry Sessions"
          subtitle="Click any session to inspect exact token buckets, duration & provenance"
          isDark={isDark}
          density={density}
          className="xl:col-span-2"
          noPad
        >
          <DataTable
            isDark={isDark}
            density={density}
            rows={vm.sessions.slice(0, 7)}
            rowKey={(r) => r.sessionKey}
            defaultSortKey="date"
            defaultSortDir="desc"
            onRowClick={(row) => onInspect({ type: 'session', data: row })}
            emptyTitle="No session-grain rows recorded in selected window"
            columns={[
              {
                key: 'date',
                label: 'Date',
                render: (r) => (
                  <span style={{ color: t.textMuted }} className="font-mono text-[11px]">
                    {r.date}
                  </span>
                ),
              },
              {
                key: 'agent',
                label: 'Agent / Project',
                render: (r) => (
                  <div className="max-w-[240px]">
                    <div className="font-medium text-ellipsis-1">
                      {r.agent} · <span style={{ color: t.textSecondary }}>{r.displaySessionId}</span>
                    </div>
                    <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono text-ellipsis-1">
                      {r.projectLabel}
                    </div>
                  </div>
                ),
              },
              {
                key: 'models',
                label: 'Model',
                sortValue: (r) => r.models[0] ?? '',
                render: (r) => (
                  <div className="flex items-center gap-2">
                    <ProviderBadge providerKey={r.providerKey} providerLabel={r.providerLabel} brandId={r.brandId} modelKey={r.models[0]} isDark={isDark} compact />
                    <span className="font-mono text-[11px] text-ellipsis-1 max-w-[160px]">{r.models[0] ?? 'Aggregate'}</span>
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
                key: 'total',
                label: 'Total Tokens',
                align: 'right',
                sortValue: (r) => (r.tokens.total.state === 'known' ? r.tokens.total.value : -1),
                render: (r) => <span className="font-semibold">{compactCountField(r.tokens.total).text}</span>,
              },
              {
                key: 'cost',
                label: 'Cost',
                align: 'right',
                sortValue: (r) =>
                  r.actualCostUsd.state === 'known'
                    ? r.actualCostUsd.value
                    : r.estimatedCostUsd.state === 'known'
                      ? r.estimatedCostUsd.value
                      : -1,
                render: (r) =>
                  r.actualCostUsd.state === 'known' ? (
                    <span style={{ color: t.positive }}>{formatMoney(r.actualCostUsd.value, vm.currency, 4, vm.currencyProvenance)}</span>
                  ) : r.estimatedCostUsd.state === 'known' ? (
                    <span>~{formatMoney(r.estimatedCostUsd.value, vm.currency, 4, vm.currencyProvenance)}</span>
                  ) : r.credits.state === 'known' ? (
                    <span>{formatCredits(r.credits)}</span>
                  ) : (
                    <ProvenanceBadge status="unknown" label="UNK" isDark={isDark} compact />
                  ),
              },
            ]}
          />
        </Panel>
      </div>
    </div>
  );
}
