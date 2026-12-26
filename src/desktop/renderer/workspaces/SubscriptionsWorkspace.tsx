import { useEffect, useState } from 'react';
import {
  computeQuotaForecast,
  formatCooldownDuration,
  latestQuotaReadings,
  quotaResetLabel,
} from '../../shared/quota-display.ts';
import { Plus } from 'lucide-react';
import { ROI_FEE, ROI_VALUE, roiPeriodLabel, subscriptionRoi, latestRoiReading } from '../../shared/overview-subscription-kpis.ts';
import { quickPlanProfile, quickPlanReadings, QUICK_PLANS } from '../../shared/subscription-quick-setup.ts';
import { compactCountField } from '../../shared/common.ts';
import type { NeonViewModel } from '../../shared/neon-adapter.ts';
import { SUBSCRIPTION_WINDOW_LABELS, formatMoney, formatSystemStamp } from '../../shared/neon-adapter.ts';
import type { DisplayDensity, SubscriptionProfileInput, SubscriptionReadingInput } from '../../shared/protocol.ts';
import { SUBSCRIPTION_UNITS } from '../../shared/subscription-ledger-types.ts';
import type { SubscriptionMeasure, SubscriptionProfile, SubscriptionUnit } from '../../shared/subscription-ledger-types.ts';
import { MetricRibbon, Panel, ProvenanceBadge } from '../neon/primitives.tsx';
import { getDensity, getTheme } from '../neon/theme.ts';
import { QuotaTimelineView } from '../neon/CommandCenterPanels.tsx';
import { SubscriptionLedgerControls } from './SubscriptionLedgerControls.tsx';
import type { SubscriptionLedgerActions } from './SubscriptionLedgerControls.tsx';

export function SubscriptionsWorkspace({
  vm,
  desktopCapabilitiesAvailable,
  isDark,
  density,
  onCreateProfile,
  onAddReading,
  onUpdateProfile,
  onDeleteProfile,
  onUpdateReading,
  onDeleteReading,
}: SubscriptionLedgerActions & {
  readonly vm: NeonViewModel;
  readonly desktopCapabilitiesAvailable: boolean;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly onCreateProfile?: (input: SubscriptionProfileInput) => Promise<SubscriptionProfile | void>;
  readonly onAddReading?: (input: SubscriptionReadingInput) => Promise<void>;
}) {
  const t = getTheme(isDark);
  const d = getDensity(density);
  const [showNewProfile, setShowNewProfile] = useState(false);
  const [provider, setProvider] = useState('Claude Subscription');
  const [plan, setPlan] = useState('Pro');
  const [accountLabel, setAccountLabel] = useState('');
  const [busy, setBusy] = useState(false);

  const [readingSubId, setReadingSubId] = useState('');
  const [metricLabel, setMetricLabel] = useState('5-hour allowance');
  const [windowLabel, setWindowLabel] = useState('Rolling 5h');
  const [measure, setMeasure] = useState<SubscriptionMeasure>('used');
  const [unit, setUnit] = useState<SubscriptionUnit>('percent');
  const [valueText, setValueText] = useState('');
  const [limitText, setLimitText] = useState('');
  const [resetAt, setResetAt] = useState('');
  const [readingError, setReadingError] = useState('');
  const [roiProfile,setRoiProfile]=useState('');
  const [roiKind,setRoiKind]=useState<'fee'|'value'>('fee');
  const [roiCurrency,setRoiCurrency]=useState<'USD'|'INR'>('USD');
  const [roiAmount,setRoiAmount]=useState('');
  const [roiMessage,setRoiMessage]=useState('');
  const [quickKey, setQuickKey] = useState<(typeof QUICK_PLANS)[number]['key']>('claude');
  const [quickCurrency, setQuickCurrency] = useState<'USD' | 'INR'>(vm.currency === 'INR' ? 'INR' : 'USD');
  const [quickFee, setQuickFee] = useState('');
  const [quickValue, setQuickValue] = useState('');
  const [quickQuota, setQuickQuota] = useState('');
  const [quickMessage, setQuickMessage] = useState('');
  const canManageLedger = desktopCapabilitiesAvailable && (onUpdateProfile || onDeleteProfile || onUpdateReading || onDeleteReading);
  const roi=subscriptionRoi(vm.subscriptions.profiles.map(p=>p.profile),vm.subscriptions.profiles.flatMap(p=>p.allReadings),vm.range,vm.currencyProvenance,vm.activeFilterCount>0);
  const recordRoi=async()=>{
    if(!onAddReading || busy || !roiProfile || !roiAmount.trim() || vm.activeFilterCount>0) return;
    const value=Number(roiAmount);
    if(!Number.isFinite(value)||value<0){setRoiMessage('Enter a non-negative amount.');return;}
    setBusy(true);setRoiMessage('');
    try {
      await onAddReading({subscriptionId:roiProfile,metricLabel:roiKind==='fee'?ROI_FEE:ROI_VALUE,windowLabel:roiPeriodLabel(vm.range),measure:'used',unit:roiCurrency,value});
      setRoiAmount('');setRoiMessage('Saved. Record both amounts for the same account and period.');
    } catch {setRoiMessage('Unable to save the ROI reading.');} finally {setBusy(false);}
  };
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30000); return () => window.clearInterval(timer); }, []);
  const agyQuotas = vm.subscriptions.providerQuotas.filter(q => q.sourceId === 'antigravity-quota-statusline');

  const thresholdTriggeredCount = vm.subscriptions.profiles.filter(p => latestQuotaReadings(p.allReadings).some(r => {
    if (r.resetAt && Date.parse(r.resetAt) <= now) return false;
    const used = r.unit === 'percent' ? (r.measure === 'used' ? r.value : 100-r.value) : r.limit ? (r.measure === 'used' ? r.value : r.limit-r.value)/r.limit*100 : null;
    return used !== null && used >= vm.subscriptions.alertThresholdPct;
  })).length;

  const saveQuickPlan = async () => {
    if (!onCreateProfile || !onAddReading || busy || vm.activeFilterCount > 0) return;
    const plan = QUICK_PLANS.find((item) => item.key === quickKey);
    const fee = Number(quickFee);
    const apiValue = quickValue.trim() === '' ? undefined : Number(quickValue);
    const quotaUsedPercent = quickQuota.trim() === '' ? undefined : Number(quickQuota);
    if (!plan) return;
    setBusy(true);
    setQuickMessage('');
    try {
      const existing = vm.subscriptions.profiles.find((item) => item.profile.provider === plan.provider && item.profile.plan === plan.plan)?.profile;
      const created = existing ?? await onCreateProfile(quickPlanProfile(plan));
      const subscriptionId = created?.id;
      if (!subscriptionId) throw new Error('missing profile');
      for (const reading of quickPlanReadings({
        subscriptionId,
        currency: quickCurrency,
        fee,
        periodLabel: roiPeriodLabel(vm.range),
        ...(apiValue === undefined ? {} : { apiValue }),
        ...(quotaUsedPercent === undefined ? {} : { quotaUsedPercent }),
      })) {
        await onAddReading(reading);
      }
      setQuickFee('');
      setQuickValue('');
      setQuickQuota('');
      setQuickMessage('Saved as manual entries for this period.');
    } catch {
      setQuickMessage('Could not save the plan. Check the amounts and try again.');
    } finally {
      setBusy(false);
    }
  };

  const submitProfile = async () => {
    if (!onCreateProfile || !provider.trim() || !plan.trim() || !accountLabel.trim() || busy) return;
    setBusy(true);
    try {
      await onCreateProfile({
        provider: provider.trim(),
        plan: plan.trim(),
        accountLabel: accountLabel.trim(),
      });
      setAccountLabel('');
      setShowNewProfile(false);
    } finally {
      setBusy(false);
    }
  };

  const submitReading = async (targetSubId: string) => {
    setReadingError('');
    if (!valueText.trim()) return;
    const val = Number(valueText);
    const resetMs = resetAt.trim() ? Date.parse(resetAt) : undefined;
    if (resetMs !== undefined && !Number.isFinite(resetMs)) { setReadingError('Enter a valid local reset date and time.'); return; }
    if (val < 0 || (unit === 'percent' && val > 100)) { setReadingError('Enter a valid non-negative quota (0 to 100 for percent).'); return; }
    const lim = unit !== 'percent' && limitText.trim() !== '' ? Number(limitText) : undefined;
    if (!onAddReading || !Number.isFinite(val) || !metricLabel.trim() || !windowLabel.trim() || busy) return;
    setBusy(true);
    try {
      await onAddReading({
        subscriptionId: targetSubId,
        metricLabel: metricLabel.trim(),
        windowLabel: windowLabel.trim(),
        measure,
        unit,
        value: val,
        ...(lim !== undefined && Number.isFinite(lim) ? { limit: lim } : {}),
        ...(resetMs !== undefined ? { resetAt: new Date(resetMs).toISOString() } : {}),
      });
      setReadingSubId('');
      setValueText('');
      setLimitText('');
      setResetAt('');
    } catch { setReadingError('Could not save the reading. Check the values and try again.'); } finally {
      setBusy(false);
    }
  };

  return (
    <div className={d.sectionGap}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 style={{ color: t.textPrimary }} className="text-sm font-semibold">
            Subscriptions, Rolling Quotas & Manual Readings
          </h2>
          <p style={{ color: t.textMuted }} className="text-xs mt-0.5">
            Official provider quotas stay separated from manually recorded consumer plan readings. Unavailable limits are never fabricated.
          </p>
        </div>
        {desktopCapabilitiesAvailable && onCreateProfile && (
          <button
            type="button"
            onClick={() => setShowNewProfile((v) => !v)}
            style={{ backgroundColor: t.accent, color: t.onAccent }}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-[5px] hover:opacity-90"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Subscription Profile
          </button>
        )}
      </div>
      {desktopCapabilitiesAvailable && onCreateProfile && onAddReading && (
        <Panel title="Quick plan setup" subtitle="Manual monthly fee and optional quota check for the selected period. Nothing is estimated for you." isDark={isDark} density={density}>
          <div className="space-y-2 text-xs">
            <div className="flex flex-wrap gap-2">
              {QUICK_PLANS.map((plan) => (
                <button key={plan.key} type="button" onClick={() => setQuickKey(plan.key)} style={{ borderColor: quickKey === plan.key ? t.accent : t.border, color: quickKey === plan.key ? t.accentText : t.textPrimary, backgroundColor: t.input }} className="px-2.5 py-1 rounded-[4px] border">{plan.provider}</button>
              ))}
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
              <select aria-label="Plan currency" value={quickCurrency} onChange={(event) => setQuickCurrency(event.target.value === 'INR' ? 'INR' : 'USD')} className="hub-select border rounded px-2 py-1"><option>USD</option><option>INR</option></select>
              <input aria-label="Monthly fee" type="number" min="0" step="0.01" value={quickFee} onChange={(event) => setQuickFee(event.target.value)} placeholder="Monthly fee" className="hub-select border rounded px-2 py-1" />
              <input aria-label="Manual API value" type="number" min="0" step="0.01" value={quickValue} onChange={(event) => setQuickValue(event.target.value)} placeholder="API value (optional)" className="hub-select border rounded px-2 py-1" />
              <input aria-label="Quota used percent" type="number" min="0" max="100" step="1" value={quickQuota} onChange={(event) => setQuickQuota(event.target.value)} placeholder="Quota used % (optional)" className="hub-select border rounded px-2 py-1" />
              <button type="button" disabled={busy || !quickFee.trim() || vm.activeFilterCount > 0} onClick={() => void saveQuickPlan()} style={{ backgroundColor: t.accent, color: t.onAccent }} className="rounded px-2 py-1 disabled:opacity-50">Save monthly plan</button>
            </div>
            <div style={{ color: t.textMuted }}>Fee and API value are manual. Leave API value blank if you have not verified it. A quota percent is a manual check, not provider capacity.</div>
            {vm.activeFilterCount > 0 && <div>Clear usage filters before recording a period plan.</div>}
            {quickMessage && <div role="status">{quickMessage}</div>}
          </div>
        </Panel>
      )}
      <Panel title="Quota reset timeline" subtitle="Only reported reset timestamps. Countdown uses the comparison clock; missing timestamps are omitted." isDark={isDark} density={density}>
        <QuotaTimelineView
          now={now}
          border={t.border}
          entries={vm.subscriptions.profiles.flatMap((item) => item.allReadings.flatMap((reading) => reading.resetAt ? [{
            alias: vm.privacyRedaction ? 'Redacted account' : item.profile.accountLabel,
            windowLabel: reading.windowLabel,
            resetAt: reading.resetAt,
            observedAt: reading.observedAt,
            status: reading.metricLabel,
          }] : []))}
        />
      </Panel>

      <MetricRibbon
        isDark={isDark}
        density={density}
        items={[
          {
            label: 'Manual Plan Profiles',
            value: `${vm.subscriptions.profiles.length} Tracked`,
            subtext: `${vm.subscriptions.legacySnapshots.length} legacy snapshots`,
            provenance: 'manual',
          },
          {
            label: 'Provider Quota Snapshots',
            value: `${vm.subscriptions.providerQuotas.length} Windows`,
            subtext: 'Provider API or local quota receipts',
            provenance: vm.subscriptions.providerQuotas.length > 0 ? 'verified' : 'unavailable',
          },
          {
            label: 'Near Alert Threshold',
            value: `${thresholdTriggeredCount} Active`,
            subtext: `Threshold: >= ${vm.subscriptions.alertThresholdPct}% utilization`,
            accentColor: thresholdTriggeredCount > 0 ? t.danger : t.positive,
            provenance: vm.subscriptions.profiles.some(p=>latestQuotaReadings(p.allReadings).length) ? 'manual' : 'unavailable',
          },
          {
            label: 'Observed Local API-Eq',
            value:
              vm.costBilling.apiEquivalent.estimateUsd !== null
                ? formatMoney(vm.costBilling.apiEquivalent.estimateUsd, vm.currency, 2, vm.currencyProvenance)
                : 'Pricing Unknown',
            subtext: 'All local usage in selected range',
            provenance: 'estimated',
          },
        ]}
      />

      <Panel title="Antigravity quota" subtitle="Google AI subscriptions — quota is not inferred from tokens" isDark={isDark} density={density}>
        <div className="space-y-2 text-xs" style={{color:t.textSecondary}}>
          <div>{agyQuotas.length ? 'Local CLI quota receipts available below. Receipt time is not the provider refresh time.' : 'Automatic quota unavailable: no local Antigravity CLI quota receipt has been collected.'}</div>
          <div>For desktop accounts, check Models &amp; Quota in Antigravity and record each displayed model pool and window separately. For the CLI, use /usage and the opt-in documented statusline bridge.</div>
          {desktopCapabilitiesAvailable && onCreateProfile && <button type="button" onClick={()=>{setProvider('Google Antigravity');setPlan('Google AI Pro');setShowNewProfile(true);}} className="px-3 py-1.5 rounded-[4px] border surface-interactive" style={{borderColor:t.border,color:t.accentText}}>Add Antigravity account alias</button>}
        </div>
      </Panel>
      <Panel title="Subscription ROI" subtitle={roiPeriodLabel(vm.range)} isDark={isDark} density={density}>
        <div className="space-y-2 text-xs" style={{color:t.textSecondary}}>
          <div className="font-mono font-semibold" style={{color:t.accentText}}>{roi.ratio===null?'Unavailable':roi.ratio.toFixed(1)+'×'} · {roi.matched}/{roi.profiles} matched profiles</div>
          <details>
            <summary>Period fee and API value details</summary>
            <div className="mt-2">Use the same currency for both entries until historical FX is supported. Record fees attributable to the selected period and a separately verified API-equivalent estimate for the same subscription. Exclude unrelated accounts and API usage. Estimated value-to-fee ratio, not realized savings. Latest entries replace earlier entries for the same account and period.</div>
          </details>
          {desktopCapabilitiesAvailable && onAddReading && vm.subscriptions.profiles.length>0 && <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-2">
            <select aria-label="ROI subscription account" value={roiProfile} onChange={e=>setRoiProfile(e.target.value)} className="hub-select border rounded px-2 py-1"><option value="">Select account</option>{vm.subscriptions.profiles.map(p=><option key={p.profile.id} value={p.profile.id}>{p.displayAccount}</option>)}</select>
            <select aria-label="ROI reading type" value={roiKind} onChange={e=>setRoiKind(e.target.value==='fee'?'fee':'value')} className="hub-select border rounded px-2 py-1"><option value="fee">Subscription fee</option><option value="value">API-equivalent value</option></select>
            <select aria-label="ROI currency" value={roiCurrency} onChange={e=>setRoiCurrency(e.target.value==='INR'?'INR':'USD')} className="hub-select border rounded px-2 py-1"><option>USD</option><option>INR</option></select>
            <input aria-label="ROI amount" type="number" min="0" step="0.01" value={roiAmount} onChange={e=>setRoiAmount(e.target.value)} placeholder="Amount" className="hub-select border rounded px-2 py-1"/>
            <button type="button" disabled={busy||!roiProfile||!roiAmount.trim()||vm.activeFilterCount>0} onClick={()=>void recordRoi()} style={{backgroundColor:t.accent,color:t.onAccent}} className="rounded px-2 py-1 disabled:opacity-50">Record amount</button>
          </div>}
          {vm.activeFilterCount>0 && <div>Clear usage filters before recording period ROI.</div>}
          {!vm.subscriptions.profiles.length && <div>Create a subscription profile first using Add Subscription Profile.</div>}
          {vm.subscriptions.profiles.map(p=>{
            const fee=latestRoiReading(p.allReadings,p.profile.id,ROI_FEE,vm.range);
            const value=latestRoiReading(p.allReadings,p.profile.id,ROI_VALUE,vm.range);
            return <div key={p.profile.id} style={{borderColor:t.borderSubtle}} className="flex flex-wrap justify-between gap-2 border-t pt-2">
              <span>{p.displayAccount}</span>
              <span className="font-mono">Fee: {fee?fee.unit+' '+fee.value.toLocaleString():'Not recorded'} · API value: {value?value.unit+' '+value.value.toLocaleString():'Not recorded'}</span>
            </div>;
          })}
          {roiMessage && <div role="status">{roiMessage}</div>}
        </div>
      </Panel>
      {showNewProfile && desktopCapabilitiesAvailable && onCreateProfile && (
        <Panel title="Create Subscription Profile" isDark={isDark} density={density}>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
            <div>
              <label style={{ color: t.textSecondary }} className="block text-[11px] mb-1">
                Provider / Service
              </label>
              <input
                type="text"
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
                style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                className="w-full px-2.5 py-1.5 text-xs rounded-[4px] border"
              />
            </div>
            <div>
              <label style={{ color: t.textSecondary }} className="block text-[11px] mb-1">
                Plan Tier
              </label>
              <input
                type="text"
                value={plan}
                onChange={(e) => setPlan(e.target.value)}
                style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                className="w-full px-2.5 py-1.5 text-xs rounded-[4px] border"
              />
            </div>
            <div>
              <label style={{ color: t.textSecondary }} className="block text-[11px] mb-1">
                Account Alias (Local Label)
              </label>
              <input
                type="text"
                value={accountLabel}
                onChange={(e) => setAccountLabel(e.target.value)}
                placeholder="e.g., Personal Workspace"
                style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                className="w-full px-2.5 py-1.5 text-xs rounded-[4px] border"
              />
            </div>
            <button
              type="button"
              disabled={busy || !accountLabel.trim()}
              onClick={submitProfile}
              style={{ backgroundColor: t.positive, color: '#FAF9F5' }}
              className="px-3 py-1.5 text-xs font-medium rounded-[4px] hover:opacity-90 disabled:opacity-50"
            >
              {busy ? 'Saving…' : 'Save Profile'}
            </button>
          </div>
        </Panel>
      )}

      {vm.subscriptions.providerQuotas.length > 0 && (
        <Panel
          title="Authorized Provider Quota Windows"
          subtitle="Provider API observations and local quota receipts; not inferred from token usage"
          isDark={isDark}
          density={density}
        >
          <div className={`grid grid-cols-1 lg:grid-cols-2 ${d.gridGap}`}>
            {vm.subscriptions.providerQuotas.map((q) => {
              const allowance = q.allowance.state === 'known' ? q.allowance.value : null;
              const consumed = q.consumed.state === 'known' ? q.consumed.value : null;
              const remaining = q.remaining.state === 'known' ? q.remaining.value : null;
              const isPermillePct = q.unit === 'percent' && allowance === 1000;
              const pct =
                allowance && consumed !== null && allowance > 0 ? Math.min(100, (consumed / allowance) * 100) : null;
              const isAgy = q.sourceId === 'antigravity-quota-statusline';
              const isHermesPool = q.sourceId === 'hermes-auth-pool';
              const limitMode = q.limitMode.state === 'known' ? q.limitMode.value : 'unknown';
              const role = q.role.state === 'known' ? q.role.value : undefined;
              const reset = q.resetAt.state === 'known' ? q.resetAt.value : undefined;
              const cooldownSec = q.resetIntervalSeconds.state === 'known' ? q.resetIntervalSeconds.value : undefined;
              const stale =
                (reset !== undefined && Date.parse(reset) <= now) ||
                ((isAgy || isHermesPool) && now - Date.parse(q.observedAt) > 15 * 60000);
              const isCritical =
                limitMode === 'exhausted' ||
                limitMode === 'auth_invalid' ||
                (remaining !== null && remaining === 0);
              const isWarning =
                !isCritical &&
                !stale &&
                (limitMode === 'rate_limited' || (pct !== null && pct >= vm.subscriptions.alertThresholdPct));

              const badgeStatus = isCritical
                ? 'error'
                : stale
                  ? 'stale'
                  : isWarning
                    ? 'estimated'
                    : pct === null
                      ? 'unavailable'
                      : isAgy
                        ? 'estimated'
                        : 'verified';
              const badgeLabel = isHermesPool
                ? limitMode === 'exhausted'
                  ? 'Exhausted (Cooldown)'
                  : limitMode === 'rate_limited'
                    ? 'Rate-Limited (Backoff)'
                    : limitMode === 'auth_invalid'
                      ? 'Auth Invalid'
                      : limitMode === 'disabled'
                        ? 'Disabled'
                        : role === 'active'
                          ? 'Active Pool Account'
                          : 'Standby Pool Account'
                : isCritical
                  ? 'Exhausted'
                  : stale
                    ? 'Stale / Refresh Required'
                    : isAgy
                      ? 'Local Receipt'
                      : q.unit;

              return (
                <div
                  key={q.naturalKey}
                  style={{
                    backgroundColor: t.surfaceSubtle,
                    borderColor: isCritical ? `${t.danger}66` : isWarning ? `${t.warning}66` : t.borderSubtle,
                  }}
                  className="p-3.5 rounded-[5px] border space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold">
                      {q.provider.state === 'known' ? q.provider.value : q.sourceId} · {q.windowKind}
                      {!isHermesPool && role ? ` · ${role}` : ''}
                    </span>
                    <ProvenanceBadge status={badgeStatus} label={badgeLabel} isDark={isDark} compact />
                  </div>
                  <div className="flex justify-between text-[11px] font-mono">
                    <span style={{ color: t.textMuted }}>
                      {isHermesPool
                        ? 'Numeric Quota %'
                        : isAgy
                          ? 'Used / Remaining (%)'
                          : 'Consumed / Remaining'}
                    </span>
                    <span>
                      {isHermesPool
                        ? 'Unavailable (CLI reports status only)'
                        : isPermillePct && consumed !== null && remaining !== null
                          ? `${(consumed / 10).toFixed(1)}% / ${(remaining / 10).toFixed(1)}%`
                          : `${compactCountField(q.consumed).text} / ${compactCountField(q.remaining).text}`}
                    </span>
                  </div>
                  {pct !== null && (
                    <div style={{ backgroundColor: t.trackBg }} className="h-2 rounded-[3px] overflow-hidden relative">
                      <div
                        className="h-full rounded-[3px]"
                        style={{
                          width: `${pct}%`,
                          backgroundColor: isCritical ? t.danger : isWarning ? t.warning : t.accent,
                        }}
                      />
                      <div
                        className="absolute top-0 bottom-0 w-[2px]"
                        style={{ left: `${vm.subscriptions.alertThresholdPct}%`, backgroundColor: t.warning }}
                      />
                    </div>
                  )}
                  <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono space-y-0.5">
                    <div>
                      {isAgy ? 'Received' : 'Observed'}: {formatSystemStamp(q.observedAt)} ·{' '}
                      {isHermesPool && cooldownSec !== undefined
                        ? `Cooldown backoff: ~${formatCooldownDuration(cooldownSec)} (not a confirmed reset)`
                        : quotaResetLabel(reset, now)}
                    </div>
                    {q.account.state === 'known' ? (
                      <div>Account: {vm.privacyRedaction ? 'Redacted' : q.account.value}</div>
                    ) : (
                      <div>Account: Unattributed</div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Panel>
      )}

      {vm.subscriptions.profiles.length > 0 && (
        <div className={`grid grid-cols-1 lg:grid-cols-2 ${d.gridGap}`}>
          {vm.subscriptions.profiles.map((item) => {

            const windows = latestQuotaReadings(item.allReadings);
            const editingThis = readingSubId === item.profile.id;
            return (
              <Panel
                key={item.profile.id}
                title={item.displayAccount}
                subtitle={`${item.profile.provider} · ${item.profile.plan}`}
                isDark={isDark}
                density={density}
                rightAction={
                  <div className="flex items-center gap-2">
                    <ProvenanceBadge status="manual" label="Manual Ledger" isDark={isDark} compact />
                    {desktopCapabilitiesAvailable && onAddReading && (
                      <button
                        type="button"
                        onClick={() => {setReadingError('');setResetAt('');setValueText('');setLimitText('');if(!editingThis && /antigravity/i.test(item.profile.provider)){setMetricLabel('Model pool');setWindowLabel('Weekly');setMeasure('remaining');setUnit('percent');}setReadingSubId(editingThis ? '' : item.profile.id);}}
                        style={{ borderColor: t.border, color: t.accentText }}
                        className="px-2 py-0.5 text-[10.5px] font-mono rounded-[4px] border surface-interactive"
                      >
                        {editingThis ? 'Cancel' : '+ Reading'}
                      </button>
                    )}
                  </div>
                }
              >
                <div className="space-y-3">
                  {windows.length ? windows.map(latest => {
                    const used = latest.unit === 'percent' ? (latest.measure === 'used' ? latest.value : 100-latest.value) : latest.limit ? (latest.measure === 'used' ? latest.value : latest.limit-latest.value)/latest.limit*100 : null;
                    const expired = latest.resetAt !== undefined && Date.parse(latest.resetAt) <= now;
                    const alert = !expired && used !== null && used >= vm.subscriptions.alertThresholdPct;
                    const forecast = computeQuotaForecast(item.allReadings, latest, now);
                    return <div key={latest.id} className="space-y-1.5 border-b pb-2" style={{borderColor:t.borderSubtle}}>
                      <div className="flex flex-wrap justify-between gap-2 text-xs">
                        <span style={{color:t.textSecondary}}>{latest.metricLabel} ({latest.windowLabel})</span>
                        <span className="font-mono" style={{color:alert?t.danger:t.textPrimary}}>{latest.value} {latest.unit} ({latest.measure}){latest.limit !== undefined ? ' / '+latest.limit : ''}</span>
                      </div>
                      {used !== null && <div style={{backgroundColor:t.trackBg}} className="h-2 rounded-[3px] overflow-hidden"><div className="h-full" style={{width:Math.max(0,Math.min(100,used))+'%',backgroundColor:expired?t.textMuted:alert?t.danger:t.accent}}/></div>}
                      <div className="text-[10.5px] font-mono flex flex-wrap justify-between gap-1" style={{color:t.textMuted}}>
                        <span>{quotaResetLabel(latest.resetAt,now)}{latest.resetAt ? ' - '+formatSystemStamp(latest.resetAt):''}</span><span>Manual - {formatSystemStamp(latest.observedAt)}</span>
                      </div>
                      {forecast && (
                        <div className="text-[10px] font-mono" style={{color:t.textMuted}}>
                          Est. velocity: {forecast.velocityPerHour} {forecast.unit}/hr ({forecast.sampleCount} samples)
                          {forecast.estimatedExhaustionAt ? ` · Est. exhaustion: ${formatSystemStamp(forecast.estimatedExhaustionAt)}` : ''}
                        </div>
                      )}
                    </div>;
                  }) : <div style={{color:t.textMuted}} className="text-xs">No quota readings recorded for this subscription yet.</div>}
                  {editingThis && desktopCapabilitiesAvailable && onAddReading && (
                    <div style={{ borderColor: t.borderSubtle, backgroundColor: t.surfaceSubtle }} className="p-3 rounded-[5px] border space-y-2.5 text-xs">
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={metricLabel}
                          onChange={(e) => setMetricLabel(e.target.value)}
                          placeholder="Metric label"
                          style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                          className="px-2 py-1 rounded-[4px] border"
                        />
                        <input
                          type="text"
                          value={windowLabel}
                          onChange={(e) => setWindowLabel(e.target.value)}
                          placeholder="Window"
                          style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                          className="px-2 py-1 rounded-[4px] border"
                        />
                        <select
                          value={measure}
                          onChange={(e) => setMeasure(e.target.value as SubscriptionMeasure)}
                          style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                          className="px-2 py-1 rounded-[4px] border"
                        >
                          <option value="used">Used</option>
                          <option value="remaining">Remaining</option>
                        </select>
                        <select
                          value={unit}
                          onChange={(e) => setUnit(e.target.value as SubscriptionUnit)}
                          style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                          className="px-2 py-1 rounded-[4px] border"
                        >
                          {SUBSCRIPTION_UNITS.map((u) => (
                            <option key={u} value={u}>
                              {u}
                            </option>
                          ))}
                        </select>
                        <input
                          type="number"
                          value={valueText}
                          onChange={(e) => setValueText(e.target.value)}
                          placeholder="Value"
                          style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                          className="px-2 py-1 rounded-[4px] border font-mono"
                        />
                        <input
                          type="number"
                          value={limitText}
                          onChange={(e) => setLimitText(e.target.value)}
                          placeholder="Limit (optional)"
                          style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                          className="px-2 py-1 rounded-[4px] border font-mono"
                        />
                      </div>
                      <label className="block text-xs" style={{color:t.textSecondary}}>Reset date/time (local, optional)
                        <input aria-label="Quota reset date and time" type="datetime-local" value={resetAt} onChange={e=>setResetAt(e.target.value)} className="block w-full px-2 py-1 mt-1 rounded-[4px] border" style={{backgroundColor:t.input,borderColor:t.border,color:t.textPrimary}}/>
                      </label>
                      {readingError && <p role="alert" style={{color:t.danger}}>{readingError}</p>}
                      <button
                        type="button"
                        disabled={busy || !valueText.trim()}
                        onClick={() => submitReading(item.profile.id)}
                        style={{ backgroundColor: t.accent, color: t.onAccent }}
                        className="w-full py-1.5 text-xs font-medium rounded-[4px] hover:opacity-90 disabled:opacity-50"
                      >
                        Record Reading
                      </button>
                    </div>
                  )}
                  {canManageLedger && <SubscriptionLedgerControls
                    onUpdateProfile={onUpdateProfile} onUpdateReading={onUpdateReading} onDeleteReading={onDeleteReading}
                    onDeleteProfile={onDeleteProfile && (async (id) => {
                      await onDeleteProfile(id);
                      setRoiProfile((selected) => selected === id ? '' : selected);
                      setReadingSubId((selected) => selected === id ? '' : selected);
                    })}
                    profile={item.profile} displayAccount={item.displayAccount} readings={item.allReadings}
                    privacyRedaction={vm.privacyRedaction} isDark={isDark} busy={busy} setBusy={setBusy}
                  />}
                </div>
              </Panel>
            );
          })}
        </div>
      )}

      {vm.subscriptions.legacySnapshots.length > 0 && (
        <Panel
          title="Recorded Subscription Allowance History"
          subtitle="Manual snapshots kept for historical auditability"
          isDark={isDark}
          density={density}
        >
          <div className="space-y-2 text-xs font-mono">
            {vm.subscriptions.legacySnapshots.slice(0, 8).map((snap) => (
              <div
                key={snap.id}
                style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                className="px-3 py-2 rounded-[4px] border flex items-center justify-between gap-2"
              >
                <span>
                  {vm.privacyRedaction ? 'Redacted Account' : snap.accountLabel} · {SUBSCRIPTION_WINDOW_LABELS[snap.window]}
                </span>
                <span>
                  {snap.remainingPercent}% remaining · {formatSystemStamp(snap.observedAt)}
                </span>
              </div>
            ))}
          </div>
        </Panel>
      )}
    </div>
  );
}
