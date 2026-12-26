import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { exactAmountText } from '../../shared/common.ts';
import type { NeonViewModel } from '../../shared/neon-adapter.ts';
import { formatIsoDay, formatMoney, formatSystemStamp } from '../../shared/neon-adapter.ts';
import type { DisplayDensity, ManualModelPriceOverride } from '../../shared/protocol.ts';
import type { InspectedItem } from '../neon/InspectorDrawer.tsx';
import { ChartTooltip, DataTable, KiroCreditEstimateValue, MetricRibbon, Panel, PresentationState, ProvenanceBadge, ProviderBadge } from '../neon/primitives.tsx';
import { getDensity, getTheme } from '../neon/theme.ts';

function exactScaled(numerator: string, scale: number): string {
  const value = BigInt(numerator);
  const den = 10n ** BigInt(scale);
  const whole = value / den;
  const frac = (value % den).toString().padStart(scale, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function CostWorkspace({
  vm,
  isDark,
  density,
  onInspect,
  onSaveManualModelPrice,
}: {
  readonly vm: NeonViewModel;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly onInspect: (item: InspectedItem) => void;
  readonly onSaveManualModelPrice?: (model: string, override: ManualModelPriceOverride | null) => Promise<void>;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  const [rateModel, setRateModel] = useState<string | null>(null);
  const [rateInput, setRateInput] = useState('');
  const [rateCacheRead, setRateCacheRead] = useState('');
  const [rateOutput, setRateOutput] = useState('');
  const [rateNote, setRateNote] = useState('');
  const [rateMessage, setRateMessage] = useState('');
  const [savingRate, setSavingRate] = useState(false);

  const dailySeries = vm.dailySeries.map((day) => ({
    label: day.shortDay,
    estimatedCostUsd: day.estimatedCostUsd,
    actualCostUsd: day.actualCostUsd,
  }));

  const fxBannerText =
    vm.currency === 'INR'
      ? vm.currencyProvenance.rate !== null
        ? `1 USD = ₹${vm.currencyProvenance.rate.toFixed(2)} · ${vm.currencyProvenance.status.toUpperCase()}${
            vm.currencyProvenance.ageDays !== null ? ` (${vm.currencyProvenance.ageDays}d old)` : ''
          } · ${vm.currencyProvenance.source}`
        : 'INR exchange rate unavailable — displaying USD until rate is fetched or manually configured in Settings'
      : null;

  const subSpendParts: string[] = [];
  if (vm.costBilling.subscriptionSpend.usdTotal !== null) {
    subSpendParts.push('USD '+vm.costBilling.subscriptionSpend.usdTotal.toFixed(2));
  }
  if (vm.costBilling.subscriptionSpend.inrTotal !== null) {
    subSpendParts.push(`₹${vm.costBilling.subscriptionSpend.inrTotal.toLocaleString('en-IN')}`);
  }

  const saveManualRate = async () => {
    if (!onSaveManualModelPrice || !rateModel || savingRate) return;
    const input = Number(rateInput);
    const cacheRead = Number(rateCacheRead);
    const output = Number(rateOutput);
    if (![input, cacheRead, output].every((value) => Number.isFinite(value) && value >= 0)) {
      setRateMessage('Enter non-negative USD rates per 1M tokens.');
      return;
    }
    setSavingRate(true);
    setRateMessage('');
    try {
      await onSaveManualModelPrice(rateModel, {
        inputUsdPer1M: input,
        cacheReadUsdPer1M: cacheRead,
        outputUsdPer1M: output,
        effectiveDate: new Date().toISOString().slice(0, 10),
        ...(rateNote.trim() ? { note: rateNote.trim() } : {}),
      });
      setRateModel(null);
      setRateInput('');
      setRateCacheRead('');
      setRateOutput('');
      setRateNote('');
      setRateMessage('Saved with Manual provenance.');
    } catch {
      setRateMessage('Could not save the manual rate.');
    } finally {
      setSavingRate(false);
    }
  };

  return (
    <div className={d.sectionGap}>
      <div
        style={{
          backgroundColor: t.accentSoft,
          borderColor: t.accentBorder,
          color: t.textPrimary,
        }}
        className={`${d.isAnalyst ? 'px-3.5 py-2' : 'px-4 py-2.5'} rounded-[6px] border flex flex-wrap items-center justify-between gap-2 text-xs`}
      >
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="w-4 h-4 shrink-0" style={{ color: t.accent }} />
          <span>
            <strong className="font-semibold">FinOps Lane Isolation:</strong> Actual provider cost reports, invoices, manual fee allocations (not verified payments), current-reference API-equivalent estimates, historical API-equivalent valuation, cache savings, and local electricity stay separated.
          </span>
        </div>
        {fxBannerText && (
          <span
            style={{ color: vm.currencyProvenance.isStale || vm.currencyProvenance.rate === null ? t.warning : t.accentText }}
            className="font-mono text-[11px]"
          >
            {fxBannerText}
          </span>
        )}
      </div>

      <MetricRibbon
        isDark={isDark}
        density={density}
        items={[
          {
            label: '1. Provider Cost Reports',
            value: vm.costBilling.costReports.scopeRestricted ? 'Not allocated to filters' : vm.costBilling.costReports.currencyTotals.length ? vm.costBilling.costReports.currencyTotals.map(c=>c.exactText+' '+c.currency).join(' + ') : 'Unavailable',
            subtext: vm.costBilling.costReports.containedCount+' wholly contained; '+vm.costBilling.costReports.partialPeriodCount+' partial, '+vm.costBilling.costReports.unknownPeriodCount+' unknown excluded; UTC period keys',
            provenance: !vm.costBilling.costReports.scopeRestricted && vm.costBilling.costReports.currencyTotals.length>0 ? 'verified' : 'unknown',
          },
          {
            label: '2. Provider Invoices',
            value: vm.costBilling.invoices.scopeRestricted ? 'Not allocated to filters' : vm.costBilling.invoices.currencyTotals.length ? vm.costBilling.invoices.currencyTotals.map(c=>c.exactText+' '+c.currency).join(' + ') : 'Unavailable',
            subtext: vm.costBilling.invoices.containedCount+' wholly contained; '+vm.costBilling.invoices.partialPeriodCount+' partial, '+vm.costBilling.invoices.unknownPeriodCount+' unknown excluded; UTC period keys',
            provenance: !vm.costBilling.invoices.scopeRestricted && vm.costBilling.invoices.currencyTotals.length>0 ? 'verified' : 'unknown',
          },
          {
            label: '3. Recorded Period Fees',
            value: subSpendParts.length > 0 ? subSpendParts.join(' · ') : 'Not Recorded',
            subtext: `${vm.costBilling.subscriptionSpend.readingCount} manual fee allocation(s); not cash spend`,
            provenance: vm.costBilling.subscriptionSpend.readingCount > 0 ? 'manual' : 'unknown',
          },
          {
            label: '4. API-Equivalent Value',
            value:
              vm.costBilling.apiEquivalent.estimateUsd !== null
                ? `${vm.costBilling.apiEquivalent.unpricedModels.length > 0 ? '~' : ''}${formatMoney(vm.costBilling.apiEquivalent.estimateUsd, vm.currency, 2, vm.currencyProvenance)}`
                : 'Pricing Unknown',
            subtext: vm.costBilling.apiEquivalent.coverageText,
            provenance: vm.costBilling.apiEquivalent.estimateUsd === null ? 'unknown' : 'estimated',
            accentColor: t.accentText,
          },
          ...(vm.costBilling.kiroCreditEstimate
            ? [{
                label: '4b. Kiro Credit Estimate',
                value: `~${formatMoney(vm.costBilling.kiroCreditEstimate.usd, vm.currency, 2, vm.currencyProvenance)}`,
                subtext: vm.costBilling.kiroCreditEstimate.note,
                detail: `~${formatMoney(vm.costBilling.kiroCreditEstimate.combinedApiEquivalentUsd, vm.currency, 2, vm.currencyProvenance)} combined with token-measured`,
                provenance: 'estimated' as const,
                provenanceLabel: vm.costBilling.kiroCreditEstimate.label,
                accentColor: t.accentText,
              }]
            : []),
          {
            label: '5. Est. Cache Savings',
            value:
              vm.costBilling.estimatedCacheSavings.usd !== null
                ? formatMoney(vm.costBilling.estimatedCacheSavings.usd, vm.currency, 2, vm.currencyProvenance)
                : 'Unavailable',
            subtext: vm.costBilling.estimatedCacheSavings.note,
            provenance: vm.costBilling.estimatedCacheSavings.usd !== null ? 'estimated' : 'unavailable',
            accentColor: vm.costBilling.estimatedCacheSavings.usd !== null ? t.positive : t.textSecondary,
          },
          {
            label: '6. Historical API-equivalent',
            value: vm.costBilling.historicalValuation.usdNumerator
              ? exactScaled(vm.costBilling.historicalValuation.usdNumerator, 12)+' USD'
              : 'Not priced',
            subtext: vm.costBilling.historicalValuation.text+(vm.costBilling.historicalValuation.inrNumerator ? '; pinned INR '+exactScaled(vm.costBilling.historicalValuation.inrNumerator, 18) : ''),
            provenance: vm.costBilling.historicalValuation.priced > 0 ? 'verified' : 'unknown',
          },
        ]}
      />

      <div
        style={{ backgroundColor: t.surface, borderColor: t.border }}
        className="border rounded-[6px] px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs"
      >
        <div className="flex items-center gap-2">
          <span className="font-semibold">7. Local Inference Electricity Estimate:</span>
          <span style={{ color: t.textSecondary }}>{vm.costBilling.localElectricity.note}</span>
        </div>
        <ProvenanceBadge status="unavailable" label="Unavailable" isDark={isDark} compact />
      </div>

      <Panel
        title="Daily Local Source Cost Observations"
        subtitle="Daily local agent actual vs source-estimated USD records (separate from org billing invoices)"
        isDark={isDark}
        density={density}
      >
        {dailySeries.some(day => day.estimatedCostUsd !== null || day.actualCostUsd !== null) ? <div style={{ height: d.chartHeightSecondary }} className="w-full">
          <ResponsiveContainer width="100%" height="100%" minWidth={0} debounce={50}>
            <AreaChart data={dailySeries} margin={{ top: 10, right: 12, left: 0, bottom: 4 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={t.gridStroke} vertical={false} />
              <XAxis minTickGap={18} tickMargin={7} dataKey="label" tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} dy={4} />
              <YAxis width={76} tickFormatter={(v) => formatMoney(Number(v), vm.currency, 0, vm.currencyProvenance)} tick={{ fontSize: 10, fill: t.axisTick }} tickLine={false} axisLine={false} />
              <Tooltip content={<ChartTooltip isDark={isDark} formatter={(v) => formatMoney(Number(v), vm.currency, 4, vm.currencyProvenance)} />} />
              <Area isAnimationActive={false} connectNulls={false} type="monotone" dataKey="estimatedCostUsd" name="Local Estimated" stroke={t.warning} fill={t.warning} fillOpacity={0.22} strokeWidth={1.8} />
              <Area isAnimationActive={false} connectNulls={false} type="monotone" dataKey="actualCostUsd" name="Local Actual" stroke={t.accent} fill={t.accent} fillOpacity={0.26} strokeWidth={1.8} />
            </AreaChart>
          </ResponsiveContainer>
        </div> : <PresentationState isDark={isDark} title="No local cost observations in this range" detail="Local cost records are separate from API-equivalent estimates and provider invoices." />}
      </Panel>

      <div className={`grid grid-cols-1 xl:grid-cols-2 ${d.gridGap}`}>
        <Panel
          title="Provider Cost Reports (Isolated Lane)"
          subtitle="Visible evidence includes partial and unknown periods; subtotal includes wholly contained records only."
          isDark={isDark}
          density={density}
          noPad
        >
          <DataTable
            isDark={isDark}
            density={density}
            rows={vm.costBilling.costReports.rows}
            rowKey={(r) => r.naturalKey}
            emptyTitle="No provider cost-report records collected"
            columns={[
              { key: 'provider', label: 'Provider', render: (r) => <span className="font-medium">{r.provider}</span> },
              {
                key: 'period',
                label: 'Period',
                render: (r) => (
                  <span className="font-mono text-[11px]">
                    {r.periodStart.state === 'known' ? formatIsoDay(r.periodStart.value) : '—'}
                  </span>
                ),
              },
              {
                key: 'amount',
                label: 'Exact Amount',
                align: 'right',
                render: (r) => (
                  <span className="font-mono font-semibold">
                    {exactAmountText(r.amount).text} {r.currency.state === 'known' ? r.currency.value : ''}
                  </span>
                ),
              },
              {
                key: 'observedAt',
                label: 'Observed',
                align: 'right',
                render: (r) => <span style={{ color: t.textMuted }} className="text-[11px] font-mono">{formatSystemStamp(r.observedAt)}</span>,
              },
            ]}
          />
        </Panel>

        <Panel
          title="Provider Invoices (Isolated Lane)"
          subtitle="Reported invoice amounts, not verified cash payments; partial and unknown periods excluded from subtotal."
          isDark={isDark}
          density={density}
          noPad
        >
          <DataTable
            isDark={isDark}
            density={density}
            rows={vm.costBilling.invoices.rows}
            rowKey={(r) => r.naturalKey}
            emptyTitle="No provider invoices collected"
            columns={[
              { key: 'provider', label: 'Provider', render: (r) => <span className="font-medium">{r.provider}</span> },
              {
                key: 'invoiceId',
                label: 'Invoice',
                render: (r) => (
                  <span className="font-mono text-[11px]">
                    {r.invoiceId.state === 'known' ? r.invoiceId.value : '—'}
                  </span>
                ),
              },
              {
                key: 'status',
                label: 'Status',
                render: (r) => (
                  <span className="font-mono text-[11px] uppercase">
                    {r.invoiceStatus.state === 'known' ? r.invoiceStatus.value : '—'}
                  </span>
                ),
              },
              {
                key: 'amount',
                label: 'Exact Amount',
                align: 'right',
                render: (r) => (
                  <span className="font-mono font-semibold">
                    {exactAmountText(r.amount).text} {r.currency.state === 'known' ? r.currency.value : ''}
                  </span>
                ),
              },
            ]}
          />
        </Panel>
      </div>

      <Panel
        title="Independent API-Equivalent Model Valuation Ledger"
        subtitle="Counterfactual valuation at pinned public list rates; unpriced models remain explicit"
        isDark={isDark}
        density={density}
        noPad
      >
        {rateModel && onSaveManualModelPrice && (
          <div className="px-4 py-3 border-b space-y-2 text-xs" style={{ borderColor: t.border }}>
            <div className="flex flex-wrap items-center gap-2">
              <ProvenanceBadge status="manual" label="Manual" isDark={isDark} compact />
              <span className="font-mono">{rateModel}</span>
              <span style={{ color: t.textMuted }}>USD per 1M tokens. Not a verified public price.</span>
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
              <input aria-label="Manual input rate" value={rateInput} onChange={(event) => setRateInput(event.target.value)} placeholder="Input" className="px-2 py-1 rounded border font-mono" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} />
              <input aria-label="Manual cache read rate" value={rateCacheRead} onChange={(event) => setRateCacheRead(event.target.value)} placeholder="Cache read" className="px-2 py-1 rounded border font-mono" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} />
              <input aria-label="Manual output rate" value={rateOutput} onChange={(event) => setRateOutput(event.target.value)} placeholder="Output" className="px-2 py-1 rounded border font-mono" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} />
              <input aria-label="Manual rate note" value={rateNote} onChange={(event) => setRateNote(event.target.value)} placeholder="Note (optional)" className="px-2 py-1 rounded border" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} />
              <button type="button" disabled={savingRate} onClick={() => void saveManualRate()} style={{ backgroundColor: t.accent, color: t.onAccent }} className="rounded px-2 py-1 disabled:opacity-50">Save manual rate</button>
            </div>
            {rateMessage && <div role="status">{rateMessage}</div>}
          </div>
        )}
        <DataTable
          isDark={isDark}
          density={density}
          rows={vm.costBilling.apiEquivalent.byModel}
          rowKey={(r) => r.model}
          defaultSortKey="apiEquivUsd"
          defaultSortDir="desc"
          onRowClick={(r) => onInspect({ type: 'model', data: r })}
          columns={[
            {
              key: 'model',
              label: 'Model',
              render: (r) => (
                <div className="flex items-center gap-2">
                  <ProviderBadge providerKey={r.providerKey} providerLabel={r.providerLabel} brandId={r.brandId} modelKey={r.model} isDark={isDark} compact />
                  <span className="font-mono text-[11.5px] font-medium">{r.displayLabel ?? r.model}</span>
                </div>
              ),
            },
            {
              key: 'pricingKnown',
              label: 'Pricing Basis',
              render: (r) =>
                r.pricingKnown ? (
                  <div className="flex items-center gap-1.5">
                    {r.registryKind === 'manual' && <ProvenanceBadge status="manual" label="Manual" isDark={isDark} compact />}
                    <span style={{ color: t.textSecondary }} className="text-[11px] font-mono">
                      {r.estimateBasis === 'midpoint_of_unresolved_tiers' ? 'Tier Midpoint' : 'Fixed Rates'}
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ProvenanceBadge status="unknown" label={r.unpricedReason === 'missing_cache_write_rate' ? 'No Cache-Write Rate' : 'Unpriced'} isDark={isDark} compact />
                    {onSaveManualModelPrice && !r.isAggregateRemainder && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          setRateModel(r.model);
                          setRateMessage('');
                        }}
                        style={{ borderColor: t.border, color: t.accentText }}
                        className="px-1.5 py-0.5 rounded-[3px] border font-mono text-[10.5px]"
                      >
                        Set manual rate
                      </button>
                    )}
                  </div>
                ),
            },
            {
              key: 'apiEquivUsd',
              label: 'API-Eq Estimate',
              align: 'right',
              sortValue: (r) => r.apiEquivUsd ?? r.kiroCreditEstimate?.usd ?? -1,
              render: (r) =>
                r.apiEquivUsd !== null ? (
                  <span className="font-semibold">{formatMoney(r.apiEquivUsd, vm.currency, 2, vm.currencyProvenance)}</span>
                ) : r.kiroCreditEstimate ? (
                  <KiroCreditEstimateValue valueText={formatMoney(r.kiroCreditEstimate.usd, vm.currency, 2, vm.currencyProvenance)} label={r.kiroCreditEstimate.label} isDark={isDark} />
                ) : (
                  <span style={{ color: t.warning }}>Unknown</span>
                ),
            },
            {
              key: 'estimatedCacheSavingsUsd',
              label: 'Est. Cache Savings',
              align: 'right',
              sortValue: (r) => r.estimatedCacheSavingsUsd ?? -1,
              render: (r) =>
                r.estimatedCacheSavingsUsd !== null ? (
                  <span style={{ color: t.positive }}>{formatMoney(r.estimatedCacheSavingsUsd, vm.currency, 2, vm.currencyProvenance)}</span>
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
