/**
 * Narrow typed desktop bridge. Renderer imports this module for types only.
 *
 * D4 widens the bridge with exactly the settings, credential and diagnostics
 * product methods. There is still no generic invoke/send/channel surface, no
 * filesystem, environment, database or encryption API, and no method that could
 * return a stored secret value.
 */

import type { DashboardSnapshot, DashboardSnapshotQuery } from '../../application/snapshot.ts';
import type { RefreshState } from '../../application/runtime.ts';
import type { DesktopSettingsPatch, DesktopSettingsV1 } from '../settings.ts';
import type { CredentialStatus, DesktopCredentialName } from '../credentials.ts';
import type { SubscriptionSnapshot, SubscriptionSnapshotInput } from './subscription-types.ts';
import type { ConnectorDefinition } from './connectors.ts';
import type { ApiAccountStatus } from '../api-account-sync.ts';
import type { ModelPricingSnapshot } from '../model-pricing-service.ts';
import type { ExchangeRateSnapshot } from './currency.ts';
import type { T3CodeGrokActivity } from '../t3code-grok-activity.ts';
export type {T3CodeGrokActivity} from '../t3code-grok-activity.ts';
export type {ModelPricingSnapshot} from '../model-pricing-service.ts';
export type { ExchangeRateSnapshot } from './currency.ts';
import type { ApiAccountProfile,CreateApiAccountInput } from '../api-accounts.ts';
export type { ApiAccountStatus } from '../api-account-sync.ts';
export type { ApiAccountProfile,CreateApiAccountInput } from '../api-accounts.ts';
import type { ChatGptActivitySummary, ChatGptImportResult } from '../chatgpt-import.ts';
export type { ChatGptActivitySummary, ChatGptImportResult } from '../chatgpt-import.ts';
export type { ConnectorDefinition } from './connectors.ts';
import type { SubscriptionLedgerState, SubscriptionProfile, SubscriptionProfileInput, SubscriptionReading, SubscriptionReadingInput } from './subscription-ledger-types.ts';
export type { SubscriptionLedgerState, SubscriptionProfile, SubscriptionProfileInput, SubscriptionReading, SubscriptionReadingInput } from './subscription-ledger-types.ts';
export type { SubscriptionSnapshot, SubscriptionSnapshotInput } from './subscription-types.ts';

export { REFRESH_INTERVAL_OPTIONS, THEME_OPTIONS, defaultDesktopSettings } from '../settings.ts';
export {
  DEFAULT_KIRO_CREDIT_ESTIMATION,
  isValidKiroUsdPerCredit,
  KIRO_CACHE_HIT_RATE_MAX,
  KIRO_CODING_INPUT_PER_OUTPUT,
  KIRO_USD_PER_CREDIT_MAX,
} from '../../metrics/kiro-credit-estimate.ts';
export type { KiroCreditEstimationMode } from '../../metrics/kiro-credit-estimate.ts';
export type { DesktopCurrency, DesktopTheme, DisplayDensity, ManualModelPriceOverride } from '../settings.ts';
export type { DashboardSnapshot, DashboardSnapshotQuery, RefreshState };
export type { DesktopSettingsPatch, DesktopSettingsV1, CredentialStatus, DesktopCredentialName };

export type ProviderConnectionTestState =
  | 'connected'
  | 'unauthorized'
  | 'permission_missing'
  | 'rate_limited'
  | 'offline'
  | 'configuration_required'
  | 'unavailable'
  | 'error';

export type ProviderConnectionTestLane = 'provider_usage' | 'quota' | 'balance' | 'billing';

export interface ProviderConnectionTestCheck {
  readonly lane: ProviderConnectionTestLane;
  readonly status: 'ok' | 'empty' | 'partial' | 'failed';
}

export interface ProviderConnectionTestResult {
  readonly state: ProviderConnectionTestState;
  readonly message: string;
  readonly checkedAt: string;
  readonly checks: readonly ProviderConnectionTestCheck[];
}

export const PRELOAD_BRIDGE_METHODS = [
  'getSnapshot',
  'refreshNow',
  'getRefreshState',
  'subscribeRefreshState',
  'getAppInfo',
  'getSettings',
  'updateSettings',
  'getCredentialStatuses',
  'openCredentialWindow',
  'clearCredential',
  'openDataFolder',
  'getSubscriptionSnapshots',
  'addSubscriptionSnapshot',
  'getSubscriptionLedger',
  'createSubscriptionProfile',
  'addSubscriptionReading',
  'getConnectorCatalog',
  'getChatGptActivity',
  'importChatGptExport',
  'listApiAccounts',
  'createApiAccount',
  'setApiAccountEnabled',
  'openApiAccountCredentialWindow',
  'clearApiAccountCredential',
  'syncApiAccount',
  'getModelPricing',
  'refreshModelPricing',
  'getExchangeRate',
  'refreshExchangeRate',
  'getT3CodeGrokActivity',
  'listHistoricalPins',
  'addHistoricalPin',
] as const;

export const IPC_CHANNELS = {
  getSnapshot: 'aiuh:get-snapshot',
  refreshNow: 'aiuh:refresh-now',
  getRefreshState: 'aiuh:get-refresh-state',
  refreshState: 'aiuh:refresh-state',
  getAppInfo: 'aiuh:get-app-info',
  getSettings: 'aiuh:get-settings',
  updateSettings: 'aiuh:update-settings',
  getCredentialStatuses: 'aiuh:get-credential-statuses',
  openCredentialWindow: 'aiuh:open-credential-window',
  clearCredential: 'aiuh:clear-credential',
  openDataFolder: 'aiuh:open-data-folder',
  getSubscriptionSnapshots: 'aiuh:get-subscription-snapshots',
  addSubscriptionSnapshot: 'aiuh:add-subscription-snapshot',
  getSubscriptionLedger: 'aiuh:get-subscription-ledger',
  createSubscriptionProfile: 'aiuh:create-subscription-profile',
  addSubscriptionReading: 'aiuh:add-subscription-reading',
  getConnectorCatalog: 'aiuh:get-connector-catalog',
  getChatGptActivity: 'aiuh:get-chatgpt-activity',
  importChatGptExport: 'aiuh:import-chatgpt-export',
  listApiAccounts: 'aiuh:list-api-accounts',
  createApiAccount: 'aiuh:create-api-account',
  setApiAccountEnabled: 'aiuh:set-api-account-enabled',
  openApiAccountCredentialWindow: 'aiuh:open-api-account-credential',
  clearApiAccountCredential: 'aiuh:clear-api-account-credential',
  syncApiAccount: 'aiuh:sync-api-account',
  getModelPricing: 'aiuh:get-model-pricing',
  refreshModelPricing: 'aiuh:refresh-model-pricing',
  getExchangeRate: 'aiuh:get-exchange-rate',
  refreshExchangeRate: 'aiuh:refresh-exchange-rate',
  getT3CodeGrokActivity: 'aiuh:get-t3code-grok-activity',
  listHistoricalPins: 'aiuh:list-historical-pins',
  addHistoricalPin: 'aiuh:add-historical-pin',
} as const;

/**
 * Diagnostics the Settings page may see. Paths exist only here, through this
 * explicit contract; they are never put into error messages or logs.
 */
export interface DesktopAppInfo {
  readonly name: string;
  readonly version: string;
  readonly rangeLabel: string;
  readonly timeZone?: string;
  readonly dataDir: string;
  readonly databasePath: string;
  readonly schemaVersion: number;
}

export interface AiUsageHubBridge {
  getSnapshot(query?: DashboardSnapshotQuery): Promise<DashboardSnapshot>;
  refreshNow(): Promise<RefreshState>;
  getRefreshState(): Promise<RefreshState>;
  subscribeRefreshState(listener: (state: RefreshState) => void): () => void;
  getAppInfo(): Promise<DesktopAppInfo>;
  getSettings(): Promise<DesktopSettingsV1>;
  updateSettings(patch: DesktopSettingsPatch): Promise<DesktopSettingsV1>;
  getCredentialStatuses(): Promise<readonly CredentialStatus[]>;
  openCredentialWindow(name: DesktopCredentialName): Promise<void>;
  clearCredential(name: DesktopCredentialName): Promise<CredentialStatus>;
  openDataFolder(): Promise<void>;
  getSubscriptionSnapshots(): Promise<readonly SubscriptionSnapshot[]>;
  addSubscriptionSnapshot(input: SubscriptionSnapshotInput): Promise<SubscriptionSnapshot>;
  getSubscriptionLedger(): Promise<SubscriptionLedgerState>;
  createSubscriptionProfile(input: SubscriptionProfileInput): Promise<SubscriptionProfile>;
  addSubscriptionReading(input: SubscriptionReadingInput): Promise<SubscriptionReading>;
  getConnectorCatalog(): Promise<readonly ConnectorDefinition[]>;
  getChatGptActivity(): Promise<ChatGptActivitySummary>;
  importChatGptExport(accountAlias: string): Promise<ChatGptImportResult | {readonly status:'cancelled'}>;
  listApiAccounts(): Promise<readonly ApiAccountStatus[]>;
  createApiAccount(input: CreateApiAccountInput): Promise<ApiAccountProfile>;
  setApiAccountEnabled(id:string,enabled:boolean): Promise<ApiAccountProfile>;
  openApiAccountCredentialWindow(id:string): Promise<void>;
  clearApiAccountCredential(id:string): Promise<ApiAccountStatus>;
  syncApiAccount(id:string): Promise<ApiAccountStatus>;
  getModelPricing(): Promise<ModelPricingSnapshot>;
  refreshModelPricing(): Promise<ModelPricingSnapshot>;
  getExchangeRate(): Promise<ExchangeRateSnapshot>;
  refreshExchangeRate(): Promise<ExchangeRateSnapshot>;
  getT3CodeGrokActivity():Promise<T3CodeGrokActivity>;
  listHistoricalPins(): Promise<unknown>;
  addHistoricalPin(input: unknown): Promise<unknown>;
}

declare global {
  interface Window {
    aiUsageHub: AiUsageHubBridge;
  }
}

export {};
