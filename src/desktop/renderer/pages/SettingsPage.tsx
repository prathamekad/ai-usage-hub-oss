import { useEffect, useState } from 'react';
import type { ChangeEvent, ReactElement, ReactNode } from 'react';
import { Download } from 'lucide-react';
import {
  PROVIDER_INTEGRATIONS,
} from '../../shared/integrations.ts';
import type {
  CredentialStatus,
  DashboardSnapshot,
  DesktopAppInfo,
  DesktopCredentialName,
  DesktopSettingsPatch,
  DesktopSettingsV1,
  ExchangeRateSnapshot,
  RefreshState,
} from '../../shared/protocol.ts';
import {
  REFRESH_INTERVAL_OPTIONS,
  THEME_OPTIONS,
} from '../../shared/protocol.ts';
import {
  SETTINGS_ABOUT_COPY,
  SETTINGS_CREDENTIAL_NOTE,
  SETTINGS_DATA_RETENTION_COPY,
  SETTINGS_NO_BALANCE_COPY,
  SETTINGS_PAUSE_NOTE,
} from '../../shared/display.ts';
import { resolveExchangeRate } from '../../shared/currency.ts';
import { formatSystemStamp, systemTimeZoneLabel } from '../../shared/common.ts';
import type { DesktopCurrency, DesktopTheme } from '../../shared/protocol.ts';
import { getTheme } from '../neon/theme.ts';
import { ProvenanceBadge, SegmentedControl } from '../neon/primitives.tsx';
import {
  DEFAULT_KIRO_CREDIT_ESTIMATION,
  isValidKiroUsdPerCredit,
  KIRO_CACHE_HIT_RATE_MAX,
  KIRO_CODING_INPUT_PER_OUTPUT,
  KIRO_USD_PER_CREDIT_MAX,
} from '../../shared/protocol.ts';
import type { KiroCreditEstimationMode } from '../../shared/protocol.ts';

const KIRO_RATE_PRESETS = [
  { label: '$0.02 Pro/Pro+', usdPerCredit: 0.02 },
  { label: '$0.04 overage', usdPerCredit: 0.04 },
] as const;

export interface SettingsPageProps {
  readonly snapshot: DashboardSnapshot | null;
  readonly appInfo: DesktopAppInfo | null;
  readonly refresh: RefreshState;
  readonly exchangeRate?: ExchangeRateSnapshot | null;
  readonly isDark?: boolean;
  readonly onSettingsApplied?: (next: DesktopSettingsV1) => void;
  readonly onRefreshPricing?: () => Promise<void>;
  readonly onRefreshExchangeRate?: () => Promise<void>;
}

const THEME_LABELS: Readonly<Record<DesktopTheme, string>> = {
  auto: 'Auto (Follow Windows)',
  system: 'Follow Windows',
  light: 'Light',
  dark: 'Dark',
};

const CREDENTIAL_SOURCE_LABELS: Readonly<Record<CredentialStatus['source'], string>> = {
  session: 'Session only',
  app_store: 'Encrypted app vault',
  environment: 'Environment',
  missing: 'Missing',
};

const THRESHOLD_PATTERN = /^(?:0|[1-9][0-9]*)$/;

const sanitizeThreshold = (value: string): string | undefined => {
  const trimmed = value.trim();
  if (!THRESHOLD_PATTERN.test(trimmed)) return undefined;
  const numeric = Number(trimmed);
  if (!Number.isSafeInteger(numeric)) return undefined;
  return trimmed;
};

function Section({
  id,
  title,
  subtitle,
  isDark,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly isDark: boolean;
  readonly children: ReactNode;
}): ReactElement {
  const t = getTheme(isDark);
  return (
    <section
      id={id}
      style={{ backgroundColor: t.surface, borderColor: t.border }}
      className="neon-panel border rounded-[6px] flex flex-col min-w-0"
    >
      <header style={{ borderColor: t.borderSubtle }} className="neon-panel-heading px-5 py-3.5 border-b">
        <h3 style={{ color: t.textPrimary }} className="text-[11.5px] font-semibold tracking-[0.02em]">
          {title}
        </h3>
        {subtitle && (
          <p style={{ color: t.textMuted }} className="text-[11px] mt-0.5 leading-snug">
            {subtitle}
          </p>
        )}
      </header>
      <div className="p-5 space-y-3">{children}</div>
    </section>
  );
}

export const SettingsPage = ({
  snapshot,
  appInfo,
  refresh,
  exchangeRate = null,
  isDark = true,
  onSettingsApplied,
  onRefreshPricing,
  onRefreshExchangeRate,
}: SettingsPageProps): ReactElement => {
  const t = getTheme(isDark);
  const [settings, setSettings] = useState<DesktopSettingsV1 | null>(null);
  const [credentials, setCredentials] = useState<readonly CredentialStatus[]>([]);
  const [thresholdDrafts, setThresholdDrafts] = useState<Readonly<Record<string, string>>>({});
  const [manualFxDraft, setManualFxDraft] = useState('');
  const [kiroRateDraft, setKiroRateDraft] = useState('');
  const [fxRefreshing, setFxRefreshing] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadSettingsState = async () => {
    try {
      const [loadedSettings, loadedCredentials] = await Promise.all([
        window.aiUsageHub.getSettings(),
        window.aiUsageHub.getCredentialStatuses(),
      ]);
      setSettings(loadedSettings);
      setCredentials(loadedCredentials);
      setThresholdDrafts(loadedSettings.alerts.lowBalanceThresholds);
      setManualFxDraft(
        loadedSettings.manualExchangeRateInrPerUsd !== undefined
          ? String(loadedSettings.manualExchangeRateInrPerUsd)
          : '',
      );
      setKiroRateDraft(String((loadedSettings.kiroCreditEstimation ?? DEFAULT_KIRO_CREDIT_ESTIMATION).usdPerCredit));
      setStatusError(null);
      onSettingsApplied?.(loadedSettings);
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : 'Unable to load settings.');
    }
  };

  useEffect(() => {
    void loadSettingsState();
  }, []);

  const applyPatch = async (patch: DesktopSettingsPatch) => {
    setSaving(true);
    try {
      const updated = await window.aiUsageHub.updateSettings(patch);
      setSettings(updated);
      setThresholdDrafts(updated.alerts.lowBalanceThresholds);
      setStatusError(null);
      onSettingsApplied?.(updated);
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : 'Unable to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const applyThreshold = async (naturalKey: string, value: string | null) => {
    await applyPatch({ alerts: { lowBalanceThresholds: { [naturalKey]: value } } });
  };

  const resolvedFx = resolveExchangeRate(
    { offline: settings?.offline ?? false, manualExchangeRateInrPerUsd: settings?.manualExchangeRateInrPerUsd },
    exchangeRate,
  );

  const handleExportSnapshot = () => {
    if (!snapshot) return;
    const redactionActive = settings?.privacyRedaction === true;
    const payload = {
      exportedAt: new Date().toISOString(),
      currency: settings?.currency ?? 'USD',
      exchangeRateProvenance: resolvedFx,
      privacyRedacted: redactionActive,
      range: snapshot.metadata.range,
      byAgent: snapshot.localUsage.byAgent,
      byModel: snapshot.localUsage.byModel,
      byDay: snapshot.localUsage.byDay,
      billing: snapshot.billing.length,
      providerUsageCount: snapshot.providerUsage.length,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ai-usage-hub-snapshot-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
    setExportNotice('Exported redacted telemetry summary JSON.');
  };

  const credentialByName = new Map(credentials.map((entry) => [entry.name, entry] as const));
  const integrationCredentials = PROVIDER_INTEGRATIONS.flatMap((entry) =>
    entry.credential ? [{ integration: entry, credential: entry.credential }] : [],
  );
  const balances = snapshot?.providerState.balances ?? [];
  const resolvedTimeZone = systemTimeZoneLabel(appInfo?.timeZone);

  if (!settings) {
    return (
      <div className="space-y-4 max-w-5xl">
        <Section id="settings-general" title="General" isDark={isDark}>
          <p style={{ color: t.textMuted }} className="text-xs">
            Loading desktop preferences…
          </p>
        </Section>
      </div>
    );
  }
  const kiroEstimation = settings.kiroCreditEstimation ?? DEFAULT_KIRO_CREDIT_ESTIMATION;

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 max-w-6xl">
      {statusError && (
        <div
          style={{ backgroundColor: t.dangerSoft, borderColor: `${t.danger}50`, color: t.danger }}
          className="xl:col-span-2 px-4 py-2.5 rounded-[6px] border text-xs font-mono"
        >
          {statusError}
        </div>
      )}

      <Section
        id="settings-general"
        title="General"
        subtitle="Appearance, currency display, privacy redaction and offline posture"
        isDark={isDark}
      >
        <div className="settings-row flex items-center justify-between gap-4 py-1.5">
          <div>
            <div style={{ color: t.textPrimary }} className="text-xs font-medium">
              Theme
            </div>
            <div style={{ color: t.textMuted }} className="text-[11px]">
              Choose Nocturne Dark, Atelier Light, or follow Windows.
            </div>
          </div>
          <select
            aria-label="Theme"
            value={settings.theme}
            disabled={saving}
            onChange={(event: ChangeEvent<HTMLSelectElement>) =>
              void applyPatch({ theme: event.target.value as DesktopTheme })
            }
            style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
            className="settings-input px-2.5 py-1.5 text-xs rounded-[4px] border"
          >
            {THEME_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {THEME_LABELS[option]}
              </option>
            ))}
          </select>
        </div>

<div className="settings-row flex items-center justify-between gap-4 py-1.5">
          <div>
            <div style={{ color: t.textPrimary }} className="text-xs font-medium">
              Display Currency
            </div>
            <div style={{ color: t.textMuted }} className="text-[11px]">
              {resolvedFx.rate !== null
                ? `1 USD = ₹${resolvedFx.rate.toFixed(2)} (${resolvedFx.source}${resolvedFx.effectiveDate ? ` · ${resolvedFx.effectiveDate}` : ''})`
                : 'INR rate unavailable — fetch ECB/Frankfurter rate or configure an offline rate below'}
            </div>
          </div>
          <SegmentedControl<DesktopCurrency>
            isDark={isDark}
            value={settings.currency}
            onChange={(val) => void applyPatch({ currency: val })}
            options={[
              { id: 'USD', label: 'USD ($)' },
              { id: 'INR', label: 'INR (₹)' },
            ]}
          />
        </div>

        <div
          style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
          className="p-3 rounded-[5px] border space-y-2 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="font-medium">Exchange Rate Intelligence (USD → INR)</span>
              <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono">
                Status: {resolvedFx.status.toUpperCase()}
                {resolvedFx.ageDays !== null ? ` · Age: ${resolvedFx.ageDays}d` : ''}
                {resolvedFx.retrievedAt ? ` · Fetched: ${formatSystemStamp(resolvedFx.retrievedAt)}` : ''}
              </div>
            </div>
            <ProvenanceBadge
              status={
                resolvedFx.status === 'manual'
                  ? 'manual'
                  : resolvedFx.status === 'live' || resolvedFx.status === 'cached'
                    ? 'verified'
                    : resolvedFx.status === 'stale'
                      ? 'stale'
                      : 'unavailable'
              }
              label={resolvedFx.status.toUpperCase()}
              isDark={isDark}
              compact
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              aria-label="Manual INR per USD rate"
              value={manualFxDraft}
              onChange={(e) => setManualFxDraft(e.target.value)}
              placeholder="Offline INR rate (e.g. 85.4)"
              style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
              className="settings-input flex-1 min-w-[150px] px-2.5 py-1 text-xs font-mono rounded-[4px] border"
            />
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                const parsed = Number(manualFxDraft.trim());
                if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 1000) {
                  void applyPatch({ manualExchangeRateInrPerUsd: parsed });
                } else {
                  setStatusError('Manual INR/USD rate must be between 1 and 1000.');
                }
              }}
              style={{ backgroundColor: t.accent, color: t.onAccent }}
              className="px-2.5 py-1 text-[11px] rounded-[4px]"
            >
              Set Offline Rate
            </button>
            {settings.manualExchangeRateInrPerUsd !== undefined && (
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setManualFxDraft('');
                  void applyPatch({ manualExchangeRateInrPerUsd: null });
                }}
                style={{ borderColor: t.border, color: t.danger }}
                className="px-2.5 py-1 text-[11px] rounded-[4px] border"
              >
                Clear Override
              </button>
            )}
            {onRefreshExchangeRate && (
              <button
                type="button"
                disabled={settings.offline || fxRefreshing}
                onClick={() => {
                  setFxRefreshing(true);
                  void onRefreshExchangeRate().finally(() => setFxRefreshing(false));
                }}
                style={{ borderColor: t.border, color: t.textSecondary }}
                className="px-2.5 py-1 text-[11px] rounded-[4px] border surface-interactive disabled:opacity-50"
              >
                {fxRefreshing ? 'Fetching…' : 'Refresh ECB Rate'}
              </button>
            )}
          </div>
          <p style={{ color: t.textMuted }} className="text-[10.5px]">
            Native provider invoices and cost reports preserve their original currency and are never rewritten.
          </p>
        </div>

        <label className="settings-check flex items-center justify-between gap-4 py-1.5 text-xs cursor-pointer">
          <div>
            <div style={{ color: t.textPrimary }} className="font-medium">
              Privacy Redaction Mode
            </div>
            <div style={{ color: t.textMuted }} className="text-[11px]">
              Hash repository names, account aliases and session IDs across all tables.
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.privacyRedaction}
            disabled={saving}
            onChange={(event) => void applyPatch({ privacyRedaction: event.target.checked })}
          />
        </label>

        <label className="settings-check flex items-center justify-between gap-4 py-1.5 text-xs cursor-pointer">
          <div>
            <div style={{ color: t.textPrimary }} className="font-medium">
              Collapse Navigation Rail by Default
            </div>
            <div style={{ color: t.textMuted }} className="text-[11px]">
              Save horizontal workspace width on smaller screens.
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.navigationCollapsed}
            disabled={saving}
            onChange={(event) => void applyPatch({ navigationCollapsed: event.target.checked })}
          />
        </label>

        <label className="settings-check flex items-center justify-between gap-4 py-1.5 text-xs cursor-pointer">
          <div>
            <div style={{ color: t.textPrimary }} className="font-medium">
              Offline Mode
            </div>
            <div style={{ color: t.textMuted }} className="text-[11px]">
              Disable outbound API calls; read local collectors only.
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.offline}
            disabled={saving}
            onChange={(event) => void applyPatch({ offline: event.target.checked })}
          />
        </label>

        <div className="pt-2 border-t text-[11px]" style={{ borderColor: t.borderSubtle }}>
          <div className="flex justify-between font-mono">
            <span style={{ color: t.textMuted }}>Current time zone</span>
            <span>{resolvedTimeZone}</span>
          </div>
          <p style={{ color: t.textMuted }} className="mt-1">
            The time zone is read-only here and follows your system locale.
          </p>
        </div>
      </Section>

      <Section
        id="settings-refresh"
        title="Background refresh"
        subtitle="Automatic collection schedule and desktop startup behavior"
        isDark={isDark}
      >
        <div className="settings-row flex items-center justify-between gap-4 py-1.5">
          <div style={{ color: t.textPrimary }} className="text-xs font-medium">
            Refresh interval
          </div>
          <select
            aria-label="Refresh interval"
            value={settings.refreshIntervalMinutes}
            disabled={saving}
            onChange={(event) =>
              void applyPatch({ refreshIntervalMinutes: Number(event.target.value) as DesktopSettingsV1['refreshIntervalMinutes'] })
            }
            style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
            className="settings-input px-2.5 py-1.5 text-xs rounded-[4px] border"
          >
            {REFRESH_INTERVAL_OPTIONS.map((mins) => (
              <option key={mins} value={mins}>
                Every {mins} minutes
              </option>
            ))}
          </select>
        </div>

        <label className="settings-check flex items-center justify-between gap-4 py-1.5 text-xs cursor-pointer">
          <span>Refresh on launch</span>
          <input
            type="checkbox"
            checked={settings.refreshOnLaunch}
            disabled={saving}
            onChange={(event) => void applyPatch({ refreshOnLaunch: event.target.checked })}
          />
        </label>

        <label className="settings-check flex items-center justify-between gap-4 py-1.5 text-xs cursor-pointer">
          <span>Run in the background</span>
          <input
            type="checkbox"
            checked={settings.runInBackground}
            disabled={saving}
            onChange={(event) => void applyPatch({ runInBackground: event.target.checked })}
          />
        </label>

        <label className="settings-check flex items-center justify-between gap-4 py-1.5 text-xs cursor-pointer">
          <span>Minimize to tray</span>
          <input
            type="checkbox"
            checked={settings.minimizeToTray}
            disabled={saving}
            onChange={(event) => void applyPatch({ minimizeToTray: event.target.checked })}
          />
        </label>

        <label className="settings-check flex items-center justify-between gap-4 py-1.5 text-xs cursor-pointer">
          <span>
            <span className="block">Start AI Usage Hub minimized to tray on Windows sign-in</span>
            <span style={{ color: t.textMuted }} className="block text-[11px] mt-0.5">Off by default. Uses a per-user startup entry for this live app and profile. It does not start until you turn it on.</span>
          </span>
          <input
            type="checkbox"
            checked={settings.startAtLogin}
            disabled={saving}
            onChange={(event) => void applyPatch({ startAtLogin: event.target.checked })}
          />
        </label>

        <p style={{ color: t.textMuted }} className="text-[11px] pt-2 border-t leading-relaxed" >
          {SETTINGS_PAUSE_NOTE}
        </p>
      </Section>

      <Section
        id="settings-manual-rates"
        title="Manual model rates"
        subtitle="Saved per-million-token overrides. Unpriced rows in Cost & Pricing use Set manual rate."
        isDark={isDark}
      >
        {settings.manualModelPrices && Object.keys(settings.manualModelPrices).length > 0 ? (
          <div className="space-y-2">
            {Object.entries(settings.manualModelPrices).map(([model, rate]) => (
              <div key={model} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <ProvenanceBadge status="manual" label="Manual" isDark={isDark} compact />
                  <span className="font-mono">{model}</span>
                  <span style={{ color: t.textMuted }} className="font-mono">{rate.inputUsdPer1M}/{rate.cacheReadUsdPer1M}/{rate.outputUsdPer1M} USD per 1M</span>
                </div>
                <button type="button" disabled={saving} onClick={() => void applyPatch({ manualModelPrices: { [model]: null } })} style={{ color: t.danger }} className="text-[11px]">Remove</button>
              </div>
            ))}
          </div>
        ) : (
          <p style={{ color: t.textMuted }} className="text-[11px] leading-relaxed">
            No manual rates yet. Use Set manual rate on an unpriced model in Cost &amp; Pricing. A saved rate stays labeled Manual and is not a public catalog price.
          </p>
        )}
      </Section>

      <Section
        id="settings-kiro-credit-estimate"
        title="Kiro credit estimate"
        subtitle="Off by default. Kiro records credits, not tokens; an estimate is always labeled and never changes token-measured totals."
        isDark={isDark}
      >
        <label className="settings-check flex items-center justify-between gap-4 py-1 text-xs cursor-pointer">
          <span>
            <span className="block">Estimate API-equivalent USD from Kiro credits</span>
            <span style={{ color: t.textMuted }} className="block text-[10.5px] mt-0.5">Shown in Overview, Models, Cost and the inspector as "Est. from Kiro credits".</span>
          </span>
          <input
            type="checkbox"
            checked={kiroEstimation.enabled}
            disabled={saving}
            onChange={(event) => void applyPatch({ kiroCreditEstimation: { enabled: event.target.checked } })}
          />
        </label>

        <div className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs">
          <span>Estimation mode</span>
          <SegmentedControl<KiroCreditEstimationMode>
            isDark={isDark}
            value={kiroEstimation.mode}
            onChange={(mode) => void applyPatch({ kiroCreditEstimation: { mode } })}
            options={[
              { id: 'cache_calibrated', label: 'Cache-calibrated' },
              { id: 'usd_per_credit', label: 'Flat $/credit' },
            ]}
          />
        </div>

        <div className="py-2 border-t" style={{ borderColor: t.borderSubtle }}>
          <div className="flex items-center justify-between mb-1.5 text-xs">
            <span>Cache hit rate (Claude Opus and Sonnet)</span>
            <span style={{ color: t.accentText }} className="font-mono font-semibold">
              {Math.round(kiroEstimation.cacheHitRate * 100)}%
            </span>
          </div>
          <input
            type="range"
            aria-label="Kiro cache hit rate"
            min={0}
            max={Math.round(KIRO_CACHE_HIT_RATE_MAX * 100)}
            step={1}
            value={Math.round(kiroEstimation.cacheHitRate * 100)}
            disabled={saving || kiroEstimation.mode !== 'cache_calibrated'}
            onChange={(e) => void applyPatch({ kiroCreditEstimation: { cacheHitRate: Number(e.target.value) / 100 } })}
            style={{ accentColor: t.accent }}
            className="w-full cursor-pointer"
          />
          <p style={{ color: t.textMuted }} className="text-[10.5px] mt-1 leading-relaxed">
            Scales the per-credit rate by pinned Anthropic API rates at this cache hit rate and {KIRO_CODING_INPUT_PER_OUTPUT}:1 input:output tokens. Other models use the flat rate.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-2 border-t text-xs" style={{ borderColor: t.borderSubtle }}>
          <input
            type="text"
            aria-label="USD per Kiro credit"
            value={kiroRateDraft}
            onChange={(e) => setKiroRateDraft(e.target.value)}
            placeholder="USD per credit (e.g. 0.04)"
            style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
            className="settings-input flex-1 min-w-[150px] px-2.5 py-1 text-xs font-mono rounded-[4px] border"
          />
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              const parsed = Number(kiroRateDraft.trim());
              if (kiroRateDraft.trim() !== '' && isValidKiroUsdPerCredit(parsed)) {
                void applyPatch({ kiroCreditEstimation: { usdPerCredit: parsed } });
              } else {
                setStatusError(`USD per Kiro credit must be between 0 and ${KIRO_USD_PER_CREDIT_MAX}.`);
              }
            }}
            style={{ backgroundColor: t.accent, color: t.onAccent }}
            className="px-2.5 py-1 text-[11px] rounded-[4px]"
          >
            Set USD per credit
          </button>
          {KIRO_RATE_PRESETS.map((preset) => (
            <button
              key={preset.usdPerCredit}
              type="button"
              disabled={saving}
              onClick={() => {
                setKiroRateDraft(String(preset.usdPerCredit));
                void applyPatch({ kiroCreditEstimation: { usdPerCredit: preset.usdPerCredit } });
              }}
              style={{ borderColor: t.border, color: t.textSecondary }}
              className="px-2 py-1 text-[11px] rounded-[4px] border"
            >
              {preset.label}
            </button>
          ))}
        </div>
      </Section>

      <Section
        id="settings-credentials"        title="Credentials"
        subtitle="Encrypted local vault status without exposing stored secrets"
        isDark={isDark}
      >
        <p style={{ color: t.textMuted }} className="text-[11px] leading-relaxed">
          {SETTINGS_CREDENTIAL_NOTE}
        </p>
        <div className="space-y-2">
          {integrationCredentials.map(({ integration, credential }) => {
            const name: DesktopCredentialName = credential.name;
            const status = credentialByName.get(name);
            const source: CredentialStatus['source'] = status?.source ?? 'missing';
            return (
              <div
                key={name}
                style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                className="p-3 rounded-[5px] border flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div>
                  <div className="font-medium">{integration.name}</div>
                  <div style={{ color: t.textMuted }} className="text-[10.5px] font-mono">
                    {credential.label} ·{' '}
                    <span className={`badge-${source}`}>{CREDENTIAL_SOURCE_LABELS[source]}</span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void window.aiUsageHub.openCredentialWindow(name)}
                    style={{ backgroundColor: t.accent, color: t.onAccent }}
                    className="px-2.5 py-1 text-[11px] rounded-[4px] hover:opacity-90"
                  >
                    Manage securely
                  </button>
                  {status?.configured && (
                    <button
                      type="button"
                      onClick={() =>
                        void window.aiUsageHub.clearCredential(name).then(() => loadSettingsState())
                      }
                      style={{ borderColor: t.border, color: t.textSecondary }}
                      className="px-2.5 py-1 text-[11px] rounded-[4px] border surface-interactive"
                    >
                      Clear local/session value
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </Section>

      <Section
        id="settings-alerts"
        title="Alerts"
        subtitle="Collection failure notifications, subscription utilization thresholds and native-unit balance guards"
        isDark={isDark}
      >
        <label className="settings-check flex items-center justify-between gap-4 py-1 text-xs cursor-pointer">
          <span>Collection failure notifications</span>
          <input
            type="checkbox"
            checked={settings.alerts.collectionFailure}
            disabled={saving}
            onChange={(event) => void applyPatch({ alerts: { collectionFailure: event.target.checked } })}
          />
        </label>

        <label className="settings-check flex items-center justify-between gap-4 py-1 text-xs cursor-pointer">
          <span>Low balance notifications</span>
          <input
            type="checkbox"
            checked={settings.alerts.lowBalance}
            disabled={saving}
            onChange={(event) => void applyPatch({ alerts: { lowBalance: event.target.checked } })}
          />
        </label>

        <div className="py-2 border-t" style={{ borderColor: t.borderSubtle }}>
          <div className="flex items-center justify-between mb-1.5 text-xs">
            <span>Quota Warning Threshold</span>
            <span style={{ color: t.accentText }} className="font-mono font-semibold">
              {settings.quotaAlertThreshold}%
            </span>
          </div>
          <input
            type="range"
            min={50}
            max={95}
            step={5}
            value={settings.quotaAlertThreshold}
            onChange={(e) => void applyPatch({ quotaAlertThreshold: Number(e.target.value) })}
            style={{ accentColor: t.accent }}
            className="w-full cursor-pointer"
          />
        </div>

        <label className="settings-check flex items-center justify-between gap-4 py-1 text-xs cursor-pointer">
          <div>
            <div>Include Local Electricity Estimate Preference</div>
            <div style={{ color: t.textMuted }} className="text-[10.5px]">
              Remains unavailable until collectors record hardware wattage telemetry.
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.includeLocalElectricity}
            disabled={saving}
            onChange={(event) => void applyPatch({ includeLocalElectricity: event.target.checked })}
          />
        </label>

        {balances.length === 0 ? (
          <p style={{ color: t.textMuted }} className="text-[11px] pt-2 border-t" >
            {SETTINGS_NO_BALANCE_COPY}
          </p>
        ) : (
          <div className="space-y-2 pt-2 border-t" style={{ borderColor: t.borderSubtle }}>
            {balances.map((balance) => {
              const unitLabel = balance.currency.state === 'known' ? balance.currency.value : 'native unit';
              const draft = thresholdDrafts[balance.naturalKey] ?? '';
              return (
                <div
                  key={balance.naturalKey}
                  style={{ backgroundColor: t.surfaceSubtle, borderColor: t.borderSubtle }}
                  className="p-2.5 rounded-[5px] border space-y-1.5 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-medium">
                      {balance.provider.state === 'known' ? balance.provider.value : balance.sourceId} (native unit: {unitLabel})
                    </span>
                    <span style={{ color: t.textMuted }} className="text-[10.5px]">
                      never converted · never treated as 0
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      aria-label={`Threshold for ${balance.naturalKey}`}
                      value={draft}
                      onChange={(e) =>
                        setThresholdDrafts((prev) => ({ ...prev, [balance.naturalKey]: e.target.value }))
                      }
                      style={{ backgroundColor: t.input, borderColor: t.border, color: t.textPrimary }}
                      className="settings-input flex-1 px-2 py-1 text-xs font-mono rounded-[4px] border"
                      placeholder="Integer threshold"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const valid = sanitizeThreshold(draft);
                        if (valid !== undefined) void applyThreshold(balance.naturalKey, valid);
                      }}
                      style={{ backgroundColor: t.accent, color: t.onAccent }}
                      className="px-2.5 py-1 text-[11px] rounded-[4px]"
                    >
                      Save
                    </button>
                    {settings.alerts.lowBalanceThresholds[balance.naturalKey] !== undefined && (
                      <button
                        type="button"
                        onClick={() => void applyThreshold(balance.naturalKey, null)}
                        style={{ borderColor: t.border, color: t.danger }}
                        className="px-2 py-1 text-[11px] rounded-[4px] border"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section
        id="settings-data"
        title="Data & diagnostics"
        subtitle="Authoritative storage paths, schema version, pricing cache & snapshot export"
        isDark={isDark}
      >
        <div className="settings-facts space-y-2 text-xs font-mono">
          <div className="flex justify-between gap-2">
            <span style={{ color: t.textMuted }}>Application version</span>
            <span>{appInfo !== null ? appInfo.version : '0.1.0'}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span style={{ color: t.textMuted }}>Schema version</span>
            <span>{appInfo !== null ? appInfo.schemaVersion : '—'}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span style={{ color: t.textMuted }}>Time zone</span>
            <span>{resolvedTimeZone}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span style={{ color: t.textMuted }}>Last refresh</span>
            <span>{refresh.finishedAt ? formatSystemStamp(refresh.finishedAt) : '—'}</span>
          </div>
          <div>
            <span style={{ color: t.textMuted }}>Data directory</span>
            <div className="break-all mt-0.5 text-[11px]">{appInfo !== null ? appInfo.dataDir : '—'}</div>
          </div>
          <div>
            <span style={{ color: t.textMuted }}>Database</span>
            <div className="break-all mt-0.5 text-[11px]">{appInfo !== null ? appInfo.databasePath : '—'}</div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-2">
          <button
            type="button"
            onClick={() => void window.aiUsageHub.openDataFolder()}
            style={{ backgroundColor: t.accent, color: t.onAccent }}
            className="px-3 py-1.5 text-xs font-medium rounded-[4px] hover:opacity-90"
          >
            Open data folder
          </button>
          <button
            type="button"
            disabled={!snapshot}
            onClick={handleExportSnapshot}
            style={{ borderColor: t.border, color: t.textPrimary }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[4px] border surface-interactive disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            Export Snapshot JSON
          </button>
          {onRefreshPricing && (
            <button
              type="button"
              onClick={() => void onRefreshPricing()}
              style={{ borderColor: t.border, color: t.textSecondary }}
              className="px-3 py-1.5 text-xs font-medium rounded-[4px] border surface-interactive"
            >
              Update Pricing Catalog
            </button>
          )}
        </div>
        {exportNotice && (
          <div style={{ color: t.positive }} className="text-[11px] font-mono">
            {exportNotice}
          </div>
        )}
        <p style={{ color: t.textMuted }} className="text-[11px] leading-relaxed pt-2 border-t" >
          {SETTINGS_DATA_RETENTION_COPY}
        </p>
      </Section>

      <Section id="settings-about" title="About" isDark={isDark}>
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold">AI Usage Hub — Neon Desktop Edition</span>
          <ProvenanceBadge status="local" label="Local-First" isDark={isDark} compact />
        </div>
        <p style={{ color: t.textSecondary }} className="text-xs leading-relaxed">
          {SETTINGS_ABOUT_COPY}
        </p>
        <p style={{ color: t.textMuted }} className="text-[11px] leading-relaxed">
          Stored secrets stay encrypted in the data directory vault, are entered only via an isolated window, and are never shown or logged.
        </p>
      </Section>
    </div>
  );
};
