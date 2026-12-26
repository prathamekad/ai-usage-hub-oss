import { RefreshCw, X } from 'lucide-react';
import type { DesktopCurrency, DisplayDensity } from '../../shared/protocol.ts';
import type { ExchangeRateProvenance } from '../../shared/currency.ts';
import type {
  AgentAnalyticsItem,
  AggregatedTokenTotals,
  CollectorStatusItem,
  ModelAnalyticsItem,
  ProjectAnalyticsItem,
  SessionAnalyticsItem,
} from '../../shared/neon-adapter.ts';
import { formatCredits, formatDurationMs, formatMoney, formatSystemStamp, formatTokenNumber } from '../../shared/neon-adapter.ts';
import { compactCountField, fieldText } from '../../shared/common.ts';
import type { ApiAccountStatus } from '../../shared/protocol.ts';
import { KiroCreditEstimateValue, ProvenanceBadge, ProviderBadge, TokenSplitBar } from './primitives.tsx';
import { getTheme } from './theme.ts';

export type InspectedItem =
  | { readonly type: 'model'; readonly data: ModelAnalyticsItem }
  | { readonly type: 'project'; readonly data: ProjectAnalyticsItem }
  | { readonly type: 'agent'; readonly data: AgentAnalyticsItem }
  | { readonly type: 'session'; readonly data: SessionAnalyticsItem }
  | { readonly type: 'collector'; readonly data: CollectorStatusItem }
  | { readonly type: 'api_account'; readonly data: ApiAccountStatus };

function CreditsRow({ credits, muted }: { readonly credits: AggregatedTokenTotals['credits']; readonly muted: string }) {
  const text = formatCredits(credits);
  return text === null ? null : (
    <div className="flex justify-between">
      <span style={{ color: muted }}>Recorded Credits</span>
      <span className="font-semibold">{text}</span>
    </div>
  );
}

export function InspectorDrawer({
  item,
  isDark,
  density,
  currency,
  currencyProvenance,
  onClose,
  onSyncAccount,
}: {
  readonly item: InspectedItem | null;
  readonly isDark: boolean;
  readonly density: DisplayDensity;
  readonly currency: DesktopCurrency;
  readonly currencyProvenance?: ExchangeRateProvenance;
  readonly onClose: () => void;
  readonly onSyncAccount?: (accountId: string) => void;
}) {
  if (!item) return null;
  const t = getTheme(isDark);

  const heading =
    item.type === 'model'
      ? item.data.model
      : item.type === 'project'
        ? item.data.label
        : item.type === 'agent'
          ? item.data.label
          : item.type === 'session'
            ? item.data.displaySessionId
            : item.type === 'collector'
              ? item.data.catalog.name
              : item.data.profile.alias;

  return (
    <div role="dialog" aria-modal="true" aria-label={heading} className="fixed inset-0 z-40 flex justify-end bg-black/40 backdrop-blur-[1px]" onClick={onClose}>
      <aside
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: t.surface,
          borderColor: t.borderStrong,
          color: t.textPrimary,
        }}
        className="w-full max-w-[500px] h-full border-l flex flex-col shadow-2xl"
      >
        <div style={{ borderColor: t.border }} className="px-5 py-4 border-b flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <div style={{ color: t.textMuted }} className="text-[10px] font-mono uppercase tracking-[0.08em]">
              Telemetry Inspector · {item.type.replace('_', ' ')}
            </div>
            <h3 className="text-sm font-semibold text-ellipsis-1 mt-0.5">{heading}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{ color: t.textSecondary, borderColor: t.border }}
            className="p-1.5 rounded-[5px] border surface-interactive"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {item.type === 'model' && (
            <>
              <div className="flex items-center justify-between">
                <ProviderBadge
                  providerKey={item.data.providerKey}
                  providerLabel={item.data.providerLabel}
                  brandId={item.data.brandId}
                  modelKey={item.data.model}
                  isDark={isDark}
                />
                <ProvenanceBadge
                  status={item.data.pricingKnown ? 'estimated' : 'unknown'}
                  label={item.data.pricingKnown ? 'Catalog Priced' : 'Pricing Unknown'}
                  isDark={isDark}
                  compact
                />
              </div>

              <div
                style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                className="p-3.5 rounded-[5px] border space-y-2 font-mono text-[11px]"
              >
                <div style={{ color: t.textPrimary }} className="font-semibold mb-1">
                  Pricing Registry Rates (USD / 1M tokens)
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Uncached Input</span>
                  <span>{item.data.inputUsdPer1M !== undefined ? `$${item.data.inputUsdPer1M.toFixed(3)}` : 'Unknown'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Cache Read</span>
                  <span style={{ color: t.positive }}>
                    {item.data.cachedInputUsdPer1M !== undefined ? `$${item.data.cachedInputUsdPer1M.toFixed(4)}` : 'Unknown'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Cache Write</span>
                  <span style={{ color: t.tokens.cacheWrite }}>
                    {item.data.cacheWriteUsdPer1M !== undefined ? `$${item.data.cacheWriteUsdPer1M.toFixed(3)}` : 'Not Provided'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Visible Output</span>
                  <span>{item.data.outputUsdPer1M !== undefined ? `$${item.data.outputUsdPer1M.toFixed(3)}` : 'Unknown'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Reasoning Output</span>
                  <span>{item.data.reasoningUsdPer1M !== undefined ? `$${item.data.reasoningUsdPer1M.toFixed(3)}` : 'Unknown'}</span>
                </div>
                <div className="flex justify-between pt-1.5 border-t" style={{ borderColor: t.borderSubtle }}>
                  <span style={{ color: t.textMuted }}>API-Equivalent Value</span>
                  <span style={{ color: t.accentText }} className="font-semibold">
                    {item.data.apiEquivUsd !== null ? formatMoney(item.data.apiEquivUsd, currency, 2, currencyProvenance) : 'Pricing Unknown'}
                  </span>
                </div>
                <CreditsRow credits={item.data.tokens.credits} muted={t.textMuted} />
                {item.data.kiroCreditEstimate && (
                  <div className="flex justify-between items-center gap-2">
                    <span style={{ color: t.textMuted }}>
                      Credit-Derived Estimate ({formatMoney(item.data.kiroCreditEstimate.usdPerCredit, currency, 4, currencyProvenance)}/credit)
                    </span>
                    <KiroCreditEstimateValue
                      valueText={formatMoney(item.data.kiroCreditEstimate.usd, currency, 2, currencyProvenance)}
                      label={item.data.kiroCreditEstimate.label}
                      isDark={isDark}
                    />
                  </div>
                )}
                {item.data.pricingSource && (
                  <div style={{ color: t.textMuted }} className="text-[10px] pt-1">
                    Source: {item.data.pricingSource} ({item.data.pricingDate ?? 'pinned'})
                  </div>
                )}
              </div>

              <TokenSplitBar metrics={item.data.tokens} isDark={isDark} density={density} narrowLegend />
            </>
          )}

          {item.type === 'project' && (
            <>
              <div
                style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                className="p-3.5 rounded-[5px] border space-y-2 font-mono text-[11px]"
              >
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Attribution Status</span>
                  <span>{item.data.attributed ? 'Path / Repo Identity' : 'Explicitly Unattributed'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Coding Agents</span>
                  <span>{item.data.agents.join(', ') || '—'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Providers</span>
                  <span>{item.data.providers.join(', ') || '—'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>API-Equivalent Value</span>
                  <span style={{ color: t.accentText }} className="font-semibold">
                    {item.data.apiEquivUsd !== null ? formatMoney(item.data.apiEquivUsd, currency, 2, currencyProvenance) : 'Partial / Unknown'}
                  </span>
                </div>
                <CreditsRow credits={item.data.tokens.credits} muted={t.textMuted} />
              </div>
              <TokenSplitBar metrics={item.data.tokens} isDark={isDark} density={density} narrowLegend />
            </>
          )}

          {item.type === 'agent' && (
            <>
              <div
                style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                className="p-3.5 rounded-[5px] border space-y-2 font-mono text-[11px]"
              >
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Selected Collector</span>
                  <span>{item.data.selectedSource}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Skipped Duplicates</span>
                  <span>{item.data.skippedSources.join(', ') || 'None'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Observed Models</span>
                  <span className="text-right max-w-[260px] text-ellipsis-1">{item.data.models.join(', ') || 'Aggregate'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>API-Equivalent Estimate</span>
                  <span style={{ color: t.accentText }} className="font-semibold">
                    {item.data.apiEquivUsd !== null ? formatMoney(item.data.apiEquivUsd, currency, 2, currencyProvenance) : 'Unknown'}
                  </span>
                </div>
                <CreditsRow credits={item.data.tokens.credits} muted={t.textMuted} />
              </div>
              <TokenSplitBar metrics={item.data.tokens} isDark={isDark} density={density} narrowLegend />
            </>
          )}

          {item.type === 'session' && (
            <>
              <div
                style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                className="p-3.5 rounded-[5px] border space-y-2 font-mono text-[11px]"
              >
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Agent / Collector</span>
                  <span>
                    {item.data.agent} · {item.data.sourceId}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Account</span>
                  <span>{item.data.account}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Project</span>
                  <span>{item.data.projectLabel}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Models</span>
                  <span>{item.data.models.join(', ') || 'Unattributed'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Session Span (Wall-Clock)</span>
                  <span>{formatDurationMs(item.data.durationMs)}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Total Tokens</span>
                  <span className="font-semibold">{compactCountField(item.data.tokens.total).text}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Source Reported Cost</span>
                  <span>
                    {item.data.actualCostUsd.state === 'known'
                      ? `${formatMoney(item.data.actualCostUsd.value, currency, 4, currencyProvenance)} (Actual)`
                      : item.data.estimatedCostUsd.state === 'known'
                        ? `${formatMoney(item.data.estimatedCostUsd.value, currency, 4, currencyProvenance)} (Estimated)`
                        : item.data.credits.state === 'known'
                          ? `${formatCredits(item.data.credits)} (Kiro, not converted)`
                          : fieldText(item.data.estimatedCostUsd, String).text}
                  </span>
                </div>
              </div>
              <TokenSplitBar metrics={item.data.tokens} isDark={isDark} density={density} narrowLegend />
            </>
          )}

          {item.type === 'collector' && (
            <>
              <div className="flex items-center justify-between">
                <span className="font-mono text-[11px]">{item.data.catalog.id}</span>
                <ProvenanceBadge
                  status={
                    item.data.status === 'ok'
                      ? 'healthy'
                      : item.data.status === 'partial'
                        ? 'partial'
                        : item.data.status === 'error'
                          ? 'error'
                          : item.data.status === 'stale'
                            ? 'stale'
                            : 'unavailable'
                  }
                  label={item.data.status === 'inactive' ? 'Inactive — no local source' : item.data.status.toUpperCase()}
                  isDark={isDark}
                />
              </div>
              <div
                style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                className="p-3.5 rounded-[5px] border space-y-2 font-mono text-[11px]"
              >
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Lane</span>
                  <span>{item.data.catalog.lane}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Target</span>
                  <span>{item.data.catalog.target}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Mechanism</span>
                  <span>{item.data.catalog.mechanism}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Latest Records</span>
                  <span>{formatTokenNumber(item.data.records)}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Last Finished</span>
                  <span>{item.data.latestFinishedAt ? formatSystemStamp(item.data.latestFinishedAt) : 'Never'}</span>
                </div>
              </div>
              <p style={{ color: t.textSecondary }} className="leading-relaxed">
                {item.data.catalog.description}
              </p>
              {item.data.diagnostics.length > 0 && (
                <div className="space-y-2">
                  <div style={{ color: t.textSecondary }} className="font-semibold uppercase text-[10.5px]">
                    Recorded Diagnostics ({item.data.diagnostics.length})
                  </div>
                  {item.data.diagnostics.map((diag, idx) => (
                    <div
                      key={`${diag.code}-${idx}`}
                      style={{
                        backgroundColor: diag.level === 'error' ? t.dangerSoft : diag.level === 'warn' ? t.warningSoft : t.surfaceSubtle,
                        borderColor: diag.level === 'error' ? `${t.danger}45` : t.borderSubtle,
                        color: diag.level === 'error' ? t.danger : t.textPrimary,
                      }}
                      className="p-3 rounded-[5px] border font-mono text-[11px] leading-relaxed"
                    >
                      <div className="font-semibold mb-0.5">{diag.code}</div>
                      {diag.message}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {item.type === 'api_account' && (
            <>
              <div
                style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                className="p-3.5 rounded-[5px] border space-y-2 font-mono text-[11px]"
              >
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Profile ID</span>
                  <span>{item.data.profile.id}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Provider</span>
                  <span>{item.data.profile.provider}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Enabled</span>
                  <span>{item.data.profile.enabled ? 'Active' : 'Disabled'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Auth State</span>
                  <span>{item.data.credential.configured ? 'Configured in Local Vault' : 'Missing Secret'}</span>
                </div>
                <div className="flex justify-between">
                  <span style={{ color: t.textMuted }}>Last Sync</span>
                  <span>{item.data.latestAt ? formatSystemStamp(item.data.latestAt) : 'Not Yet Synced'}</span>
                </div>
              </div>
              {onSyncAccount && item.data.credential.configured && item.data.profile.enabled && (
                <button
                  type="button"
                  onClick={() => onSyncAccount(item.data.profile.id)}
                  style={{ backgroundColor: t.accent, color: t.onAccent }}
                  className="w-full inline-flex items-center justify-center gap-1.5 py-2.5 text-xs font-medium rounded-[5px] hover:opacity-90"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Sync Isolated Account Profile
                </button>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
