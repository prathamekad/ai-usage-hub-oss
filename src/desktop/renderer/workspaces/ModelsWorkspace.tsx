import { useMemo, useState } from 'react';
import { AlertTriangle, Check, RefreshCw } from 'lucide-react';
import { compactCountField } from '../../shared/common.ts';
import type { ModelAnalyticsItem, NeonViewModel } from '../../shared/neon-adapter.ts';
import { formatCredits, formatMoney, formatSystemStamp } from '../../shared/neon-adapter.ts';
import type { DisplayDensity, ManualModelPriceOverride, ModelPricingSnapshot } from '../../shared/protocol.ts';
import type { InspectedItem } from '../neon/InspectorDrawer.tsx';
import { DataTable, KiroCreditEstimateValue, Panel, ProvenanceBadge, ProviderBadge, TokenSplitBar } from '../neon/primitives.tsx';
import { getDensity, getTheme } from '../neon/theme.ts';
import { EffortMatrixView } from '../neon/CommandCenterPanels.tsx';

export function ModelsWorkspace({
  vm,
  reasoningConfig,
  modelPricing,
  manualPrices,
  offline,
  desktopCapabilitiesAvailable,
  pricingRefreshAvailable = desktopCapabilitiesAvailable,
  isDark,
  density,
  onInspect,
  onRefreshPricing,
  onSaveManualModelPrice,
}: {
  readonly vm: NeonViewModel;
  readonly reasoningConfig?: readonly {model:string;effort:string;sessions:number}[];
  readonly modelPricing: ModelPricingSnapshot | null;
  readonly manualPrices?: Readonly<Record<string, ManualModelPriceOverride>>;
  readonly offline: boolean;
  readonly desktopCapabilitiesAvailable: boolean;
  readonly pricingRefreshAvailable?: boolean;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly onInspect: (item: InspectedItem) => void;
  readonly onRefreshPricing?: () => Promise<void>;
  readonly onSaveManualModelPrice?: (model: string, override: ManualModelPriceOverride | null) => Promise<void>;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  const [selectedCompare, setSelectedCompare] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [pricingError, setPricingError] = useState<string|null>(null);
  const [showOverrideForm, setShowOverrideForm] = useState(false);
  const [overrideModel, setOverrideModel] = useState('');
  const [overrideInput, setOverrideInput] = useState('');
  const [overrideCacheRead, setOverrideCacheRead] = useState('');
  const [overrideCacheWrite, setOverrideCacheWrite] = useState('');
  const [overrideOutput, setOverrideOutput] = useState('');
  const [overrideReasoning, setOverrideReasoning] = useState('');
  const [overrideNote, setOverrideNote] = useState('');
  const [savingOverride, setSavingOverride] = useState(false);

  const visibleModels = useMemo(() => vm.models.filter((m) => !m.isAggregateRemainder), [vm.models]);

  const compareIds = useMemo(() => {
    if (selectedCompare.length > 0) {
      return selectedCompare.filter((id) => visibleModels.some((m) => m.model === id));
    }
    return visibleModels.slice(0, 3).map((m) => m.model);
  }, [selectedCompare, visibleModels]);

  const compareModels = visibleModels.filter((m) => compareIds.includes(m.model));
  const unpricedCount = visibleModels.filter((m) => !m.pricingKnown).length;
  const staleCount = visibleModels.filter((m) => m.pricingKnown && m.pricingIsStale).length;

  const saveOverride = async () => {
    if (!onSaveManualModelPrice || savingOverride) return;
    const m = overrideModel.trim();
    const inp = Number(overrideInput);
    const cr = Number(overrideCacheRead);
    const out = Number(overrideOutput);
    const cw = overrideCacheWrite.trim() !== '' ? Number(overrideCacheWrite) : undefined;
    const reas = overrideReasoning.trim() !== '' ? Number(overrideReasoning) : undefined;
    if (!m || !Number.isFinite(inp) || !Number.isFinite(cr) || !Number.isFinite(out)) return;
    setSavingOverride(true);
    try {
      await onSaveManualModelPrice(m, {
        inputUsdPer1M: inp,
        cacheReadUsdPer1M: cr,
        ...(cw !== undefined && Number.isFinite(cw) ? { cacheWriteUsdPer1M: cw } : {}),
        outputUsdPer1M: out,
        ...(reas !== undefined && Number.isFinite(reas) ? { reasoningUsdPer1M: reas } : {}),
        effectiveDate: new Date().toISOString().slice(0, 10),
        ...(overrideNote.trim() ? { note: overrideNote.trim() } : {}),
      });
      setShowOverrideForm(false);
      setOverrideModel('');
      setOverrideInput('');
      setOverrideCacheRead('');
      setOverrideCacheWrite('');
      setOverrideOutput('');
      setOverrideReasoning('');
      setOverrideNote('');
    } finally {
      setSavingOverride(false);
    }
  };

  const toggleCompare = (modelName: string) => {
    setSelectedCompare((prev) => {
      const base = prev.length > 0 ? prev : vm.models.slice(0, 3).map((m) => m.model);
      if (base.includes(modelName)) return base.filter((x) => x !== modelName);
      if (base.length >= 3) return [...base.slice(1), modelName];
      return [...base, modelName];
    });
  };

  const handleRefresh = async () => {
    if (!onRefreshPricing || refreshing || offline) return;
    setRefreshing(true);
    setPricingError(null);
    try {
      await onRefreshPricing();
    } catch { setPricingError('Catalog update failed; existing prices retained.'); } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className={d.sectionGap}>
      <Panel title="Model intelligence" subtitle="Selected measured token totals by reported provider and model identity" isDark={isDark} density={density}>
        <p className="text-xs mb-3" style={{color:t.textSecondary}}>{vm.modelIntelligence.coverageNote} {vm.modelIntelligence.unknownTotalRows} rows with unknown totals.</p>
        <div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr style={{color:t.textMuted}}><th scope="col" className="p-2 text-left">Provider</th><th scope="col" className="p-2 text-left">Model</th><th scope="col" className="p-2 text-right">Measured tokens</th><th scope="col" className="p-2 text-right">Measured share</th><th scope="col" className="p-2 text-right">Unknown totals</th></tr></thead><tbody>
          {vm.modelIntelligence.models.length===0?<tr><td colSpan={5} className="p-2">No selected observation evidence</td></tr>:vm.modelIntelligence.models.map(r=><tr key={JSON.stringify([r.provider,r.model])} style={{borderTop:'1px solid '+t.border}}><td className="p-2">{r.provider??'Unknown'}</td><td className="p-2">{r.model}</td><td className="p-2 text-right font-mono">{r.tokens.toLocaleString()}</td><td className="p-2 text-right">{r.shareOfMeasured===null?'Unavailable':(r.shareOfMeasured*100).toFixed(1)+'%'}</td><td className="p-2 text-right">{r.unknownTotalRows}</td></tr>)}
          {vm.modelIntelligence.unattributedTokens!==null&&<tr><td colSpan={2} className="p-2">Unattributed model</td><td className="p-2 text-right">{vm.modelIntelligence.unattributedTokens.toLocaleString()}</td><td colSpan={2}/></tr>}
        </tbody></table></div>
      </Panel>
      {!vm.hermesSessionEffort && <p className="text-xs" style={{color:t.textSecondary}}>No Hermes session settings in this scope. Reasoning-token counts and turn timings do not identify a setting.</p>}
      {[...(vm.hermesSessionEffort?[vm.hermesSessionEffort]:[]),...vm.performance.effortLanes].map(lane=><Panel key={lane.source} title={lane.source+' - recorded effort'} subtitle={lane.basis==='eligible_hermes_session_settings'?'Eligible single-model Hermes sessions started in range; not all sessions or requests.':'Effort labels on distinct performance events, including labels from model variants. Not API call counts or effective effort.'} isDark={isDark} density={density}>
        <p className="text-xs mb-2" style={{color:t.textSecondary}}>{lane.known} / {lane.total} attributed ({lane.coverage===null?'Unavailable':(lane.coverage*100).toFixed(1)+'%'}); {lane.unknown} unknown. {lane.conflicts} conflicting event identities. Separate population; do not add to other lanes. Leading recorded setting among known: {lane.leaders.length===1?lane.leaders[0]?.effort:lane.leaders.length>1?'Tie':'Unavailable'}.</p>
        <div className="text-xs flex flex-wrap gap-3 mb-3">{lane.efforts.map(r=><span className="neon-effort-chip" key={r.effort??'unknown'}>{r.effort??'Unknown'}: <strong>{r.count.toLocaleString()}</strong></span>)}</div>
        <div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr style={{color:t.textMuted}}><th scope="col" className="p-2 text-left">Provider</th><th scope="col" className="p-2 text-left">Model</th><th scope="col" className="p-2 text-left">Recorded setting</th><th scope="col" className="p-2 text-right">Count</th></tr></thead><tbody>{lane.combinations.map(r=><tr key={JSON.stringify([r.provider,r.model,r.effort])} style={{borderTop:'1px solid '+t.border}}><td className="p-2">{r.provider??'Unknown'}</td><td className="p-2">{r.model??'Unknown'}</td><td className="p-2"><span className="neon-effort-chip">{r.effort??'Unknown'}</span></td><td className="p-2 text-right font-mono">{r.count.toLocaleString()}</td></tr>)}</tbody></table></div>
        <EffortMatrixView evidenceClass={lane.basis} rows={lane.combinations.map((row) => ({ provider: row.provider, model: row.model, effort: row.effort, count: row.count }))} populationEfforts={lane.efforts.flatMap((row) => row.effort ? [row.effort] : [])} border={t.border} />
      </Panel>)}
      <Panel title="Attribution provenance" subtitle="Versioned observations only. Session settings, segment settings and effective request evidence are separate populations." isDark={isDark} density={density}>
        <p className="text-xs mb-2" style={{color:t.textSecondary}}>Contract {vm.provenance.contract}. Current rows {vm.provenance.current.rows}; legacy isolated {vm.provenance.legacyIsolated.rows}; ahead of pin {vm.provenance.aheadOfPin.rows}; unrecognized parser {vm.provenance.unrecognized.rows}; rejected {vm.provenance.rejected.length}. Reasoning-token counts are not used to assign effort.</p>
        <div className="text-xs flex flex-wrap gap-3 mb-2">
          <span>Session settings: {vm.provenance.evidenceClasses.session_setting.rows}</span>
          <span>Segment settings: {vm.provenance.evidenceClasses.segment_setting.rows}</span>
          <span>Effective request: {vm.provenance.evidenceClasses.effective_request.rows}</span>
          <span>Main: {vm.provenance.roles.main.rows}</span>
          <span>Delegated: {vm.provenance.roles.delegated.rows}</span>
          <span>Auxiliary: {vm.provenance.roles.auxiliary.rows}</span>
          <span>Unlabeled: {vm.provenance.roles.unlabeled.rows}</span>
        </div>
        <p className="text-xs" style={{color:t.textMuted}}>{vm.provenance.current.rows===0?'No versioned observations admitted. Existing recorded-setting lanes above are not promoted to effective request evidence or effort-specific cost.':`Effort-specific API-equivalent estimates: ${vm.provenance.effortSpecificEstimates.length}. Actual expenditure lines: ${vm.provenance.actualExpenditure.length}. Withheld: ${vm.provenance.withheld.length}. Actual spend is not added to estimates.`}</p>
      </Panel>
      {pricingError && <div role="alert" className="text-xs" style={{color:t.textPrimary}}>{pricingError}</div>}
      {unpricedCount > 0 && (
        <div
          style={{
            backgroundColor: t.warningSoft,
            borderColor: `${t.warning}45`,
            color: t.textPrimary,
          }}
          className={`${d.isAnalyst ? 'px-3.5 py-2' : 'px-4 py-2.5'} rounded-[6px] border flex items-center justify-between gap-3 text-xs`}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: t.warning }} />
            <span>
              <strong className="font-semibold">{unpricedCount} observed model(s) lack registry pricing</strong> — kept explicitly unpriced instead of silently showing $0.00.
            </span>
          </div>
          <span className="font-mono text-[11px]" style={{ color: t.textSecondary }}>
            {vm.costBilling.apiEquivalent.unpricedModels.join(', ')}
          </span>
        </div>
      )}

      <Panel
        title="Side-by-Side Model Comparison Workbench"
        subtitle="Select up to 3 models below to compare token economics, cache hit rates & API-equivalent value"
        isDark={isDark}
        density={density}
        rightAction={
          <div className="flex items-center gap-2">
            <span style={{ color: t.textMuted }} className="text-[10.5px] font-mono hidden md:inline">
              Registry: {modelPricing?.state ?? 'builtin'}
              {modelPricing?.checkedAt ? ` (${formatSystemStamp(modelPricing.checkedAt)})` : ''}
            </span>
            {desktopCapabilitiesAvailable && onSaveManualModelPrice && (
              <button
                type="button"
                onClick={() => setShowOverrideForm((v) => !v)}
                style={{ borderColor: t.border, backgroundColor: t.input, color: t.accentText }}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-mono rounded-[4px] border surface-interactive"
              >
                {showOverrideForm ? 'Close Override' : '+ Manual Price'}
              </button>
            )}
            {pricingRefreshAvailable && onRefreshPricing && (
              <button
                type="button"
                disabled={refreshing || offline}
                onClick={handleRefresh}
                style={{ borderColor: t.border, backgroundColor: t.input, color: t.textPrimary }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono rounded-[4px] border surface-interactive disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} />
                {refreshing ? 'Updating…' : 'Update public catalog'}
              </button>
            )}
          </div>
        }
      >
        {showOverrideForm && desktopCapabilitiesAvailable && onSaveManualModelPrice && (
          <div style={{ backgroundColor: t.surfaceSubtle, borderColor: t.border }} className="p-3.5 rounded-[5px] border mb-4 space-y-2.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold">Manual Model Pricing Override (USD / 1M tokens)</span>
              <span style={{ color: t.textMuted }} className="font-mono text-[10.5px]">Stored with explicit manual provenance</span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2">
              <input value={overrideModel} onChange={(e) => setOverrideModel(e.target.value)} placeholder="Model ID" list="unpriced-models-list" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} className="px-2 py-1 rounded-[4px] border font-mono text-[11px]" />
              <datalist id="unpriced-models-list">
                {visibleModels.map((m) => <option key={m.model} value={m.model} />)}
              </datalist>
              <input value={overrideInput} onChange={(e) => setOverrideInput(e.target.value)} placeholder="Input $" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} className="px-2 py-1 rounded-[4px] border font-mono text-[11px]" />
              <input value={overrideCacheRead} onChange={(e) => setOverrideCacheRead(e.target.value)} placeholder="Cache Read $" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} className="px-2 py-1 rounded-[4px] border font-mono text-[11px]" />
              <input value={overrideCacheWrite} onChange={(e) => setOverrideCacheWrite(e.target.value)} placeholder="Cache Write $" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} className="px-2 py-1 rounded-[4px] border font-mono text-[11px]" />
              <input value={overrideOutput} onChange={(e) => setOverrideOutput(e.target.value)} placeholder="Output $" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} className="px-2 py-1 rounded-[4px] border font-mono text-[11px]" />
              <input value={overrideReasoning} onChange={(e) => setOverrideReasoning(e.target.value)} placeholder="Reasoning $" style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }} className="px-2 py-1 rounded-[4px] border font-mono text-[11px]" />
              <button type="button" disabled={savingOverride || !overrideModel.trim()} onClick={() => void saveOverride()} style={{ backgroundColor: t.accent, color: t.onAccent }} className="px-2.5 py-1 rounded-[4px] font-medium disabled:opacity-50">
                Save Rate
              </button>
            </div>
            {manualPrices && Object.keys(manualPrices).length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {Object.entries(manualPrices).map(([mKey, ov]) => (
                  <span key={mKey} style={{ backgroundColor: t.surface, borderColor: t.border }} className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[3px] border font-mono text-[10.5px]">
                    {mKey} (${ov.inputUsdPer1M}/${ov.outputUsdPer1M})
                    <button type="button" onClick={() => void onSaveManualModelPrice(mKey, null)} style={{ color: t.danger }} className="hover:underline">×</button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
        {staleCount > 0 && (
          <div style={{ color: t.warning }} className="text-[11px] font-mono mb-2">
            {staleCount} active model rate(s) are older than 90 days (marked STALE below).
          </div>
        )}
        {compareModels.length === 0 ? (
          <div style={{ color: t.textMuted }} className="py-8 text-center text-xs">
            No model telemetry in selected filter window.
          </div>
        ) : (
          <div className={`grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 ${d.gridGap}`}>
            {compareModels.map((m) => (
              <div
                key={m.model}
                onClick={() => onInspect({ type: 'model', data: m })}
                style={{ backgroundColor: t.surfaceSubtle, borderColor: t.border }}
                className={`${d.cardInsetPad} rounded-[5px] border space-y-2.5 cursor-pointer surface-interactive`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <ProviderBadge providerKey={m.providerKey} providerLabel={m.providerLabel} brandId={m.brandId} modelKey={m.model} isDark={isDark} />
                    <div style={{ color: t.textPrimary }} className="text-xs font-semibold text-ellipsis-1 mt-1 font-mono">
                      {m.model}
                    </div>
                  </div>
                  <ProvenanceBadge
                    status={m.pricingKnown ? 'estimated' : 'unknown'}
                    label={m.pricingKnown ? 'Priced' : 'Unpriced'}
                    isDark={isDark}
                    compact
                  />
                </div>

                <div className="grid grid-cols-3 gap-2 pt-1 font-mono text-[11px]">
                  <div>
                    <div style={{ color: t.textMuted }}>Tokens</div>
                    <div style={{ color: t.textPrimary }} className="font-semibold mt-0.5">
                      {compactCountField(m.tokens.total).text}
                    </div>
                  </div>
                  <div>
                    <div style={{ color: t.textMuted }}>Cache Hit</div>
                    <div style={{ color: t.positive }} className="font-semibold mt-0.5">
                      {m.tokens.cacheHitRatio.state === 'known' ? `${(m.tokens.cacheHitRatio.value * 100).toFixed(1)}%` : '—'}
                    </div>
                  </div>
                  <div>
                    <div style={{ color: t.textMuted }}>API-Eq</div>
                    <div style={{ color: m.apiEquivUsd !== null || m.kiroCreditEstimate ? t.accentText : t.warning }} className="font-semibold mt-0.5">
                      {m.apiEquivUsd !== null
                        ? formatMoney(m.apiEquivUsd, vm.currency, 2, vm.currencyProvenance)
                        : m.kiroCreditEstimate
                          ? <KiroCreditEstimateValue valueText={formatMoney(m.kiroCreditEstimate.usd, vm.currency, 2, vm.currencyProvenance)} label={m.kiroCreditEstimate.label} isDark={isDark} />
                          : 'Unknown'}
                    </div>
                  </div>
                </div>

                <TokenSplitBar metrics={m.tokens} isDark={isDark} density={density} showLegend={false} />
              </div>
            ))}
          </div>
        )}
      </Panel>

      <Panel
        title="Model Economics & Pricing Provenance Matrix"
        subtitle="Click any model to open pricing rates, cache savings, and token split inspector"
        isDark={isDark}
        density={density}
        noPad
      >
        <DataTable
          isDark={isDark}
          density={density}
          rows={vm.models}
          rowKey={(r) => r.model}
          defaultSortKey="total"
          defaultSortDir="desc"
          onRowClick={(r) => onInspect({ type: 'model', data: r })}
          columns={[
            {
              key: 'compare',
              label: 'Cmp',
              sortable: false,
              render: (r) => {
                const checked = compareIds.includes(r.model);
                return (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleCompare(r.model);
                    }}
                    style={{
                      backgroundColor: checked ? t.accent : t.input,
                      borderColor: checked ? t.accent : t.borderStrong,
                      color: '#FAF9F5',
                    }}
                    className="w-4 h-4 rounded-[3px] border flex items-center justify-center transition-colors"
                  >
                    {checked && <Check className="w-3 h-3" />}
                  </button>
                );
              },
            },
            {
              key: 'model',
              label: 'Model Identity',
              render: (r) => (
                <div className="flex items-center gap-2.5">
                  <ProviderBadge providerKey={r.providerKey} providerLabel={r.providerLabel} brandId={r.brandId} modelKey={r.model} isDark={isDark} compact />
                  <div>
                    <div className="font-medium font-mono text-[12px]">{r.displayLabel ?? r.model}</div>
                    <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono">
                      {r.agents.join(', ')}
                    </div>
                  </div>
                </div>
              ),
            },
            {
              key: 'total',
              label: 'Total Tokens',
              align: 'right',
              sortValue: (r) => (r.tokens.total.state === 'known' ? r.tokens.total.value : -1),
              render: (r) => compactCountField(r.tokens.total).text,
            },
            {
              key: 'reasoning',
              label: 'Reasoning Tokens',
              align: 'right',
              sortValue: (r) => r.tokens.reasoning.state === 'known' ? r.tokens.reasoning.value : -1,
              render: (r) => compactCountField(r.tokens.reasoning).text,
            },
            ...(vm.models.some((m) => m.tokens.credits.state === 'known')
              ? [{
                  key: 'credits',
                  label: 'Credits',
                  align: 'right' as const,
                  sortValue: (r: ModelAnalyticsItem) => (r.tokens.credits.state === 'known' ? r.tokens.credits.value : -1),
                  render: (r: ModelAnalyticsItem) => formatCredits(r.tokens.credits) ?? '—',
                }]
              : []),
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
              key: 'pricingKnown',
              label: 'Pricing Provenance',
              sortValue: (r) => r.pricingSource ?? 'zzz',
              render: (r) =>
                r.pricingKnown ? (
                  <div className="flex items-center gap-1.5 font-mono text-[11px]">
                    <ProvenanceBadge
                      status={r.pricingIsStale ? 'stale' : r.registryKind === 'manual' ? 'manual' : 'verified'}
                      label={r.registryKind === 'manual' ? 'Manual' : r.pricingIsStale ? 'Stale' : r.registryKind === 'external' ? 'LiteLLM' : 'Catalog'}
                      isDark={isDark}
                      compact
                    />
                    <span style={{ color: t.textSecondary }}>
                      {r.pricingDate ?? 'pinned'}
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ProvenanceBadge
                      status="unknown"
                      label={
                        r.unpricedReason === 'missing_cache_write_rate'
                          ? 'No Cache-Write Rate'
                          : r.unpricedReason === 'missing_tokens'
                            ? 'Incomplete Tokens'
                            : 'Pricing Unknown'
                      }
                      isDark={isDark}
                      compact
                    />
                    {onSaveManualModelPrice && !r.isAggregateRemainder && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          setOverrideModel(r.model);
                          setShowOverrideForm(true);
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
              label: 'API-Eq Val',
              align: 'right',
              sortValue: (r) => r.apiEquivUsd ?? r.kiroCreditEstimate?.usd ?? -1,
              render: (r) =>
                r.apiEquivUsd !== null ? (
                  <span className="font-semibold">{formatMoney(r.apiEquivUsd, vm.currency, 2, vm.currencyProvenance)}</span>
                ) : r.kiroCreditEstimate ? (
                  <KiroCreditEstimateValue valueText={formatMoney(r.kiroCreditEstimate.usd, vm.currency, 2, vm.currencyProvenance)} label={r.kiroCreditEstimate.label} isDark={isDark} />
                ) : (
                  <span style={{ color: t.warning }} className="text-[11px] font-mono">
                    Unknown
                  </span>
                ),
            },
            {
              key: 'estimatedCacheSavingsUsd',
              label: 'Cache Saved',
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
