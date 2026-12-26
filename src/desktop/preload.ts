/**
 * Sandboxed preload. Exposes only named bridge methods through contextBridge.
 *
 * D4 adds the settings, credential and diagnostics methods. The credential
 * surface can submit a new value and read back a status; it can never read a
 * stored value, and it exposes no encryption or filesystem primitive.
 */

import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from './shared/protocol.ts';
import type { ConnectorDefinition } from './shared/connectors.ts';
import type { ChatGptActivitySummary, ChatGptImportResult } from './chatgpt-import.ts';
import type {
  CredentialStatus,
  DashboardSnapshotQuery,
  DesktopCredentialName,
  DesktopSettingsPatch,
  DesktopSettingsV1,
  RefreshState,
  SubscriptionSnapshot,
  SubscriptionSnapshotInput,
  SubscriptionLedgerState,
  SubscriptionProfile,
  SubscriptionProfileInput,
  SubscriptionReading,
  SubscriptionReadingInput,
  ApiAccountStatus,
  ApiAccountProfile,
  CreateApiAccountInput,
  ModelPricingSnapshot,
  ExchangeRateSnapshot,
  T3CodeGrokActivity,
} from './shared/protocol.ts';

const api = {
  getSnapshot: (query?: DashboardSnapshotQuery) => ipcRenderer.invoke(IPC_CHANNELS.getSnapshot, query),
  refreshNow: () => ipcRenderer.invoke(IPC_CHANNELS.refreshNow),
  getRefreshState: () => ipcRenderer.invoke(IPC_CHANNELS.getRefreshState),
  subscribeRefreshState: (listener: (state: RefreshState) => void) => {
    const wrapped = (_event: unknown, state: RefreshState) => listener(state);
    ipcRenderer.on(IPC_CHANNELS.refreshState, wrapped);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.refreshState, wrapped);
    };
  },
  getAppInfo: () => ipcRenderer.invoke(IPC_CHANNELS.getAppInfo),
  getSettings: (): Promise<DesktopSettingsV1> => ipcRenderer.invoke(IPC_CHANNELS.getSettings),
  updateSettings: (patch: DesktopSettingsPatch): Promise<DesktopSettingsV1> =>
    ipcRenderer.invoke(IPC_CHANNELS.updateSettings, patch),
  getCredentialStatuses: (): Promise<readonly CredentialStatus[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.getCredentialStatuses),
  openCredentialWindow: (name: DesktopCredentialName): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.openCredentialWindow, name),
  clearCredential: (name: DesktopCredentialName): Promise<CredentialStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.clearCredential, name),
  openDataFolder: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.openDataFolder),
  getSubscriptionSnapshots: (): Promise<readonly SubscriptionSnapshot[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.getSubscriptionSnapshots),
  addSubscriptionSnapshot: (input: SubscriptionSnapshotInput): Promise<SubscriptionSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.addSubscriptionSnapshot, input),
  getSubscriptionLedger: (): Promise<SubscriptionLedgerState> =>
    ipcRenderer.invoke(IPC_CHANNELS.getSubscriptionLedger),
  createSubscriptionProfile: (input: SubscriptionProfileInput): Promise<SubscriptionProfile> =>
    ipcRenderer.invoke(IPC_CHANNELS.createSubscriptionProfile, input),
  addSubscriptionReading: (input: SubscriptionReadingInput): Promise<SubscriptionReading> =>
    ipcRenderer.invoke(IPC_CHANNELS.addSubscriptionReading, input),
  getConnectorCatalog: (): Promise<readonly ConnectorDefinition[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.getConnectorCatalog),
  getChatGptActivity: (): Promise<ChatGptActivitySummary> =>
    ipcRenderer.invoke(IPC_CHANNELS.getChatGptActivity),
  importChatGptExport: (accountAlias: string): Promise<ChatGptImportResult | {readonly status:'cancelled'}> =>
    ipcRenderer.invoke(IPC_CHANNELS.importChatGptExport, accountAlias),
  listApiAccounts: (): Promise<readonly ApiAccountStatus[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.listApiAccounts),
  createApiAccount: (input: CreateApiAccountInput): Promise<ApiAccountProfile> =>
    ipcRenderer.invoke(IPC_CHANNELS.createApiAccount, input),
  setApiAccountEnabled: (id:string,enabled:boolean):Promise<ApiAccountProfile> =>
    ipcRenderer.invoke(IPC_CHANNELS.setApiAccountEnabled,id,enabled),
  openApiAccountCredentialWindow: (id:string):Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.openApiAccountCredentialWindow,id),
  clearApiAccountCredential: (id:string):Promise<ApiAccountStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.clearApiAccountCredential,id),
  syncApiAccount: (id:string):Promise<ApiAccountStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.syncApiAccount,id),
  getModelPricing: ():Promise<ModelPricingSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.getModelPricing),
  refreshModelPricing: ():Promise<ModelPricingSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.refreshModelPricing),
  getExchangeRate: (): Promise<ExchangeRateSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.getExchangeRate),
  refreshExchangeRate: (): Promise<ExchangeRateSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.refreshExchangeRate),
  getT3CodeGrokActivity: (): Promise<T3CodeGrokActivity> =>
    ipcRenderer.invoke(IPC_CHANNELS.getT3CodeGrokActivity),
  listHistoricalPins: () => ipcRenderer.invoke(IPC_CHANNELS.listHistoricalPins),
  addHistoricalPin: (input: unknown) => ipcRenderer.invoke(IPC_CHANNELS.addHistoricalPin, input),
};

contextBridge.exposeInMainWorld('aiUsageHub', api);
