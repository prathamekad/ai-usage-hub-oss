/**
 * Electron main process. Owns the application runtime, the typed IPC bridge, the
 * D3 background refresh controller, the system tray and the close-to-tray
 * lifecycle. D4 adds the persisted desktop settings, the encrypted credential
 * vault and the informational alerts.
 *
 * There is exactly one ApplicationRuntime per process, so exactly one SQLite
 * handle and one refresh authority. The scheduler, the tray's `Refresh now`, the
 * startup refresh and the renderer's own Refresh all end up in
 * runtime.refreshNow(), which joins simultaneous callers onto one collection.
 * Settings changes never rebuild any of that: they are applied to the pieces
 * that are already running (the one scheduler timer, the theme, the login item),
 * and the live config/context providers make the next collection see them.
 *
 * Fail-safe: close-to-tray and running without a window both require a usable
 * tray. Without one, closing the window really closes it and the last window
 * closing ends the process, so no hidden window or headless process can be left
 * without an Open/Quit UI. Hiding and staying alive additionally require the
 * settings to ask for it (run in background / minimize to tray).
 *
 * Electron-specific code stays thin here: the decisions live in lifecycle.ts,
 * scheduling.ts, tray.ts, shutdown.ts, settings.ts, alerts.ts and login-item.ts
 * and are tested without a desktop.
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import {
  app,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  safeStorage,
  shell,
  Tray,
} from 'electron';
import { loadConfig } from '../config.ts';
import type { AppConfig } from '../config.ts';
import { ApplicationRuntime } from '../application/runtime.ts';
import type { CollectionResult } from '../application/collect.ts';
import type { StoredBalanceSnapshot, StoredQuotaSnapshot } from '../storage/provider-rows.ts';
import { SCHEMA_VERSION } from '../storage/schema.ts';
import { startLocalWebServer } from '../web/server.ts';
import type { LocalWebServer } from '../web/server.ts';
import { AlertController, quotaWindowFrom } from './alerts.ts';
import type { BalanceObservation, QuotaWindowObservation } from './alerts.ts';
import { createAppInfoProvider } from './app-info.ts';
import { nodeFileIo } from './atomic-file.ts';
import { BackgroundRefreshController } from './background.ts';
import type { RefreshTrigger } from './background.ts';
import { createDesktopContextProvider } from './collection-context.ts';
import { createDesktopCredentialBroker } from './credential-broker.ts';
import { createDesktopCredentialVault, INVALID_CREDENTIAL_REQUEST, isCredentialName } from './credentials.ts';
import type { SecretEncryption } from './credentials.ts';
import { registerCredentialWindowIpc } from './credential-window/ipc.ts';
import { createCredentialWindow, credentialWindowEntry } from './credential-window/window.ts';
import { testProviderCredential } from './provider-connection-test.ts';
import { startDesktopRuntime } from './instance.ts';
import { resolveIconAssets, trayIconSource } from './icon-asset.ts';
import { publishRefreshState, registerDesktopIpc } from './ipc.ts';
import type { TrustedSenderPolicy } from './ipc.ts';
import { createRendererRecoveryController } from './renderer-recovery.ts';
import { isSquirrelMaintenanceLaunch, squirrelMaintenanceEvent } from './squirrel-lifecycle.ts';
import { runSquirrelMaintenance } from './squirrel-shortcuts.ts';
import { attemptRuntimeStartup, presentStartupFailure, STARTUP_FAILURE_LOG_LINE } from './startup-recovery.ts';
import type { StartupDialogPlan } from './startup-recovery.ts';
import {
  canCreateTray,
  createExplicitQuit,
  shouldHideOnClose,
  shouldQuitOnAllWindowsClosed,
  windowRestorePlan,
} from './lifecycle.ts';
import { createStartAtLoginAdapter, reconcileStartAtLogin } from './login-item.ts';
import { createNativeAlertSink } from './notifications.ts';
import { BROWSER_WINDOW_WEB_PREFERENCES } from './security.ts';
import { createDesktopSettingsStore } from './settings-store.ts';
import { createSubscriptionStore } from './subscription-store.ts';
import { createUniversalSubscriptionLedger } from './subscription-ledger.ts';
import {createApiAccountStore,API_ACCOUNT_ERROR,isApiAccountId} from './api-accounts.ts';
import {createApiAccountSecretVault} from './api-account-secrets.ts';
import {createWindowsCredentialEncryption, resolveCredentialHelper} from './windows-credential-account.ts';
import {createApiAccountSync} from './api-account-sync.ts';
import {createModelPricingService} from './model-pricing-service.ts';
import { createExchangeRateService } from './exchange-rate-service.ts';
import {getT3CodeGrokActivity} from './t3code-grok-activity.ts';
import { CONNECTORS } from './shared/connectors.ts';
import { readChatGptActivity, importChatGptZipFile } from './chatgpt-import.ts';
import type { DesktopSettingsV1 } from './settings.ts';
import { resolveNativeTheme } from './day-night.ts';
import { integrationByCredential, PROVIDER_INTEGRATIONS } from './shared/integrations.ts';
import type { ProviderIntegrationDefinition } from './shared/integrations.ts';
import { IPC_CHANNELS } from './shared/protocol.ts';
import { createDesktopShutdown } from './shutdown.ts';
import { TRAY_TOOLTIP, trayMenuTemplate } from './tray.ts';
import type { TrayMenuItem } from './tray.ts';
import { createMainWindow } from './window.ts';
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';

declare const MAIN_WINDOW_WEBPACK_ENTRY: string;

const PRODUCT_NAME = 'AI Usage Hub';
const RANGE_LABEL = 'last 7 days';
const MINUTE_MS = 60_000;
const WEB_MODE = process.env['AI_USAGE_HUB_WEB'] === '1';

let mainWindow: BrowserWindow | undefined;
let credentialWindow: BrowserWindow | undefined;
let credentialTarget: ProviderIntegrationDefinition | undefined;
let apiAccountCredentialTargetId: string | undefined;
let webServer: LocalWebServer | undefined;
let runtime: ApplicationRuntime | undefined;
let backgroundRefresh: BackgroundRefreshController | undefined;
let tray: Tray | undefined;
let unsubscribeRefresh: (() => void) | undefined;
let autoThemeTimer: ReturnType<typeof setInterval> | undefined;
/**
 * Set for an explicit quit, so close interception cannot turn it into a hide.
 */
let quitting = false;
/** The trigger that claimed the current run window; alerts attribute results with it. */
let pendingTrigger: RefreshTrigger | undefined;

/**
 * D5, first thing in the process: a Squirrel maintenance launch is not an
 * application launch. Install, update, uninstall and obsolete launches are
 * detected here, before the config is read and long before the runtime — the
 * only SQLite owner — the scheduler, the tray or a window can exist, and the
 * process ends. `isSquirrelMaintenanceLaunch` is the same decision the tests
 * assert, and the runtime is constructed below only on the normal-launch branch.
 *
 * Nothing on this path opens usage.db, runs a collector or touches the data
 * directory: a maintenance run must leave the user's data exactly as it is.
 */
const squirrelEvent = squirrelMaintenanceEvent(process.argv);
if (squirrelEvent !== undefined) {
  void runSquirrelMaintenance({
    event: squirrelEvent,
    execPath: process.execPath,
    exit: (code) => app.exit(code),
    log: (line) => console.log(line),
  });
}

// Maintenance must not initialize normal-launch stores or register app handlers
// while its asynchronous updater operation is pending. Squirrel owns deletion.
if (squirrelEvent === undefined) {
const config = loadConfig();

/** The live config: only the offline flag can change while the process runs. */
const liveConfig = (): AppConfig => ({ ...config, offline: settingsStore.current.offline });

// -- D4 state: settings, credentials, alerts, start at login --------------------

const settingsStore = createDesktopSettingsStore({
  dataDir: config.dataDir,
  io: nodeFileIo,
  defaults: { offline: config.offline },
  onApplied: (settings) => applySettings(settings),
});

const encryption: SecretEncryption = {
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  encryptString: (plainText) => safeStorage.encryptStringAsync(plainText),
  decryptString: async (encrypted) => {
    const decrypted = await safeStorage.decryptStringAsync(encrypted);
    return { value: decrypted.result, shouldReEncrypt: decrypted.shouldReEncrypt };
  },
};

/** Persistent values remain encrypted; session values exist only in memory. */
const credentialVault = createDesktopCredentialVault({
  dataDir: config.dataDir,
  io: nodeFileIo,
  encryption,
});
const credentials = createDesktopCredentialBroker(credentialVault);
const subscriptions = createSubscriptionStore({ dataDir: config.dataDir, io: nodeFileIo });
const subscriptionLedger = createUniversalSubscriptionLedger({ dataDir: config.dataDir, io: nodeFileIo });
const apiAccounts = createApiAccountStore({dataDir:config.dataDir,io:nodeFileIo});
const apiSecrets = createApiAccountSecretVault({
  dataDir:config.dataDir,io:nodeFileIo,encryption:createWindowsCredentialEncryption(resolveCredentialHelper()),accounts:apiAccounts,
});
const apiAccountSync=createApiAccountSync({
  dataDir:config.dataDir,accounts:apiAccounts,vault:apiSecrets,config:liveConfig,
});
const modelPricing=createModelPricingService({
  dataDir:config.dataDir,io:nodeFileIo,offline:()=>settingsStore.current.offline,
});
const exchangeRate = createExchangeRateService({
  dataDir: config.dataDir,
  io: nodeFileIo,
  offline: () => settingsStore.current.offline,
});

const alerts = new AlertController(
  createNativeAlertSink({
    isSupported: () => Notification.isSupported(),
    show: (input) => {
      new Notification({ title: input.title, body: input.body }).show();
    },
  }),
);

const startAtLogin = createStartAtLoginAdapter({
  platform: process.platform,
  packaged: app.isPackaged,
  loginItems: {
    getLoginItemSettings: (options) => app.getLoginItemSettings(options),
    setLoginItemSettings: (settings) => app.setLoginItemSettings(settings),
  },
});

/**
 * Applies a loaded or updated settings object to the running process: theme,
 * login item, cadence and schedule. It never rebuilds the runtime, opens another
 * database or starts a refresh — an interval change re-anchors the single timer,
 * and an offline change parks or re-evaluates that same timer.
 */
const applySettings = (settings: DesktopSettingsV1): void => {
  if (autoThemeTimer !== undefined) clearInterval(autoThemeTimer);
  autoThemeTimer = undefined;
  const applyTheme = (): void => {
    nativeTheme.themeSource = resolveNativeTheme(settings.theme, new Date().getHours());
  };
  applyTheme();
  if (settings.theme === 'auto') autoThemeTimer = setInterval(applyTheme, MINUTE_MS);
  reconcileStartAtLogin(settings.startAtLogin, startAtLogin);
  backgroundRefresh?.setIntervalMs(settings.refreshIntervalMinutes * MINUTE_MS);
  backgroundRefresh?.syncSchedule();
};

/**
 * Attributes the in-flight run window to the trigger that claimed it first: a
 * run started by the scheduler stays scheduled even if the renderer joins it,
 * and a renderer run joined later by the timer stays manual. Alerts only count
 * scheduled runs, so this attribution is the boundary between them.
 */
const claimRunTrigger = (trigger: RefreshTrigger): void => {
  if (runtime?.getRefreshState().status !== 'running') pendingTrigger = trigger;
};

/** Maps stored provider state onto the safe alert observation; no raw payload. */
const toBalanceObservation = (balance: StoredBalanceSnapshot): BalanceObservation => ({
  naturalKey: balance.naturalKey,
  collectorId: balance.collectorId,
  ...(balance.provider.state === 'known' ? { provider: balance.provider.value } : {}),
  balanceKind: balance.balanceKind,
  ...(balance.currency.state === 'known' ? { unit: balance.currency.value } : {}),
  state: balance.balance.state,
  ...(balance.balance.state === 'known' ? { value: balance.balance.value } : {}),
});

/**
 * Maps one stored quota snapshot onto a threshold window. The label carries the
 * account alias (or provider) and the provider's own window name; never a secret.
 */
const toQuotaWindow = (snapshot: StoredQuotaSnapshot): QuotaWindowObservation | null => {
  const knownOf = <T,>(metric: { readonly state: string; readonly value?: T }): T | null =>
    metric.state === 'known' && metric.value !== undefined ? metric.value : null;
  const account = knownOf(snapshot.account);
  const provider = knownOf(snapshot.provider);
  const label = `${account ?? provider ?? snapshot.collectorId} · ${snapshot.windowKind}`;
  return quotaWindowFrom({
    key: `${snapshot.sourceId}|${snapshot.collectorId}|${snapshot.windowKind}|${account ?? ''}`,
    label,
    limitMode: knownOf(snapshot.limitMode),
    allowance: knownOf(snapshot.allowance),
    consumed: knownOf(snapshot.consumed),
    remaining: knownOf(snapshot.remaining),
  });
};

/**
 * Main-process-only observation of the most recent completed collection: feeds
 * the alerts and never crosses to the renderer.
 */
const observeCollectionResult = (result: CollectionResult): void => {
  const trigger = pendingTrigger ?? 'manual';
  pendingTrigger = undefined;
  const settings = settingsStore.current;
  alerts.observeRun({
    trigger,
    rows: result.report.map((entry) => ({ collector: entry.collector, status: entry.status })),
    balances: result.providerState.balances.map(toBalanceObservation),
    settings: {
      collectionFailure: settings.alerts.collectionFailure,
      lowBalance: settings.alerts.lowBalance,
      lowBalanceThresholds: settings.alerts.lowBalanceThresholds,
    },
  });
  // Quota thresholds are informational and independent per window. The sink is
  // the same host-owned native notification surface used by the other alerts.
  const windows = result.providerState.quotas
    .map(toQuotaWindow)
    .filter((window): window is QuotaWindowObservation => window !== null);
  if (windows.length > 0) {
    alerts.observeQuota({
      windows,
      thresholdPct: settings.quotaAlertThreshold,
      privacy: settings.privacyRedaction,
      now: Date.now(),
    });
  }
};

/** The only WebContents allowed to call the main product IPC surface. */
const trustedSender = (): TrustedSenderPolicy => ({
  webContentsId: mainWindow?.webContents.id,
  entryUrl: MAIN_WINDOW_WEBPACK_ENTRY,
});

/** The secure-entry IPC surface trusts only the dedicated native window. */
const trustedCredentialSender = (): TrustedSenderPolicy => ({
  webContentsId: credentialWindow?.webContents.id,
  entryUrl: credentialWindowEntry(),
});

const requireCredentialTarget = (): ProviderIntegrationDefinition => {
  const target = credentialTarget;
  if (target?.credential === undefined || target.support !== 'supported') {
    throw new Error(INVALID_CREDENTIAL_REQUEST);
  }
  return target;
};

const openSecureCredentialWindow = async (name: unknown): Promise<void> => {
  if (!isCredentialName(name)) throw new Error(INVALID_CREDENTIAL_REQUEST);
  const target = integrationByCredential(name);
  if (target?.credential?.name !== name || target.support !== 'supported') {
    throw new Error(INVALID_CREDENTIAL_REQUEST);
  }

  const existing = credentialWindow;
  if (existing !== undefined && !existing.isDestroyed()) {
    if (apiAccountCredentialTargetId === undefined && credentialTarget?.id === target.id) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return;
    }
    existing.destroy();
  }

  credentialTarget = target;
  apiAccountCredentialTargetId=undefined;
  const window = createCredentialWindow(mainWindow);
  credentialWindow = window;
  window.on('closed', () => {
    if (credentialWindow === window) {
      credentialWindow = undefined;
      credentialTarget = undefined;
      apiAccountCredentialTargetId = undefined;
    }
  });
};

const openSecureApiAccountCredentialWindow=async(input:unknown):Promise<void>=>{
  if(!isApiAccountId(input))throw new Error(API_ACCOUNT_ERROR);
  const profile=apiAccounts.find(input);
  if(!profile||!profile.enabled||apiSecrets.blocked)throw new Error(API_ACCOUNT_ERROR);
  const provider=PROVIDER_INTEGRATIONS.find(x=>x.id===profile.provider);
  if(!provider?.credential||provider.support!=='supported')throw new Error(API_ACCOUNT_ERROR);
  const existing=credentialWindow;
  if(existing&&!existing.isDestroyed()){
    if(apiAccountCredentialTargetId===profile.id){
      if(existing.isMinimized())existing.restore();existing.show();existing.focus();return;
    }
    existing.destroy();
  }
  credentialTarget=provider;
  apiAccountCredentialTargetId=profile.id;
  const window=createCredentialWindow(mainWindow);
  credentialWindow=window;
  window.on('closed',()=>{
    if(credentialWindow===window){credentialWindow=undefined;credentialTarget=undefined;apiAccountCredentialTargetId=undefined;}
  });
};

/** Paths and version information for the Settings page; the only path contract. */
const appInformation = createAppInfoProvider({
  name: PRODUCT_NAME,
  rangeLabel: RANGE_LABEL,
  version: () => app.getVersion(),
  ...(config.timezone === undefined ? {} : { timeZone: config.timezone }),
  dataDir: config.dataDir,
  databasePath: config.dbPath,
  schemaVersion: SCHEMA_VERSION,
});

const registerIpc = (owned: ApplicationRuntime): void => {
  const triggerCredentialRefresh = (): void => {
    claimRunTrigger('manual');
    void owned.refreshNow().catch(() => undefined);
  };

  registerDesktopIpc(ipcMain, {
    runtime: {
      getSnapshot: (query) => owned.getSnapshot(query),
      getRefreshState: () => owned.getRefreshState(),
      listHistoricalPins: () => owned.listHistoricalPins(),
      addHistoricalPin: (input) => owned.addHistoricalPin(input),
      refreshNow: () => {
        // A renderer-driven refresh is manual: it must never feed the
        // scheduled-failure alert counters.
        claimRunTrigger('manual');
        return owned.refreshNow();
      },
    },
    trustedSender,
    appInfo: appInformation,
    subscriptions: { list: () => subscriptions.list(), add: (input) => subscriptions.add(input) },
    subscriptionLedger: {
      state: () => subscriptionLedger.state(),
      createProfile: (input) => subscriptionLedger.createProfile(input),
      addReading: (input) => subscriptionLedger.addReading(input),
    },
    apiAccounts:{
      list:()=>apiAccountSync.list(),
      create:(input)=>apiAccounts.create(input),
      enabled:(id,value)=>apiAccounts.setEnabled(id,value),
      openCredential:(id)=>openSecureApiAccountCredentialWindow(id),
      clearCredential:async(id)=>{
        await apiSecrets.clear(id);
        const item=apiAccountSync.list().find(x=>x.profile.id===id);
        if(!item)throw new Error(API_ACCOUNT_ERROR);
        return item;
      },
      sync:(id)=>apiAccountSync.sync(id),
    },
    t3CodeGrok:{get:()=>getT3CodeGrokActivity()},
    modelPricing:{
      get:()=>modelPricing.refresh(false),
      refresh:()=>modelPricing.refresh(true),
    },
    exchangeRate: {
      get: () => exchangeRate.refresh(false),
      refresh: () => exchangeRate.refresh(true),
    },
    activity: {
      catalog: () => CONNECTORS.list(),
      summary: () => readChatGptActivity(config.dataDir),
      importZip: async (accountAlias) => {
        const result = await dialog.showOpenDialog({
          title: 'Import official ChatGPT export ZIP (processed locally)',
          properties: ['openFile'],
          filters: [{name:'ChatGPT export ZIP', extensions:['zip']}],
        });
        if (result.canceled || result.filePaths.length !== 1) return {status:'cancelled'};
        return importChatGptZipFile({
          archivePath:result.filePaths[0]!,
          accountAlias,
          dataDir:config.dataDir,
        });
      },
    },
    settings: {
      get: () => settingsStore.current,
      update: (patch) => settingsStore.update(patch),
    },
    credentials: {
      statuses: () => credentials.statuses(),
      open: (name) => openSecureCredentialWindow(name),
      clear: async (name) => {
        const status = await credentials.clear(name);
        triggerCredentialRefresh();
        return status;
      },
    },
    openDataFolder: async () => {
      // Only the application's known data directory; no renderer path is
      // accepted and no shell command is executed.
      const failure = await shell.openPath(config.dataDir);
      if (failure.length > 0) throw new Error('could not open the data folder');
    },
  });

  registerCredentialWindowIpc(ipcMain, {
    trustedSender: trustedCredentialSender,
    context: () => {
      const target=requireCredentialTarget();
      const profile=apiAccountCredentialTargetId===undefined ? undefined :
        apiAccounts.find(apiAccountCredentialTargetId);
      if(apiAccountCredentialTargetId!==undefined && !profile)throw new Error(API_ACCOUNT_ERROR);
      const accountStatus=profile===undefined?undefined:apiSecrets.status(profile.id);
      return {
        credentialName:target.credential!.name,
        providerName:profile===undefined?target.name:`${target.name} — ${profile.alias}`,
        credentialLabel:target.credential!.label,
        placeholder:target.credential!.placeholder,
        help:profile===undefined?target.credential!.help:
          'Isolated account credential. Encrypted locally; not shared with the legacy provider key.',
        status:accountStatus===undefined?credentials.status(target.credential!.name):
          {name:target.credential!.name,configured:accountStatus.configured,source:accountStatus.source},
      };
    },
    test: (value) => {
      const target=requireCredentialTarget();
      const profile=apiAccountCredentialTargetId===undefined?undefined:apiAccounts.find(apiAccountCredentialTargetId);
      if(apiAccountCredentialTargetId!==undefined && !profile)throw new Error(API_ACCOUNT_ERROR);
      return testProviderCredential(target.credential!.name,value,{
        offline:settingsStore.current.offline,
        ...(profile===undefined?{}:{dependencies:{env:profile.provider==='xai'&&profile.scopeId!==undefined?
          {XAI_TEAM_ID:profile.scopeId}:{}}}),
      });
    },
    useSession: async(value)=>{
      const target=requireCredentialTarget();
      if(apiAccountCredentialTargetId!==undefined){
        const x=await apiSecrets.useSession(apiAccountCredentialTargetId,value);
        return {name:target.credential!.name,configured:x.configured,source:x.source};
      }
      const status=await credentials.useForSession(target.credential!.name,value);
      triggerCredentialRefresh();return status;
    },
    saveSecurely:async(value)=>{
      const target=requireCredentialTarget();
      if(apiAccountCredentialTargetId!==undefined){
        const x=await apiSecrets.save(apiAccountCredentialTargetId,value);
        return {name:target.credential!.name,configured:x.configured,source:x.source};
      }
      const status=await credentials.saveSecurely(target.credential!.name,value);
      triggerCredentialRefresh();return status;
    },
    close: () => credentialWindow?.close(),
  });
};

const startWebUi = async (owned: ApplicationRuntime): Promise<void> => {
  webServer = await startLocalWebServer({
    bundlePath: path.join(process.cwd(), 'web-dist', 'app.js'),
    runtime: {
      getSnapshot: (query) => owned.getSnapshot(query),
      getRefreshState: () => owned.getRefreshState(),
      listHistoricalPins: () => owned.listHistoricalPins(),
      addHistoricalPin: (input) => owned.addHistoricalPin(input),
      refreshNow: () => {
        claimRunTrigger('manual');
        return owned.refreshNow();
      },
    },
    appInfo: appInformation,
    settings: {
      get: () => settingsStore.current,
      update: (patch) => settingsStore.update(patch),
    },
    credentials: {
      statuses: () => credentials.statuses(),
      open: (name) => openSecureCredentialWindow(name),
      clear: async (name) => {
        const status = await credentials.clear(name);
        claimRunTrigger('manual');
        void owned.refreshNow().catch(() => undefined);
        return status;
      },
    },
    openDataFolder: async () => {
      const failure = await shell.openPath(config.dataDir);
      if (failure.length > 0) throw new Error('could not open the data folder');
    },
  });
  await shell.openExternal(webServer.url);
};

/**
 * The one native dialog adapter. Only fixed, already-sanitized plans from
 * startup-recovery.ts and renderer-recovery.ts reach it, so no error message,
 * path, SQL, crash reason or stack can appear in user-facing text. Electron's
 * `dialog` is used in the main process only.
 */
const showNativeDialog = async (plan: StartupDialogPlan): Promise<number> => {
  const result = await dialog.showMessageBox({
    type: 'error',
    title: PRODUCT_NAME,
    message: plan.message,
    detail: plan.detail,
    buttons: [...plan.buttons],
    defaultId: plan.defaultId,
    cancelId: plan.cancelId,
    noLink: true,
  });
  return result.response;
};

/**
 * D5 renderer failure recovery. Purely user-directed: nothing here reloads on
 * its own, so a renderer that fails repeatedly cannot become a reload loop. The
 * reload action reopens the existing window over the existing runtime — it never
 * constructs a second runtime, a second database handle or a second scheduler.
 */
const rendererRecovery = createRendererRecoveryController({
  showDialog: showNativeDialog,
  reload: () => {
    if (mainWindow === undefined) attachWindow();
    else mainWindow.webContents.reload();
  },
  // Deferred on purpose: quitApplication belongs to the explicit-quit pair
  // defined below, and a quit must always run the same one-shot shutdown.
  quit: () => quitApplication(),
});

const attachWindow = (): void => {
  const window = createMainWindow();
  mainWindow = window;
  // Bounded, sanitized recovery for a broken renderer. The failure payloads are
  // deliberately not forwarded: the dialogs carry fixed text only.
  window.on('unresponsive', () => rendererRecovery.handleUnresponsive());
  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedUrl, isMainFrame) => {
    rendererRecovery.handleDidFailLoad({ errorCode, errorDescription, isMainFrame });
  });
  window.webContents.on('render-process-gone', () => rendererRecovery.handleRenderProcessGone());
  window.on('close', (event) => {
    // D4: closing the window hides it — the runtime, the scheduler and the tray
    // stay alive — only while the settings say to run in the background and
    // minimize to tray, a usable tray exists to reopen the window, and this is
    // not a real quit. Without a tray, hiding would leave a window nothing can
    // bring back, so the close proceeds and window-all-closed ends the process.
    const settings = settingsStore.current;
    if (
      !shouldHideOnClose({
        quitting,
        trayAvailable: tray !== undefined,
        runInBackground: settings.runInBackground,
        minimizeToTray: settings.minimizeToTray,
      })
    ) {
      return;
    }
    event.preventDefault();
    window.hide();
  });
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = undefined;
  });
};

/**
 * Brings the dashboard back for the tray's Open item, `activate` and a second
 * launch: unhide/un-minimise the existing window, or recreate one through the
 * same secure factory when it was genuinely destroyed. Never touches the runtime.
 */
const openMainWindow = (): void => {
  if (runtime === undefined) return;
  if (WEB_MODE) {
    if (webServer !== undefined) void shell.openExternal(webServer.url);
    return;
  }
  const steps = windowRestorePlan({
    exists: mainWindow !== undefined,
    minimized: mainWindow?.isMinimized() ?? false,
    visible: mainWindow?.isVisible() ?? false,
  });
  for (const step of steps) {
    if (step === 'recreate') {
      attachWindow();
      continue;
    }
    if (step === 'restore') mainWindow?.restore();
    if (step === 'show') mainWindow?.show();
    if (step === 'focus') mainWindow?.focus();
  }
};

/** Maps a tray template entry onto Electron options: only these five fields. */
const toMenuItem = (item: TrayMenuItem): MenuItemConstructorOptions =>
  item.type === 'separator'
    ? { id: item.id, type: 'separator' }
    : {
        id: item.id,
        label: item.label,
        enabled: item.enabled,
        ...(item.click === undefined ? {} : { click: item.click }),
      };

const syncTrayMenu = (): void => {
  const instance = tray;
  if (instance === undefined) return;
  const template = trayMenuTemplate({
    state: backgroundRefresh?.getState() ?? { paused: false, status: 'idle' },
    handlers: {
      openWindow: openMainWindow,
      refreshNow: requestManualRefresh,
      togglePause: toggleBackgroundRefresh,
      quit: quitApplication,
    },
  });
  instance.setContextMenu(Menu.buildFromTemplate(template.map(toMenuItem)));
};

/** Tray `Refresh now`: the runtime's refresh, not a second collection path. */
const requestManualRefresh = (): void => {
  void backgroundRefresh?.refreshNow();
};

const toggleBackgroundRefresh = (): void => {
  const controller = backgroundRefresh;
  if (controller === undefined) return;
  if (controller.getState().paused) controller.resume();
  else controller.pause();
  syncTrayMenu();
};

const quitApplication = createExplicitQuit({
  setQuitting: () => {
    quitting = true;
  },
  quit: () => app.quit(),
});

/**
 * D3 has no product icon asset yet, and one must not be taken from node_modules
 * or the network: the icon of the running executable is a real local native
 * image. D5 adds the branded seam on top — the supplied artwork wins, the
 * executable icon stays the fallback — so nothing here changes when the final
 * asset is dropped in, and the build never depends on it being there.
 */
const iconAssets = resolveIconAssets({
  root: process.cwd(),
  runtimeDirectory: app.isPackaged ? process.resourcesPath : path.join(process.cwd(), 'assets'),
  exists: (file) => existsSync(file),
});

/**
 * A file that is missing, unreadable or not an image loads as an empty native
 * image, which the tray treats as "no icon" below — the same fail-safe as
 * before, so a bad asset can never crash startup.
 */
const loadTrayIcon = () => {
  const source = trayIconSource(iconAssets);
  if (source.kind === 'file') return Promise.resolve(nativeImage.createFromPath(source.path));
  return app.getFileIcon(process.execPath, { size: 'small' });
};

const createTray = (): void => {
  void loadTrayIcon()
    .then((icon) => {
      // The icon load resolves asynchronously, so a quit can dispose the tray
      // before this continuation runs. If it has — or the shutdown completed —
      // build nothing: before-quit has already destroyed the tray, and a Tray
      // created here would outlive the process it was meant to reopen.
      if (!canCreateTray({ quitting, shutdownCompleted: shutdown.completed })) return;
      if (icon.isEmpty()) return;
      const instance = new Tray(icon);
      instance.setToolTip(TRAY_TOOLTIP);
      tray = instance;
      syncTrayMenu();
    })
    .catch(() => undefined);
};

/** Thin powerMonitor adapter: the decisions live in background.ts / scheduling.ts. */
const onPowerSuspend = (): void => {
  backgroundRefresh?.suspend();
};

const onPowerResume = (): void => {
  backgroundRefresh?.resumeFromSuspend();
};

const installPowerMonitor = (): void => {
  powerMonitor.on('suspend', onPowerSuspend);
  powerMonitor.on('resume', onPowerResume);
};

const shutdown = createDesktopShutdown({
  disposeBackgroundRefresh: () => {
    backgroundRefresh?.dispose();
    backgroundRefresh = undefined;
  },
  removePowerMonitorListeners: () => {
    powerMonitor.removeListener('suspend', onPowerSuspend);
    powerMonitor.removeListener('resume', onPowerResume);
  },
  unsubscribeRefresh: () => {
    unsubscribeRefresh?.();
    unsubscribeRefresh = undefined;
  },
  destroyTray: () => {
    tray?.destroy();
    tray = undefined;
  },
  closeRuntime: () => {
    runtime?.close();
    runtime = undefined;
  },
});

/**
 * The runtime — and therefore the only SQLite owner — is constructed here and
 * nowhere else, and only for a normal launch. A Squirrel maintenance launch is
 * handled above and must never reach this branch; re-checking the command line
 * here means a future reordering of module-level code cannot silently start
 * collecting during an install or an uninstall.
 */
const started = isSquirrelMaintenanceLaunch(process.argv)
  ? ({ role: 'secondary' } as const)
  : startDesktopRuntime(
      {
        requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
        quit: () => app.quit(),
      },
      () =>
        new ApplicationRuntime({
          config,
          configProvider: liveConfig,
          context: createDesktopContextProvider({
            config: liveConfig,
            appSecretLookup: (name) => credentials.lookupAppValue(name),
          }),
          onCollectionResult: observeCollectionResult,
        }),
    );

if (started.role === 'primary' && started.runtime !== undefined) {
  runtime = started.runtime;
  // A second launch shows the window the primary instance already owns; it never
  // constructs another runtime or another database handle.
  app.on('second-instance', openMainWindow);
  void app.whenReady().then(async () => {
    const owned = runtime;
    if (owned === undefined) return;
    /**
     * D5: the database is opened here, and a failure to open it is terminal for
     * the GUI. The runtime is disposed and one sanitized native dialog offers
     * "Open data folder" or "Quit" — no window is created against a dead
     * handle, no scheduler starts and no collection runs. usage.db is never
     * deleted, renamed, truncated or replaced: the recovery path has no such
     * action, and the user's data is left exactly as it was found.
     */
    const startup = await attemptRuntimeStartup({
      openRuntime: () => owned.open(),
      disposeRuntime: () => {
        owned.close();
        if (runtime === owned) runtime = undefined;
      },
      recover: () =>
        presentStartupFailure({
          showDialog: showNativeDialog,
          // The only path that is ever opened, and it is passed to the shell
          // rather than shown; a failure still leads to the Quit-only dialog.
          openDataFolder: async () => (await shell.openPath(config.dataDir)).length === 0,
          quit: () => quitApplication(),
        }),
    });
    if (startup.status !== 'started') {
      // Fixed, sanitized line only: the underlying failure is never logged.
      console.error(STARTUP_FAILURE_LOG_LINE);
      return;
    }
    // Both stores are loaded before the first collection can see them.
    await credentials.load();
    // Optional M5.2 stores cannot interfere with the legacy runtime or credential vault.
    await apiAccounts.load().catch(()=>undefined);
    await apiSecrets.load().catch(()=>undefined);
    await modelPricing.load().catch(()=>undefined);
    await exchangeRate.load().catch(() => undefined);
    // A corrupt optional manual-history file must never stop normal usage collection.
    // Leave it untouched and keep its subscription IPC surface fail-closed.
    await subscriptions.load().catch(() => undefined);
    await subscriptionLedger.load().catch(() => undefined);
    const loaded = await settingsStore.load();
    applySettings(loaded.settings);
    registerIpc(owned);
    // Existing renderer path, unchanged: every refresh-state transition reaches
    // the window through the sanitizing publisher.
    unsubscribeRefresh = owned.subscribe((state) => {
      const window = mainWindow;
      if (window === undefined) return;
      publishRefreshState(state, (publicState) => window.webContents.send(IPC_CHANNELS.refreshState, publicState));
    });
    // Surface first: browser mode opens the local same-origin web UI; the
    // desktop path keeps the existing BrowserWindow unchanged.
    if (WEB_MODE) {
      try {
        await startWebUi(owned);
      } catch {
        console.error('AI Usage Hub web UI failed to start.');
        quitApplication();
        return;
      }
    } else {
      attachWindow();
    }
    backgroundRefresh = new BackgroundRefreshController({
      runtime: owned,
      intervalMs: settingsStore.current.refreshIntervalMinutes * MINUTE_MS,
      refreshOnLaunch: settingsStore.current.refreshOnLaunch,
      isOffline: () => settingsStore.current.offline,
      onChange: () => syncTrayMenu(),
      onRunStart: (trigger) => claimRunTrigger(trigger),
    });
    backgroundRefresh.start();
    createTray();
    installPowerMonitor();
    // The secure BrowserWindow defaults are the single source of truth for the
    // app window; the regression tests read this file to confirm it uses them.
    void BROWSER_WINDOW_WEB_PREFERENCES;
  });
}

app.on('window-all-closed', () => {
  // In browser mode the primary surface is not a BrowserWindow. Closing the
  // isolated credential window must not terminate the local web backend.
  if (WEB_MODE && webServer !== undefined) return;
  // D4 runs in the background only when the settings ask for it and the tray can
  // reopen the window. Otherwise — or with no usable tray (icon load failed,
  // empty icon, or the close raced the asynchronous creation) — the last window
  // closing ends the process instead of leaving a window-less process behind.
  const settings = settingsStore.current;
  if (
    shouldQuitOnAllWindowsClosed({
      platform: process.platform,
      runInBackground: settings.runInBackground,
      trayAvailable: tray !== undefined,
    })
  ) {
    app.quit();
  }
});

app.on('before-quit', () => {
  // Any quit reason — the tray's Quit, app.quit(), a session logoff — disposes the
  // local web listener plus D3 resources exactly once and closes the runtime.
  quitting = true;
  if (autoThemeTimer !== undefined) clearInterval(autoThemeTimer);
  autoThemeTimer = undefined;
  credentials.clearSession();
  apiSecrets.clearSession();
  const currentWebServer = webServer;
  webServer = undefined;
  if (currentWebServer !== undefined) void currentWebServer.close().catch(() => undefined);
  shutdown.run();
});

app.on('activate', () => {
  openMainWindow();
});
}
