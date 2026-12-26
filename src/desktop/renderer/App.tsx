import { Component, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import {
  AlertCircle,
  Cpu,
  CreditCard,
  Eye,
  EyeOff,
  FolderGit2,
  Gauge,
  KeyRound,
  Layers,
  LayoutDashboard,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings,
  Sun,
  Wallet,
  X,
} from 'lucide-react';
import type {
  ApiAccountStatus,
  ChatGptActivitySummary,
  CreateApiAccountInput,
  DashboardSnapshot,
  DesktopAppInfo,
  DesktopSettingsPatch,
  DesktopSettingsV1,
  DisplayDensity,
  ExchangeRateSnapshot,
  ManualModelPriceOverride,
  ModelPricingSnapshot,
  RefreshState,
  SubscriptionLedgerState,
  SubscriptionProfileInput,
  SubscriptionReadingInput,
  SubscriptionSnapshot,
  T3CodeGrokActivity,
} from '../shared/protocol.ts';
import { defaultDesktopSettings } from '../shared/protocol.ts';
import { formatSystemStamp, localDayResetLabel, refreshActionDisabled } from '../shared/common.ts';
import {
  DEFAULT_GLOBAL_FILTERS,
  buildNeonViewModel,
  isWorkspaceFilterEmpty,
} from '../shared/neon-adapter.ts';
import type { NeonGlobalFilters, WorkspaceId } from '../shared/neon-adapter.ts';
import { advanceLocalDay, presetRange, validateCustomRange, MAX_CUSTOM_RANGE_DAYS } from '../shared/ranges.ts';
import type { LiveSubscriptionMutations } from '../shared/subscription-ledger-types.ts';
import type { DashboardRange, RangePresetId } from '../shared/ranges.ts';
import { BrandMark, EmptyWorkspaceState, LoadingSkeleton, ProvenanceBadge, SegmentedControl } from './neon/primitives.tsx';
import { getDensity, getTheme } from './neon/theme.ts';
import { CommandPalette } from './neon/CommandPalette.tsx';
import type { NavItemDescriptor, PaletteEntry } from './neon/CommandPalette.tsx';
import { LiveMonitor, useCommandCenterPrefs } from './neon/CommandCenterPanels.tsx';
import { AppearanceProvider } from './appearance.tsx';
import {
  applyFocus,
  applyPreset,
  buildCommandIndex,
  catalogPresets,
  focusGroups,
  precedingRange,
} from '../shared/command-center.ts';
import type { FocusScope, ObservedDay } from '../shared/command-center.ts';
import { InspectorDrawer } from './neon/InspectorDrawer.tsx';
import type { InspectedItem } from './neon/InspectorDrawer.tsx';
import { OverviewWorkspace, LocalDaySummary } from './workspaces/OverviewWorkspace.tsx';
import { UsageWorkspace } from './workspaces/UsageWorkspace.tsx';
import { PerformanceWorkspace } from './workspaces/PerformanceWorkspace.tsx';
import { ModelsWorkspace } from './workspaces/ModelsWorkspace.tsx';
import { ProvidersWorkspace } from './workspaces/ProvidersWorkspace.tsx';
import { ProjectsWorkspace } from './workspaces/ProjectsWorkspace.tsx';
import { CostWorkspace } from './workspaces/CostWorkspace.tsx';
import { SubscriptionsWorkspace } from './workspaces/SubscriptionsWorkspace.tsx';
import { AccountsWorkspace } from './workspaces/AccountsWorkspace.tsx';
import { CollectorsWorkspace } from './workspaces/CollectorsWorkspace.tsx';
import { previewCollectorScope } from '../shared/preview-health.ts';
import { SettingsPage } from './pages/SettingsPage.tsx';

const FALLBACK_SETTINGS: DesktopSettingsV1 = {
  ...defaultDesktopSettings({ offline: false }),
  theme: 'dark',
};

interface NavEntry extends NavItemDescriptor {
  readonly icon: typeof LayoutDashboard;
}

const NAV_ITEMS: readonly NavEntry[] = [
  { id: 'overview', label: 'Overview', group: 'Command Center', icon: LayoutDashboard },
  { id: 'usage', label: 'Usage & Tokens', group: 'Analytics', icon: Layers },
  { id: 'performance', label: 'Performance', group: 'Analytics', icon: Gauge },
  { id: 'models', label: 'Models & Reasoning Effort', group: 'Analytics', icon: Cpu },
  { id: 'projects', label: 'Projects & Agents', group: 'Analytics', icon: FolderGit2 },
  { id: 'cost', label: 'Cost & Pricing', group: 'Finance', icon: Wallet },
  { id: 'subscriptions', label: 'Subscriptions & ROI', group: 'Finance', icon: CreditCard },
  { id: 'providers', label: 'Providers', group: 'Management', icon: Server },
  { id: 'accounts', label: 'Accounts', group: 'Management', icon: KeyRound },
  { id: 'collectors', label: 'Collector Health', group: 'Management', icon: Radio },
  { id: 'settings', label: 'Settings', group: 'Management', icon: Settings },
];

const RANGE_OPTIONS: ReadonlyArray<{ readonly id: RangePresetId; readonly label: string; readonly title?: string }> = [
  { id: 'today', label: 'Today', title: 'Local calendar day. Resets at 12:00 AM.' },
  { id: '7d', label: '7D' },
  { id: '30d', label: '30D' },
  { id: '90d', label: '90D' },
  { id: 'custom', label: 'Custom' },
];

const resolveIsDark = (theme: DesktopSettingsV1['theme'], systemDark: boolean): boolean => {
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return systemDark;
};

interface ErrorBoundaryState {
  readonly hasError: boolean;
  readonly errorMsg: string;
}

class ErrorBoundary extends Component<{ readonly children: ReactNode }, ErrorBoundaryState> {
  constructor(props: { readonly children: ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMsg: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, errorMsg: error?.message || 'Unexpected rendering error' };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {}

  override render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#121316] text-[#E7E5DF] flex items-center justify-center p-6">
          <div className="max-w-md border border-[#D16C6C]/40 bg-[#1B1D22] rounded-[6px] p-5 space-y-3">
            <div className="flex items-center gap-2 text-[#D16C6C] font-semibold text-sm">
              <AlertCircle className="w-4 h-4" />
              AI Usage Hub Encountered an Error
            </div>
            <p className="text-xs text-[#A8A59E] font-mono">{this.state.errorMsg}</p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, errorMsg: '' })}
              className="px-3.5 py-1.5 text-xs bg-[#52A898] text-[#FAF9F5] rounded-[4px]"
            >
              Reload Workspace
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

interface FixtureShellProps {
  readonly nativeLive?: boolean;
  readonly liveSubscriptionMutations?: LiveSubscriptionMutations;
  readonly fixtureRange?: DashboardRange;
  readonly onFixtureCommit?: (snapshot: DashboardSnapshot) => void;
}

type RequestedRange = DashboardRange;

function HubShell({ nativeLive = false, liveSubscriptionMutations, fixtureRange, onFixtureCommit }: FixtureShellProps) {
  const [activeView, setActiveView] = useState<WorkspaceId>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [inspectedItem, setInspectedItem] = useState<InspectedItem | null>(null);
  const [prefs, setPrefs, prefsRecovered] = useCommandCenterPrefs();
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [focus, setFocus] = useState<FocusScope | null>(null);
  const focusRestore = useRef<NeonGlobalFilters | null>(null);
  const [presetNotice, setPresetNotice] = useState<string | null>(null);
  const [comparisonDays, setComparisonDays] = useState<readonly ObservedDay[] | null>(null);
  const [comparisonStatus, setComparisonStatus] = useState<'idle' | 'loading' | 'unavailable' | 'ready'>('idle');

  const [preset, setPreset] = useState<RangePresetId>(fixtureRange ? 'custom' : 'today');
  const [range, setRange] = useState<DashboardRange>(() => fixtureRange ?? presetRange('today', new Date()));
  const [customOpen, setCustomOpen] = useState(false);
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [customError, setCustomError] = useState('');
  const [filters, setFilters] = useState<NeonGlobalFilters>(DEFAULT_GLOBAL_FILTERS);
  // One authoritative requested range; background refresh must never use the mount-time range.
  const requestedRange = useRef<RequestedRange>(range);
  const presetRef = useRef(preset);
  presetRef.current = preset;
  const rangeLoadPending = useRef(false);
  const loadSequence = useRef(0);
  const extrasSequence = useRef(0);
  const refreshIdentity = useRef<string | null>(null);
  const initialized = useRef(false);

  const [settings, setSettings] = useState<DesktopSettingsV1>(FALLBACK_SETTINGS);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : true,
  );
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [refresh, setRefresh] = useState<RefreshState>({ status: 'idle' });
  const [appInfo, setAppInfo] = useState<DesktopAppInfo | null>(null);
  const timeZoneRef = useRef(appInfo?.timeZone);
  timeZoneRef.current = appInfo?.timeZone;
  const [credentials, setCredentials] = useState<readonly DesktopAppInfo[] | readonly unknown[]>([]);
  const [credStatuses, setCredStatuses] = useState<Awaited<ReturnType<typeof window.aiUsageHub.getCredentialStatuses>>>([]);
  const [apiAccounts, setApiAccounts] = useState<readonly ApiAccountStatus[]>([]);
  const [subLedger, setSubLedger] = useState<SubscriptionLedgerState | null>(null);
  const ledgerMutationRevision = useRef(0);
  const publishLiveLedger = (state: SubscriptionLedgerState) => {
    ++ledgerMutationRevision.current;
    setSubLedger(state);
  };
  const [legacySubs, setLegacySubs] = useState<readonly SubscriptionSnapshot[]>([]);
  const [modelPricing, setModelPricing] = useState<ModelPricingSnapshot | null>(null);
  const [exchangeRate, setExchangeRate] = useState<ExchangeRateSnapshot | null>(null);
  const [chatGptActivity, setChatGptActivity] = useState<ChatGptActivitySummary | null>(null);
  const [t3CodeGrok, setT3CodeGrok] = useState<T3CodeGrokActivity | null>(null);
  const [desktopCapabilitiesAvailable, setDesktopCapabilitiesAvailable] = useState(true);
  const [busy, setBusy] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  void credentials;

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const loadDesktopExtras = useCallback(async () => {
    const sequence = ++extrasSequence.current;
    const ledgerRevision = ledgerMutationRevision.current;
    const settle = async <T,>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
      try {
        return { ok: true, value: await fn() };
      } catch {
        return { ok: false };
      }
    };
    const [credsRes, accountsRes, subRes, legacyRes, pricingRes, fxRes, chatRes, grokRes] = await Promise.all([
      settle(() => window.aiUsageHub.getCredentialStatuses()),
      settle(() => window.aiUsageHub.listApiAccounts()),
      settle(() => window.aiUsageHub.getSubscriptionLedger()),
      settle(() => window.aiUsageHub.getSubscriptionSnapshots()),
      settle(() => window.aiUsageHub.getModelPricing()),
      settle(() => window.aiUsageHub.getExchangeRate()),
      settle(() => window.aiUsageHub.getChatGptActivity()),
      settle(() => window.aiUsageHub.getT3CodeGrokActivity()),
    ]);
    if (sequence !== extrasSequence.current) return;
    if (credsRes.ok) {
      setCredStatuses(credsRes.value);
      setCredentials(credsRes.value);
    }
    if (accountsRes.ok) setApiAccounts(accountsRes.value);
    if (subRes.ok && ledgerRevision === ledgerMutationRevision.current) setSubLedger(subRes.value);
    if (legacyRes.ok) setLegacySubs(legacyRes.value);
    if (pricingRes.ok) setModelPricing(pricingRes.value);
    if (fxRes.ok) setExchangeRate(fxRes.value);
    if (chatRes.ok) setChatGptActivity(chatRes.value);
    if (grokRes.ok) setT3CodeGrok(grokRes.value);
    setDesktopCapabilitiesAvailable(accountsRes.ok && subRes.ok);
  }, []);

  const load = useCallback(async (targetRange: RequestedRange) => {
    const sequence = ++loadSequence.current;
    const resolved = presetRef.current === 'today' && !fixtureRange && targetRange.from === targetRange.to
      ? (advanceLocalDay(targetRange, new Date(), timeZoneRef.current) ?? targetRange)
      : targetRange;
    if (resolved !== targetRange) requestedRange.current = resolved;
    rangeLoadPending.current = true;
    setBusy(true);
    try {
      const [nextSnapshot, nextRefresh] = await Promise.all([
        window.aiUsageHub.getSnapshot({ from: resolved.from, to: resolved.to }),
        window.aiUsageHub.getRefreshState(),
      ]);
      if (sequence !== loadSequence.current) return;
      const { rolling24h, range: responseRange } = nextSnapshot.metadata;
      const { from, to } = responseRange;
      if (rolling24h !== undefined || from !== resolved.from || to !== resolved.to) throw new Error('Snapshot range did not match the request.');
      setSnapshot(nextSnapshot);
      setRange(resolved);
      setRefresh(nextRefresh);
      setErrorMsg(null);
    } catch (error) {
      if (sequence === loadSequence.current) setErrorMsg(error instanceof Error ? error.message : 'Unable to load usage snapshot.');
    } finally {
      if (sequence === loadSequence.current) {
        rangeLoadPending.current = false;
        setBusy(false);
      }
    }
  }, [fixtureRange]);

  // Effect runs only after a committed React tree, not when a read or render
  // was merely scheduled. If a newer read failed, do not acknowledge the old
  // fallback tree as a new success.
  useEffect(() => {
    if (snapshot && !busy && !errorMsg) onFixtureCommit?.(snapshot);
  }, [snapshot, busy, errorMsg, onFixtureCommit]);

  // Both manual refresh and the event subscription receive the same completion.
  // Fetch the new snapshot once, not twice.
  const reloadCompletedRefresh = useCallback(async (state: RefreshState) => {
    if (state.status !== 'ok' || !initialized.current) return;
    const key = state.finishedAt ? JSON.stringify([state.startedAt, state.finishedAt]) : null;
    if (key !== null && refreshIdentity.current === key) return;
    refreshIdentity.current = key;
    await Promise.all([load(requestedRange.current), loadDesktopExtras()]);
  }, [load, loadDesktopExtras]);

  useEffect(() => {
    let active = true;
    const init = async () => {
      try {
        const [loadedInfo, loadedSettings] = await Promise.all([
          window.aiUsageHub.getAppInfo(),
          window.aiUsageHub.getSettings(),
        ]);
        if (!active) return;
        setAppInfo(loadedInfo);
        setSettings(loadedSettings);
        const initialRange = fixtureRange ?? presetRange('today', new Date(), loadedInfo.timeZone);
        requestedRange.current = initialRange;
        setRange(initialRange);
        initialized.current = true;
        await Promise.all([load(initialRange), loadDesktopExtras()]);
      } catch (error) {
        if (!active) return;
        setErrorMsg(error instanceof Error ? error.message : 'Unable to initialize desktop bridge.');
        setBusy(false);
      }
    };
    void init();

    const unsubscribe = window.aiUsageHub.subscribeRefreshState((nextState) => {
      if (!active) return;
      setRefresh(nextState);
      void reloadCompletedRefresh(nextState);
    });
    return () => {
      active = false;
      initialized.current = false;
      ++loadSequence.current;
      ++extrasSequence.current;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    // Advance Today after local midnight even when background collection is off.
    // This only rereads the local snapshot; it never starts a collection.
    if (fixtureRange || preset !== 'today') return;
    const reread = () => {
      const requested = requestedRange.current;
      if (rangeLoadPending.current || document.visibilityState !== 'visible') return;
      if (!advanceLocalDay(requested, new Date(), timeZoneRef.current)) return;
      void load(requested);
    };
    const timer = window.setInterval(reread, 60_000);
    document.addEventListener('visibilitychange', reread);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', reread);
    };
  }, [fixtureRange, load, preset]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((o) => !o);
      } else if (e.key === 'Escape') {
        setCmdOpen(false);
        setInspectedItem(null);
        setMonitorOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const patchSettings = useCallback(async (patch: DesktopSettingsPatch) => {
    try {
      const next = await window.aiUsageHub.updateSettings(patch);
      setSettings(next);
    } catch {
      // keep existing state cleanly if settings update fails
    }
  }, []);

  const handlePresetChange = (nextPreset: RangePresetId) => {
    if (fixtureRange) return;
    if (nextPreset === 'custom') {
      const dates = requestedRange.current;
      setCustomFrom(dates.from);
      setCustomTo(dates.to);
      setCustomError('');
      setCustomOpen(true);
      return;
    }
    setCustomOpen(false);
    setPreset(nextPreset);
    presetRef.current = nextPreset;
    const nextRange = presetRange(nextPreset, new Date(), appInfo?.timeZone);
    requestedRange.current = nextRange;
    void load(nextRange);
  };
  const applyCustomRange = () => {
    const result = validateCustomRange(customFrom, customTo);
    if (!result.ok) { setCustomError(result.message); return; }
    if (result.days > MAX_CUSTOM_RANGE_DAYS) { setCustomError('Select at most 1,000 days.'); return; }
    setPreset('custom');
    presetRef.current = 'custom';
    requestedRange.current = result.range;
    setCustomOpen(false);
    void load(result.range);
  };

  const handleRefreshNow = useCallback(async () => {
    if (refreshActionDisabled({ busy, refreshStatus: refresh.status })) return;
    try {
      const state = await window.aiUsageHub.refreshNow();
      setRefresh(state);
      await reloadCompletedRefresh(state);
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : 'Refresh failed.');
    }
  }, [busy, refresh.status, reloadCompletedRefresh]);

  const isDark = resolveIsDark(settings.theme, systemDark);
  const density: DisplayDensity = 'comfortable';
  const sidebarCollapsed = settings.navigationCollapsed;
  const t = getTheme(isDark);
  const d = getDensity(density);

  const vm = useMemo(
    () =>
      buildNeonViewModel({
        snapshot,
        settings,
        range,
        refreshState: refresh,
        credentials: credStatuses,
        apiAccounts,
        subscriptionLedger: subLedger,
        legacySubscriptions: legacySubs,
        modelPricing,
        exchangeRate,
        chatGptActivity,
        t3CodeGrok,
        appInfo,
        desktopCapabilitiesAvailable,
        filters,
      }),
    [
      snapshot,
      settings,
      range,
      refresh,
      credStatuses,
      apiAccounts,
      subLedger,
      legacySubs,
      modelPricing,
      exchangeRate,
      chatGptActivity,
      t3CodeGrok,
      appInfo,
      desktopCapabilitiesAvailable,
      filters,
    ],
  );

  const optionPools = {
    providers: vm.filterOptions.providers,
    accounts: vm.filterOptions.accounts,
    agents: vm.filterOptions.agents,
    models: vm.filterOptions.models,
    projects: vm.filterOptions.projects,
  };
  const visiblePresets = [...catalogPresets(optionPools), ...prefs.customPresets];
  const focusChoices = focusGroups(optionPools);
  const choosePreset = (id: string) => {
    const preset = visiblePresets.find((item) => item.id === id);
    if (!preset) return;
    const result = applyPreset(preset, optionPools);
    if (result.status === 'unavailable') {
      setPresetNotice(`Saved filter is unavailable (${result.missing.join(', ')}). The current view was not broadened.`);
      return;
    }
    setPresetNotice(null);
    setFilters(result.filters);
  };
  const enterFocus = (scope: FocusScope) => {
    if (!focusRestore.current) focusRestore.current = filters;
    setFocus(scope);
    setFilters(applyFocus(scope));
  };
  const exitFocus = () => {
    if (focusRestore.current) setFilters(focusRestore.current);
    focusRestore.current = null;
    setFocus(null);
  };
  const loadComparison = async () => {
    const previous = precedingRange(range);
    if (!previous) {
      setComparisonStatus('unavailable');
      setComparisonDays(null);
      return;
    }
    setComparisonStatus('loading');
    try {
      const snap = await window.aiUsageHub.getSnapshot({ from: previous.from, to: previous.to });
      const compared = buildNeonViewModel({
        snapshot: snap,
        settings,
        range: previous,
        refreshState: refresh,
        credentials: credStatuses,
        apiAccounts,
        subscriptionLedger: subLedger,
        legacySubscriptions: legacySubs,
        modelPricing,
        exchangeRate,
        chatGptActivity,
        t3CodeGrok,
        appInfo,
        desktopCapabilitiesAvailable,
        filters,
      });
      setComparisonDays(compared.dailySeries.map((day) => ({
        day: day.day,
        tokens: day.hasObservation ? day.total : null,
        value: day.hasObservation ? day.estimatedCostUsd : null,
      })));
      setComparisonStatus('ready');
    } catch {
      setComparisonDays(null);
      setComparisonStatus('unavailable');
    }
  };
  const applyDay = (day: string) => {
    if (fixtureRange) return;
    const result = validateCustomRange(day, day);
    if (!result.ok) return;
    setPreset('custom');
    presetRef.current = 'custom';
    requestedRange.current = result.range;
    void load(result.range);
  };
  const commandIndex = buildCommandIndex({
    navigation: NAV_ITEMS.map((item) => ({ id: item.id, label: item.label, group: item.group })),
    models: vm.filterOptions.models,
    providers: vm.filterOptions.providers,
    accounts: vm.filterOptions.accounts,
    presets: visiblePresets,
    ranges: RANGE_OPTIONS.map((item) => ({ id: item.id, label: item.label })),
  });
  const extraEntries: PaletteEntry[] = commandIndex.entries
    .filter((entry) => entry.kind !== 'navigate')
    .map((entry) => ({
      id: entry.id,
      label: entry.label,
      group: entry.group,
      action: () => {
        if (entry.kind === 'range') handlePresetChange(entry.payload as RangePresetId);
        else if (entry.kind === 'filter') choosePreset(entry.payload);
        else if (entry.kind === 'model') setFilters((current) => ({ ...current, model: entry.payload }));
        else if (entry.kind === 'provider') setFilters((current) => ({ ...current, provider: entry.payload }));
        else if (entry.kind === 'account') setFilters((current) => ({ ...current, account: entry.payload }));
        else if (entry.payload === 'settings') setActiveView('settings');
        else if (entry.payload === 'performance') {
          setActiveView('performance');
          setMonitorOpen(true);
        } else if (entry.payload === 'refresh') void handleRefreshNow();
        else if (entry.payload === 'privacy') void patchSettings({ privacyRedaction: !settings.privacyRedaction });
      },
    }));

  const nativePreview = appInfo?.name.includes('read-only preview') ?? false;
  const nativeFixture = onFixtureCommit !== undefined;
  const previewScope = nativePreview ? previewCollectorScope(vm.collectors.items) : null;
  const attentionCount = previewScope ? previewScope.partial + previewScope.failed : vm.collectors.degradedCount;
  const activeNavMeta = NAV_ITEMS.find((n) => n.id === activeView);
  const navGroups: readonly string[] = ['Command Center', 'Analytics', 'Finance', 'Management'];

  const localDaySummary = preset === 'today'
    ? <LocalDaySummary day={range.from} timeZone={appInfo?.timeZone} isDark={isDark} />
    : null;
  const renderWorkspace = () => {
    if (busy && !snapshot) {
      return <LoadingSkeleton isDark={isDark} density={density} />;
    }
    if (errorMsg && !snapshot) {
      return (
        <div
          style={{ backgroundColor: t.dangerSoft, borderColor: `${t.danger}45`, color: t.danger }}
          className="border rounded-[6px] p-5 flex flex-wrap items-center justify-between gap-4 my-6"
        >
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-semibold">Telemetry Bridge Error</h3>
              <p style={{ color: t.textSecondary }} className="text-xs mt-1 font-mono">
                {errorMsg}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void load(requestedRange.current)}
            style={{ backgroundColor: t.danger, color: t.onDanger }}
            className="px-3.5 py-2 text-xs font-medium rounded-[5px]"
          >
            Retry Load
          </button>
        </div>
      );
    }

    if (isWorkspaceFilterEmpty(activeView, vm)) {
      return (
        <>
          {activeView === 'overview' && localDaySummary}
          <EmptyWorkspaceState
            isDark={isDark}
            title="No telemetry matches the active filter slice"
            description="Relax one or more global filters in the top analytical bar to inspect your observed AI consumption."
            onReset={() => setFilters(DEFAULT_GLOBAL_FILTERS)}
          />
        </>
      );
    }

    switch (activeView) {
      case 'overview':
        return (
          <OverviewWorkspace
            vm={vm}
            isDark={isDark}
            density={density}
            quotaAlertThreshold={settings.quotaAlertThreshold}
            rangeSummary={localDaySummary}
            onNavigate={setActiveView}
            onInspect={setInspectedItem}
            comparisonDays={comparisonDays}
            comparisonStatus={comparisonStatus}
            onCompare={() => void loadComparison()}
            layout={prefs.layout}
            onLayout={(layout) => setPrefs({ ...prefs, layout })}
            layoutRecovered={prefsRecovered}
          />
        );
      case 'usage':
        return (
          <UsageWorkspace
            vm={vm}
            snapshot={snapshot}
            chatGptActivity={chatGptActivity}
            t3CodeGrok={t3CodeGrok}
            desktopCapabilitiesAvailable={desktopCapabilitiesAvailable}
            isDark={isDark}
            density={density}
            onInspect={setInspectedItem}
            onSelectDay={applyDay}
            paginationScope={JSON.stringify([vm.range, filters])}
            onImportChatGpt={async (alias) => {
              await window.aiUsageHub.importChatGptExport(alias);
              await loadDesktopExtras();
            }}
          />
        );
      case 'performance':
        return <>{((nativePreview || nativeFixture) || nativeLive) && <div className="flex justify-end"><button type="button" onClick={()=>window.dispatchEvent(new Event('hub:open-live-monitor'))} style={{backgroundColor:t.accent,color:t.onAccent}} className="px-3 py-1.5 text-xs font-medium rounded-[4px]">Open live monitor</button></div>}<PerformanceWorkspace vm={vm} isDark={isDark} density={density} /></>;
      case 'models':
        return (
          <ModelsWorkspace
            vm={vm}
            reasoningConfig={snapshot?.reasoningConfig}
            modelPricing={modelPricing}
            manualPrices={settings.manualModelPrices}
            offline={settings.offline && !nativePreview}
            pricingRefreshAvailable={nativePreview || desktopCapabilitiesAvailable}
            desktopCapabilitiesAvailable={desktopCapabilitiesAvailable}
            isDark={isDark}
            density={density}
            onInspect={setInspectedItem}
            onRefreshPricing={async () => {
              const next = await window.aiUsageHub.refreshModelPricing();
              setModelPricing(next);
            }}
            onSaveManualModelPrice={async (model, override: ManualModelPriceOverride | null) => {
              await patchSettings({ manualModelPrices: { [model]: override } });
            }}
          />
        );
      case 'providers':
        return <ProvidersWorkspace vm={vm} isDark={isDark} density={density} />;
      case 'projects':
        return <ProjectsWorkspace vm={vm} isDark={isDark} density={density} onInspect={setInspectedItem} />;
      case 'cost':
        return <CostWorkspace vm={vm} isDark={isDark} density={density} onInspect={setInspectedItem} onSaveManualModelPrice={async (model, override) => {
          await patchSettings({ manualModelPrices: { [model]: override } });
        }} />;
      case 'subscriptions':
        return (
          <SubscriptionsWorkspace
            vm={vm}
            desktopCapabilitiesAvailable={desktopCapabilitiesAvailable || (nativePreview && subLedger!==null)}
            isDark={isDark}
            density={density}
            onCreateProfile={async (input: SubscriptionProfileInput) => {
              const created = await window.aiUsageHub.createSubscriptionProfile(input);
              await loadDesktopExtras();
              return created;
            }}
            onAddReading={async (input: SubscriptionReadingInput) => {
              await window.aiUsageHub.addSubscriptionReading(input);
              await loadDesktopExtras();
            }}
            {...(nativeLive && liveSubscriptionMutations ? { onUpdateProfile: async (id: string, input: SubscriptionProfileInput) => {
              publishLiveLedger(await liveSubscriptionMutations.updateSubscriptionProfile(id, input));
            }, onDeleteProfile: async (id: string) => {
              publishLiveLedger(await liveSubscriptionMutations.deleteSubscriptionProfile(id));
            }, onUpdateReading: async (id: string, input: SubscriptionReadingInput) => {
              publishLiveLedger(await liveSubscriptionMutations.updateSubscriptionReading(id, input));
            }, onDeleteReading: async (id: string) => {
              publishLiveLedger(await liveSubscriptionMutations.deleteSubscriptionReading(id));
            } } : {})}
          />
        );
      case 'accounts':
        return (
          <AccountsWorkspace
            vm={vm}
            desktopCapabilitiesAvailable={desktopCapabilitiesAvailable}
            fixtureAccounts={nativeFixture}
            localMetadataOnly={nativeLive}
            isDark={isDark}
            density={density}
            onInspect={setInspectedItem}
            onFilterByAccount={(accountKey) => {
              setFilters((f) => ({ ...f, account: accountKey }));
              setActiveView('overview');
            }}
            onCreateApiAccount={async (input: CreateApiAccountInput) => {
              await window.aiUsageHub.createApiAccount(input);
              await loadDesktopExtras();
            }}
            onToggleApiAccount={async (id, enabled) => {
              await window.aiUsageHub.setApiAccountEnabled(id, enabled);
              await loadDesktopExtras();
            }}
            onOpenAccountSecretWindow={async (id) => {
              await window.aiUsageHub.openApiAccountCredentialWindow(id);
              await loadDesktopExtras();
            }}
            onClearAccountSecret={async (id) => {
              await window.aiUsageHub.clearApiAccountCredential(id);
              await loadDesktopExtras();
            }}
            onSyncAccount={async (id) => {
              await window.aiUsageHub.syncApiAccount(id);
              await loadDesktopExtras();
            }}
          />
        );
      case 'collectors':
        return (
          <CollectorsWorkspace
            vm={vm}
            refreshState={refresh}
            busy={busy}
            nativePreview={nativePreview}
            offline={settings.offline}
            isDark={isDark}
            density={density}
            onRefreshNow={() => void handleRefreshNow()}
            onInspect={setInspectedItem}
          />
        );
      case 'settings':
        return (
          <SettingsPage
            snapshot={snapshot}
            appInfo={appInfo}
            refresh={refresh}
            exchangeRate={exchangeRate}
            isDark={isDark}
            onSettingsApplied={setSettings}
            onRefreshPricing={
              desktopCapabilitiesAvailable
                ? async () => {
                    const next = await window.aiUsageHub.refreshModelPricing();
                    setModelPricing(next);
                  }
                : undefined
            }
            onRefreshExchangeRate={
              desktopCapabilitiesAvailable
                ? async () => {
                    const next = await window.aiUsageHub.refreshExchangeRate();
                    setExchangeRate(next);
                  }
                : undefined
            }
          />
        );
    }
  };

  return (
    <AppearanceProvider privacyRedaction={settings.privacyRedaction}>
    <div
      data-theme={isDark ? 'dark' : 'light'}
      data-density={density}
      data-privacy={settings.privacyRedaction ? 'on' : 'off'}
      style={{ backgroundColor: t.canvas, color: t.textPrimary }}
      className="hub-root h-screen w-full flex flex-col overflow-hidden select-none"
    >
      <header style={{ backgroundColor: t.rail, borderColor: t.border }} className="hub-topbar h-11 px-3.5 border-b flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => {
              if (window.innerWidth < 1024) setMobileMenuOpen((o) => !o);
              else void patchSettings({ navigationCollapsed: !sidebarCollapsed });
            }}
            style={{ color: t.textSecondary }}
            className="p-1.5 rounded-[5px] surface-interactive transition-colors"
            title="Toggle Navigation Rail"
          >
            {sidebarCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
          </button>

          <div className="hub-brand flex items-center gap-2">
            <BrandMark accent={t.accent} />
            <span className="text-[13px] font-semibold tracking-[-0.01em] whitespace-nowrap">AI Usage Hub</span>
            <span style={{ color: t.textMuted }} className="hub-build-label hidden sm:inline text-[10.5px] font-mono whitespace-nowrap">
              v{appInfo?.version ?? '0.1.0'}
            </span>
          </div>

          <span style={{ backgroundColor: t.border }} className="hidden md:inline-block h-3.5 w-px mx-0.5" />

          <ProvenanceBadge
            status={nativePreview ? 'local' : settings.offline ? 'unavailable' : 'local'}
            label={nativePreview ? 'Local only' : settings.offline ? 'Offline' : 'Local SQLite'}
            isDark={isDark}
            compact
            title="All usage telemetry stays strictly local in SQLite"
          />
        </div>

        <button
          type="button"
          onClick={() => setCmdOpen(true)}
          style={{ backgroundColor: t.input, borderColor: t.border, color: t.textMuted }}
          className="hub-palette-trigger hidden md:flex items-center justify-between gap-4 min-w-0 px-3 py-1.5 text-[11.5px] rounded-[5px] border surface-interactive"
        >
          <span className="flex items-center gap-2 text-ellipsis-1">
            <Search className="w-3.5 h-3.5 shrink-0" />
            Find a workspace or action
          </span>
          <kbd style={{ borderColor: t.borderSubtle, backgroundColor: t.surface }} className="text-[10px] font-mono px-1.5 py-0.5 rounded-[3px] border shrink-0">
            Ctrl+K
          </kbd>
        </button>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void patchSettings({ currency: settings.currency === 'USD' ? 'INR' : 'USD' })}
            style={{ borderColor: t.border, backgroundColor: t.input, color: t.textSecondary }}
            className="hidden sm:inline-flex items-center px-2 py-1 text-[11px] font-mono rounded-[5px] border surface-interactive"
            title="Toggle USD / INR display currency"
          >
            {settings.currency === 'INR' ? '₹ INR' : '$ USD'}
          </button>

          <button
            type="button"
            onClick={() => void patchSettings({ privacyRedaction: !settings.privacyRedaction })}
            title={settings.privacyRedaction ? 'Disable Privacy Redaction' : 'Enable Privacy Redaction'}
            aria-pressed={settings.privacyRedaction}
            style={{
              borderColor: settings.privacyRedaction ? t.accent : t.border,
              backgroundColor: settings.privacyRedaction ? t.accentSoft : t.input,
              color: settings.privacyRedaction ? t.accentText : t.textSecondary,
            }}
            className="p-1.5 rounded-[5px] border transition-colors surface-interactive"
          >
            {settings.privacyRedaction ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            disabled={refreshActionDisabled({ busy, refreshStatus: refresh.status })}
            onClick={() => void handleRefreshNow()}
            title={appInfo?.name.includes("read-only preview") ? "Refresh local read-only snapshot" : "Synchronize All Collectors"}
            style={{ borderColor: t.border, backgroundColor: t.input, color: t.textSecondary }}
            className="p-1.5 rounded-[5px] border transition-colors surface-interactive disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refresh.status === 'running' ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            onClick={() => void patchSettings({ theme: isDark ? 'light' : 'dark' })}
            title={`Switch to ${isDark ? 'Atelier Light' : 'Nocturne Dark'} Theme`}
            style={{ borderColor: t.border, backgroundColor: t.input, color: t.textSecondary }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono rounded-[5px] border transition-colors surface-interactive"
          >
            {isDark ? <Sun className="w-3.5 h-3.5" style={{ color: t.warning }} /> : <Moon className="w-3.5 h-3.5" style={{ color: t.accent }} />}
            <span className="hidden sm:inline">{t.name}</span>
          </button>
        </div>
      </header>

      <div className="flex-1 flex min-h-0 relative">
        {mobileMenuOpen && <div className="fixed inset-0 z-30 bg-black/45 lg:hidden" onClick={() => setMobileMenuOpen(false)} />}

        <aside
          style={{ backgroundColor: t.rail, borderColor: t.border }}
          className={`hub-rail ${sidebarCollapsed ? 'hub-rail-collapsed' : ''} ${mobileMenuOpen ? 'translate-x-0 visible' : '-translate-x-full invisible lg:translate-x-0 lg:visible'} fixed lg:static inset-y-11 left-0 z-40 ${
            sidebarCollapsed ? 'lg:w-[58px]' : d.railWidth
          } border-r flex flex-col justify-between transition-[width,translate] duration-150 motion-reduce:transition-none shrink-0 overflow-y-auto`}
        >
          <nav aria-label="Workspaces" className={d.isAnalyst ? 'p-2 space-y-3' : 'p-2.5 space-y-4'}>
            {navGroups.map((group) => {
              const items = NAV_ITEMS.filter((n) => n.group === group);
              return (
                <div key={group}>
                  {!sidebarCollapsed && (
                    <div style={{ color: t.textMuted }} className="px-2.5 pb-1.5 text-[10px] font-mono font-medium uppercase tracking-[0.09em]">
                      {group}
                    </div>
                  )}
                  <div className="space-y-0.5">
                    {items.map((item) => {
                      const Icon = item.icon;
                      const isActive = activeView === item.id;
                      const showBadge = item.id === 'collectors' && attentionCount > 0;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            setActiveView(item.id);
                            setMobileMenuOpen(false);
                          }}
                          title={sidebarCollapsed ? item.label : undefined}
                          aria-label={item.label}
                          aria-current={isActive ? 'page' : undefined}
                          style={{
                            backgroundColor: isActive ? t.surface : 'transparent',
                            color: isActive ? t.textPrimary : t.textSecondary,
                            borderColor: isActive ? t.borderSubtle : 'transparent',
                          }}
                          className={`relative w-full flex items-center justify-between gap-2 ${d.navItemPad} rounded-[5px] border font-medium transition-colors ${
                            isActive ? '' : 'surface-interactive'
                          }`}
                        >
                          {isActive && <span style={{ backgroundColor: t.accent }} className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r-full" />}
                          <span className="flex items-center gap-2.5 min-w-0">
                            <Icon className="w-[15px] h-[15px] shrink-0" strokeWidth={isActive ? 2 : 1.7} style={{ color: isActive ? t.accent : t.textMuted }} />
                            {!sidebarCollapsed && <span className="text-ellipsis-1">{item.label}</span>}
                          </span>
                          {!sidebarCollapsed && showBadge && (
                            <span style={{ backgroundColor: t.danger, color: t.onDanger }} className="w-4 h-4 rounded-full text-[9.5px] font-mono font-semibold flex items-center justify-center shrink-0">
                              {attentionCount}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </nav>

          {!sidebarCollapsed && (
            <div style={{ backgroundColor: t.surface, borderColor: t.borderSubtle }} className="p-3 m-2.5 rounded-[5px] border text-[10.5px] font-mono space-y-1.5">
              <div className="flex items-center justify-between">
                <span style={{ color: t.textMuted }}>LOCAL ENGINE</span>
                <span style={{ color: t.positive }} className="flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: t.positive }} />
                  SQLITE v{appInfo?.schemaVersion ?? 8}
                </span>
              </div>
              <div style={{ color: t.textSecondary }} className="flex justify-between">
                <span>Window</span>
                <span>
                  {preset === 'today' ? localDayResetLabel(range.from, appInfo?.timeZone) : `${range.from}..${range.to.slice(5)}`}
                </span>
              </div>
              <div style={{ color: t.textSecondary }} className="flex justify-between">
                <span>Runtime Mode</span>
                <span>{appInfo?.name.includes('read-only preview') ? 'NATIVE PREVIEW' : desktopCapabilitiesAvailable ? 'DESKTOP' : 'LOCAL WEB'}</span>
              </div>
            </div>
          )}
        </aside>

        <div className="hub-content flex-1 flex flex-col min-w-0 min-h-0">
          <div style={{ backgroundColor: t.surface, borderColor: t.border }} className={`hub-workspace-bar ${d.isAnalyst ? 'px-4 py-1.5' : 'px-6 py-2.5'} border-b shrink-0`}>
            <div className="hub-workspace-line flex flex-wrap items-center justify-between gap-y-2 gap-x-4">
              <h1 style={{ color: t.textPrimary }} className="min-w-0 text-[13.5px] font-semibold tracking-[-0.01em]">
                {activeNavMeta?.label}
              </h1>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span className="hub-freshness text-[11px]" role="status" style={{ color: refresh.status === 'error' ? t.danger : t.textSecondary }}>
                  <span aria-hidden="true" className="hub-freshness-dot" style={{ backgroundColor: refresh.status === 'ok' ? t.positive : refresh.status === 'running' ? t.accent : refresh.status === 'error' ? t.danger : t.textMuted }} />
                  {refresh.status === 'running' ? 'Refreshing…' : refresh.status === 'error' ? 'Refresh failed' : refresh.status === 'ok' ? 'Refreshed' : 'No refresh recorded'}
                  {refresh.status === 'ok' && refresh.finishedAt && <time dateTime={refresh.finishedAt}> · {formatSystemStamp(refresh.finishedAt)}</time>}
                </span>
                {fixtureRange ? <span className="text-[11px]">Synthetic fixture</span> : <SegmentedControl label="Reporting range" isDark={isDark} size="xs" value={preset} onChange={handlePresetChange} options={RANGE_OPTIONS} />}
                {preset === 'custom' && <span className="text-[11px] font-mono whitespace-nowrap" style={{color:t.textSecondary}}>{range.from} – {range.to}</span>}
              </div>
            </div>

            <div className="hub-filter-line flex flex-wrap items-center gap-2 mt-2">

              <select
                value={filters.provider}
                onChange={(e) => setFilters((f) => ({ ...f, provider: e.target.value }))}
                aria-label="Filter by provider"
                className="hub-select px-2.5 py-1 text-[11px] rounded-[4px] border max-w-[140px]"
              >
                <option value="all">All Providers</option>
                {vm.filterOptions.providers.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>

              <select
                value={filters.account}
                onChange={(e) => setFilters((f) => ({ ...f, account: e.target.value }))}
                aria-label="Filter by account"
                className="hub-select px-2.5 py-1 text-[11px] rounded-[4px] border max-w-[155px]"
              >
                <option value="all">All Accounts ({vm.filterOptions.accounts.length})</option>
                {vm.filterOptions.accounts.map((acc) => (
                  <option key={acc.value} value={acc.value}>
                    {acc.label}
                  </option>
                ))}
              </select>

              <select
                value={filters.agent}
                onChange={(e) => setFilters((f) => ({ ...f, agent: e.target.value }))}
                aria-label="Filter by agent"
                className="hub-select px-2.5 py-1 text-[11px] rounded-[4px] border max-w-[140px]"
              >
                <option value="all">All Agents</option>
                {vm.filterOptions.agents.map((a) => (
                  <option key={a.value} value={a.value}>
                    {a.label}
                  </option>
                ))}
              </select>

              <select
                value={filters.model}
                onChange={(e) => setFilters((f) => ({ ...f, model: e.target.value }))}
                aria-label="Filter by model"
                className="hub-select px-2.5 py-1 text-[11px] rounded-[4px] border max-w-[155px]"
              >
                <option value="all">All Models</option>
                {vm.filterOptions.models.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>

              <select
                value={filters.project}
                onChange={(e) => setFilters((f) => ({ ...f, project: e.target.value }))}
                aria-label="Filter by project"
                className="hub-select px-2.5 py-1 text-[11px] rounded-[4px] border max-w-[155px]"
              >
                <option value="all">All Projects ({vm.filterOptions.projects.length})</option>
                {vm.filterOptions.projects.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
              <select aria-label="Saved filters" className="hub-select px-2.5 py-1 text-[11px] rounded-[4px] border max-w-[150px]" value="" onChange={(event) => { if (event.target.value) choosePreset(event.target.value); }}>
                <option value="">Saved filters</option>
                {visiblePresets.map((presetItem) => <option key={presetItem.id} value={presetItem.id}>{presetItem.name}</option>)}
              </select>
              <button type="button" className="hub-action text-[11px] px-2 py-1 border rounded" onClick={() => setMonitorOpen(true)}>Monitor</button>
              {focus ? (
                <span className="flex items-center gap-1">
                  <span
                    className="text-[11px] px-2 py-1 border rounded"
                    style={{ borderColor: t.accent, color: t.accentText, backgroundColor: t.accentSoft }}
                    title="Focus mode may hide unrelated usage; Exit focus restores the previous slice."
                  >
                    Focus: {focus.kind} · {vm.filterOptions[focus.kind === 'agent' ? 'agents' : focus.kind === 'model' ? 'models' : focus.kind === 'account' ? 'accounts' : 'providers'].find((option) => option.value === focus.value)?.label ?? focus.value}
                  </span>
                  <button type="button" className="text-[11px] px-2 py-1 border rounded" onClick={exitFocus}>Exit focus</button>
                </span>
              ) : focusChoices.length > 0 ? (
                <select
                  aria-label="Focus on an agent, model, account or provider"
                  className="hub-select px-2.5 py-1 text-[11px] rounded-[4px] border max-w-[170px]"
                  value=""
                  onChange={(event) => {
                    const raw = event.target.value;
                    const cut = raw.indexOf(':');
                    if (cut <= 0) return;
                    const kind = raw.slice(0, cut);
                    const value = raw.slice(cut + 1);
                    if ((kind === 'agent' || kind === 'model' || kind === 'account' || kind === 'provider') && value) {
                      enterFocus({ kind, value });
                    }
                    event.target.value = '';
                  }}
                >
                  <option value="">Focus…</option>
                  {focusChoices.map((group) => (
                    <optgroup key={group.kind} label={group.label}>
                      {group.options.map((option) => (
                        <option key={`${group.kind}:${option.value}`} value={`${group.kind}:${option.value}`}>{option.label}</option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              ) : null}
              {presetNotice ? <span role="status" className="text-[11px]">{presetNotice}</span> : null}

              <div className="relative">
                <Search className="w-3 h-3 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: t.textMuted }} />
                <input
                  type="text"
                  value={filters.search}
                  onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
                  placeholder="Filter slice..."
                  className="hub-select pl-7 pr-2.5 py-1 w-28 sm:w-36 text-[11px] rounded-[4px] border"
                />
              </div>

              {vm.activeFilterCount > 0 && (
                <button
                  type="button"
                  onClick={() => setFilters(DEFAULT_GLOBAL_FILTERS)}
                  style={{ color: t.danger, backgroundColor: t.dangerSoft }}
                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-mono rounded-[4px] hover:opacity-85"
                >
                  <X className="w-3 h-3" /> Reset
                </button>
              )}
            </div>
          </div>

          {customOpen && <form aria-label="Custom reporting date range" onSubmit={e=>{e.preventDefault();applyCustomRange();}} style={{backgroundColor:t.surface,borderColor:t.border,color:t.textPrimary}} className="px-6 py-3 border-b flex flex-wrap items-end gap-3 shrink-0">
            <label className="flex flex-col gap-1 text-xs">From date
              <input aria-label="From date" type="date" required value={customFrom} onChange={e=>{setCustomFrom(e.target.value);setCustomError('');}} style={{colorScheme:isDark?'dark':'light'}} className="hub-select px-2 py-1 border rounded-[4px] text-xs font-mono"/>
            </label>
            <label className="flex flex-col gap-1 text-xs">To date
              <input aria-label="To date" type="date" required value={customTo} onChange={e=>{setCustomTo(e.target.value);setCustomError('');}} style={{colorScheme:isDark?'dark':'light'}} className="hub-select px-2 py-1 border rounded-[4px] text-xs font-mono"/>
            </label>
            <button type="submit" disabled={busy || refresh.status==='running'} style={{backgroundColor:t.accent,color:t.onAccent}} className="px-3 py-1.5 rounded-[4px] text-xs font-medium disabled:opacity-50">Apply dates</button>
            <button type="button" onClick={()=>setCustomOpen(false)} className="px-3 py-1.5 rounded-[4px] text-xs" style={{color:t.textSecondary}}>Cancel</button>
            <span className="text-[11px]" style={{color:t.textMuted}}>Inclusive · {appInfo?.timeZone??'Local time'} · up to 1,000 days</span>
            {customError && <span role="alert" className="text-xs" style={{color:t.danger}}>{customError}</span>}
          </form>}
          <main className={`hub-workspace flex-1 overflow-y-auto ${d.workspacePad} select-text`}>
            <div className="max-w-[1960px] mx-auto space-y-3">
              {vm.filterImpactNotice && (
                <div
                  style={{
                    backgroundColor: t.accentSoft,
                    borderColor: t.accentBorder,
                    color: t.textSecondary,
                  }}
                  className="px-3.5 py-2 rounded-[5px] border text-[11px] font-mono flex items-center justify-between gap-3"
                >
                  <span>{vm.filterImpactNotice}</span>
                  <button
                    type="button"
                    onClick={() => setFilters(DEFAULT_GLOBAL_FILTERS)}
                    style={{ color: t.accentText }}
                    className="shrink-0 hover:underline font-semibold"
                  >
                    Clear All
                  </button>
                </div>
              )}
              {errorMsg && snapshot && <div role="alert" style={{color:t.danger,backgroundColor:t.dangerSoft,borderColor:t.borderSubtle}} className="border rounded p-3 text-xs">Showing last loaded range. {errorMsg} <button type="button" className="underline" onClick={()=>void load(requestedRange.current)}>Retry requested dates</button></div>}
              {busy && snapshot && <div role="status" className="text-xs" style={{color:t.textSecondary}}>Loading requested dates… showing last loaded range.</div>}
              {activeView !== 'overview' && localDaySummary}
              {renderWorkspace()}
            </div>
          </main>
        </div>
      </div>

      <footer style={{ backgroundColor: t.rail, borderColor: t.border, color: t.textMuted }} className="h-7 px-3.5 border-t flex items-center justify-between gap-4 text-[10.5px] font-mono shrink-0">
        <div className="flex items-center gap-3 overflow-x-auto">
          <button
            type="button"
            onClick={() => setActiveView('collectors')}
            className="flex items-center gap-1.5 whitespace-nowrap hover:underline"
            style={{ color: t.textSecondary }}
          >
            <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: attentionCount > 0 ? t.warning : t.positive }} />
            {previewScope ? 'Local sources: '+(previewScope.healthy+previewScope.partial)+'/'+previewScope.active.length+' reporting' : 'Collectors: '+vm.collectors.healthyCount+'/'+vm.collectors.total+' healthy'}
          </button>
          <span aria-hidden="true" className="hidden sm:inline opacity-40">·</span>
          <span className="hidden sm:inline whitespace-nowrap">Observations: {vm.totals.observations.toLocaleString()}</span>
          <span aria-hidden="true" className="hidden md:inline opacity-40">·</span>
          <span className="hidden md:inline whitespace-nowrap">Accounting: Zero-Double-Count</span>

        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span>{settings.currency}</span>
          <span>·</span>
          <span>{refresh.status.toUpperCase()}</span>
        </div>
      </footer>

      <InspectorDrawer
        item={inspectedItem}
        isDark={isDark}
        density={density}
        currency={settings.currency}
        currencyProvenance={vm.currencyProvenance}
        onClose={() => setInspectedItem(null)}
        onSyncAccount={
          desktopCapabilitiesAvailable
            ? (id) => {
                void window.aiUsageHub.syncApiAccount(id).then(() => loadDesktopExtras());
              }
            : undefined
        }
      />

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        isDark={isDark}
        density={density}
        currency={settings.currency}
        navItems={NAV_ITEMS}
        onNavigate={setActiveView}
        onToggleTheme={() => void patchSettings({ theme: isDark ? 'light' : 'dark' })}
        onToggleCurrency={() => void patchSettings({ currency: settings.currency === 'USD' ? 'INR' : 'USD' })}
        onRefresh={() => void handleRefreshNow()}
        onResetFilters={() => setFilters(DEFAULT_GLOBAL_FILTERS)}
        extraEntries={extraEntries}
      />
      {monitorOpen && (
        <LiveMonitor
          mode={prefs.monitorMode}
          onMode={(mode) => setPrefs({ ...prefs, monitorMode: mode })}
          onClose={() => setMonitorOpen(false)}
          agent={focus?.kind === 'agent' ? focus.value : vm.agents[0]?.label ?? 'Unavailable'}
          model={vm.modelIntelligence.leaders.length === 1 ? vm.modelIntelligence.leaders[0]?.model ?? 'Unavailable' : vm.modelIntelligence.leaders.length > 1 ? 'Tied leaders' : 'Unavailable'}
          effort={vm.hermesSessionEffort?.leaders.length === 1 ? vm.hermesSessionEffort.leaders[0]?.effort ?? 'Unavailable' : 'Unavailable'}
          outputTps="Unavailable until a live sample is observed"
          freshness={refresh.status}
          quota="Open Subscriptions for measured windows. This monitor does not invent remaining allowance."
        />
      )}
    </div>
    </AppearanceProvider>
  );
}

export const App = (props: FixtureShellProps = {}) => (
  <ErrorBoundary>
    <HubShell {...props} />
  </ErrorBoundary>
);

export default App;
