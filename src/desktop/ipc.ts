/**
 * IPC boundary: sender validation, argument validation, public error shaping.
 *
 * Invalid payloads and untrusted senders fail closed, and nothing crossing to the
 * renderer carries environment contents, filesystem paths, stack frames or raw
 * runtime error text.
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDateKey } from '../domain/grain.ts';
import type { DashboardSnapshot, DashboardSnapshotQuery } from '../application/snapshot.ts';
import type { RefreshState } from '../application/runtime.ts';
import type { DesktopAppInfo } from './shared/protocol.ts';
import { IPC_CHANNELS } from './shared/protocol.ts';
import { publicDesktopSettings } from './settings.ts';
import { INVALID_SETTINGS_PATCH } from './settings.ts';
import type { DesktopSettingsV1 } from './settings.ts';
import { CREDENTIAL_STORE_FAILED, INVALID_CREDENTIAL_REQUEST, SECURE_STORAGE_UNAVAILABLE } from './credentials.ts';
import type { CredentialStatus } from './credentials.ts';
import { INVALID_SUBSCRIPTION_ENTRY } from './subscription-store.ts';
import { LEDGER_INPUT_ERROR, LEDGER_ERROR } from './subscription-ledger.ts';
import { IMPORT_ERROR, validActivityAlias } from './chatgpt-import.ts';
import { API_ACCOUNT_ERROR, API_ACCOUNT_STORE_ERROR, isApiAccountId, parseCreateApiAccount } from './api-accounts.ts';
import type { ApiAccountProfile } from './api-accounts.ts';
import { API_ACCOUNT_SECRET_ERROR } from './api-account-secrets.ts';
import { API_ACCOUNT_SYNC_ERROR } from './api-account-sync.ts';
import type { ModelPricingSnapshot } from './model-pricing-service.ts';
import type { ExchangeRateSnapshot } from './shared/currency.ts';
import type {T3CodeGrokActivity} from './t3code-grok-activity.ts';
import type { ApiAccountStatus } from './api-account-sync.ts';
import type { ChatGptActivitySummary, ChatGptImportResult } from './chatgpt-import.ts';
import type { ConnectorDefinition } from './shared/connectors.ts';
import type { SubscriptionLedgerState, SubscriptionProfile, SubscriptionReading } from './shared/subscription-ledger-types.ts';
import type { SubscriptionSnapshot } from './shared/subscription-types.ts';

export { IPC_CHANNELS };

export const parseSnapshotQuery = (input: unknown): DashboardSnapshotQuery => {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid snapshot query');
  }
  const record = input as Record<string, unknown>;
  const allowed = new Set(['from', 'to', 'agents']);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error('invalid snapshot query');
  }
  const from = record['from'];
  const to = record['to'];
  const agents = record['agents'];
  if (from !== undefined && (typeof from !== 'string' || !isDateKey(from))) {
    throw new Error('invalid snapshot query');
  }
  if (to !== undefined && (typeof to !== 'string' || !isDateKey(to))) {
    throw new Error('invalid snapshot query');
  }
  if (agents !== undefined) {
    if (!Array.isArray(agents) || agents.some((agent) => typeof agent !== 'string' || agent.length === 0)) {
      throw new Error('invalid snapshot query');
    }
  }
  return {
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(agents === undefined ? {} : { agents: agents as string[] }),
  };
};

export const assertIpcArity = (args: readonly unknown[], max = 1): void => {
  if (args.length > max) throw new Error('invalid snapshot query');
};

/** A missing or extra argument on a D4 product method is an invalid request. */
export const INVALID_REQUEST = 'invalid request';

/**
 * Exact-arity guard for the D4 methods: the renderer must send precisely the
 * documented arguments, no more and no fewer.
 */
export const assertIpcArityExact = (args: readonly unknown[], expected: number, message: string): void => {
  if (args.length !== expected) throw new Error(message);
};

/**
 * The only error texts that may cross to the renderer: this application's own
 * fixed messages. Everything else — an operating-system error, a database
 * message, a stack fragment — is replaced by 'Operation failed', so no
 * unexpected text (paths, environment contents, payloads) can escape.
 */
export const PUBLIC_IPC_MESSAGES: ReadonlySet<string> = new Set([
  'invalid snapshot query',
  'untrusted ipc sender',
  INVALID_REQUEST,
  INVALID_SETTINGS_PATCH,
  INVALID_CREDENTIAL_REQUEST,
  INVALID_SUBSCRIPTION_ENTRY,
  LEDGER_INPUT_ERROR,
  LEDGER_ERROR,
  IMPORT_ERROR,
  API_ACCOUNT_ERROR,
  API_ACCOUNT_STORE_ERROR,
  API_ACCOUNT_SECRET_ERROR,
  API_ACCOUNT_SYNC_ERROR,
  'Subscription already exists',
  SECURE_STORAGE_UNAVAILABLE,
  CREDENTIAL_STORE_FAILED,
  'could not open the data folder',
]);

export const publicIpcError = (error: unknown): string => {
  if (!(error instanceof Error)) return 'Operation failed';
  const text = error.message.replace(/\s+/g, ' ').trim();
  if (text.length > 0 && text.length <= 200 && PUBLIC_IPC_MESSAGES.has(text)) return text;
  return 'Operation failed';
};

/** The only refresh failures whose message is ours and safe to render verbatim. */
const PUBLIC_REFRESH_MESSAGES: ReadonlySet<string> = new Set(['runtime is closed']);

export const PUBLIC_REFRESH_ERROR_MESSAGE = 'Refresh failed';

/**
 * Renderer-visible refresh failure text. Internal error messages stay internal:
 * anything that is not one of this application's own fixed messages is replaced,
 * so provider errors, credential values, filesystem paths and stacks cannot cross
 * the boundary. The surrounding state (status, timestamps) is preserved, so a
 * failed refresh is still reported as failed.
 */
export const publicRefreshErrorMessage = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const text = raw.replace(/\s+/g, ' ').trim();
  return PUBLIC_REFRESH_MESSAGES.has(text) ? text : PUBLIC_REFRESH_ERROR_MESSAGE;
};

/** The public shape of a refresh state; the internal error text is dropped here. */
export const publicRefreshState = (state: RefreshState): RefreshState => ({
  status: state.status,
  ...(state.startedAt === undefined ? {} : { startedAt: state.startedAt }),
  ...(state.finishedAt === undefined ? {} : { finishedAt: state.finishedAt }),
  ...(state.errorMessage === undefined ? {} : { errorMessage: publicRefreshErrorMessage(state.errorMessage) }),
});

/** Pushes one sanitized refresh state into the renderer-facing sink. */
export const publishRefreshState = (state: RefreshState, send: (state: RefreshState) => void): void => {
  send(publicRefreshState(state));
};

export interface IpcSenderLike {
  readonly id: number;
  isDestroyed(): boolean;
}

export interface IpcFrameLike {
  readonly url: string;
  readonly parent: unknown;
  readonly detached?: boolean | undefined;
}

/** The subset of an Electron invoke event the sender policy reads. */
export interface IpcInvokeEventLike {
  readonly sender?: IpcSenderLike | null | undefined;
  readonly senderFrame?: IpcFrameLike | null | undefined;
}

export interface TrustedSenderPolicy {
  readonly webContentsId: number | undefined;
  readonly entryUrl: string;
}

/**
 * The renderer entry constant is a URL in development and a filesystem path in a
 * packaged build, so both forms are normalised to a URL before any comparison.
 */
export const toEntryUrl = (entry: string): string =>
  /^[a-zA-Z]:[\\/]/.test(entry) || entry.startsWith('\\\\') || entry.startsWith('/')
    ? pathToFileURL(entry).href
    : entry;

/**
 * Frame URLs that may send privileged IPC. A packaged build trusts only its own
 * `file:` bundle document, and a development build trusts only the configured
 * development server origin. Remote, `about:`, `data:` and `blob:` documents are
 * never trusted.
 */
export const isTrustedSenderFrameUrl = (frameUrl: string, entryUrl: string): boolean => {
  if (frameUrl === '') return false;
  let frame: URL;
  let entry: URL;
  try {
    frame = new URL(frameUrl);
    entry = new URL(toEntryUrl(entryUrl));
  } catch {
    return false;
  }
  if (frame.protocol === 'file:') {
    if (entry.protocol !== 'file:') return false;
    try {
      const canonical = (url: URL): string => {
        const resolved = path.resolve(fileURLToPath(url));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      return canonical(frame) === canonical(entry);
    } catch {
      return false;
    }
  }
  if (frame.protocol !== 'http:' && frame.protocol !== 'https:') return false;
  if (entry.protocol !== 'http:' && entry.protocol !== 'https:') return false;
  return entry.protocol === frame.protocol && entry.host === frame.host;
};

/**
 * A privileged IPC request is trusted only when it comes from the main frame of
 * the single application window. Another WebContents, a child frame, a detached
 * frame, a destroyed sender, or a window that does not exist yet all fail closed.
 */
export const isTrustedIpcSender = (event: IpcInvokeEventLike, policy: TrustedSenderPolicy): boolean => {
  const sender = event.sender;
  const frame = event.senderFrame;
  if (!sender || !frame) return false;
  if (policy.webContentsId === undefined || sender.id !== policy.webContentsId) return false;
  if (sender.isDestroyed()) return false;
  if (frame.parent !== null) return false;
  if (frame.detached === true) return false;
  return isTrustedSenderFrameUrl(frame.url, policy.entryUrl);
};

export const assertTrustedIpcSender = (event: IpcInvokeEventLike, policy: TrustedSenderPolicy): void => {
  if (!isTrustedIpcSender(event, policy)) throw new Error('untrusted ipc sender');
};

export interface DesktopIpcHost {
  handle(channel: string, listener: (event: IpcInvokeEventLike, ...args: unknown[]) => unknown): void;
}

export interface DesktopIpcRuntime {
  getSnapshot(query: DashboardSnapshotQuery): DashboardSnapshot;
  refreshNow(): Promise<RefreshState>;
  getRefreshState(): RefreshState;
  listHistoricalPins?(): unknown;
  addHistoricalPin?(input: unknown): unknown;
}

export interface DesktopIpcSettings {
  /** The current complete settings; the renderer never sees anything else. */
  get(): DesktopSettingsV1;
  /** Validates a strict patch, writes atomically, applies it, returns the result. */
  update(patch: unknown): Promise<DesktopSettingsV1>;
}

export interface DesktopIpcCredentials {
  statuses(): readonly CredentialStatus[];
  /** Opens the isolated native entry surface; no credential value crosses here. */
  open(name: unknown): Promise<void>;
  clear(name: unknown): Promise<CredentialStatus>;
}

export interface DesktopIpcSubscriptionStore {
  list(): readonly SubscriptionSnapshot[];
  add(input: unknown): Promise<SubscriptionSnapshot>;
}

export interface DesktopIpcLedgerStore {
  state(): SubscriptionLedgerState;
  createProfile(input: unknown): Promise<SubscriptionProfile>;
  addReading(input: unknown): Promise<SubscriptionReading>;
}

export interface DesktopIpcActivity {
  catalog(): readonly ConnectorDefinition[];
  summary(): ChatGptActivitySummary;
  importZip(accountAlias: string): Promise<ChatGptImportResult | {readonly status:'cancelled'}>;
}
export interface DesktopIpcT3CodeGrok {
  get():T3CodeGrokActivity;
}
export interface DesktopIpcModelPricing {
  get():Promise<ModelPricingSnapshot>;
  refresh():Promise<ModelPricingSnapshot>;
}
export interface DesktopIpcExchangeRate {
  get(): Promise<ExchangeRateSnapshot>;
  refresh(): Promise<ExchangeRateSnapshot>;
}
export interface DesktopIpcApiAccounts {
  list():readonly ApiAccountStatus[];
  create(input:unknown):Promise<ApiAccountProfile>;
  enabled(id:unknown,value:unknown):Promise<ApiAccountProfile>;
  openCredential(id:unknown):Promise<void>;
  clearCredential(id:unknown):Promise<ApiAccountStatus>;
  sync(id:unknown):Promise<ApiAccountStatus>;
}

export interface DesktopIpcDependencies {
  readonly runtime: DesktopIpcRuntime;
  readonly trustedSender: () => TrustedSenderPolicy;
  readonly appInfo: () => DesktopAppInfo;
  readonly settings: DesktopIpcSettings;
  readonly credentials: DesktopIpcCredentials;
  readonly subscriptions?: DesktopIpcSubscriptionStore;
  readonly subscriptionLedger?: DesktopIpcLedgerStore;
  readonly activity?: DesktopIpcActivity;
  readonly apiAccounts?: DesktopIpcApiAccounts;
  readonly modelPricing?: DesktopIpcModelPricing;
  readonly exchangeRate?: DesktopIpcExchangeRate;
  readonly t3CodeGrok?:DesktopIpcT3CodeGrok;
  /** Opens only the application's own data directory; takes no arguments. */
  readonly openDataFolder: () => Promise<void>;
}

/**
 * Registers the whole privileged surface: exactly the channels the preload
 * bridge exposes — the D1/D2 refresh and snapshot methods plus the D4 settings,
 * credential and diagnostics methods — each guarded by the sender policy before
 * any argument is read and each returning already-public values. There is no
 * generic invoke, no filesystem, environment, database or encryption method and
 * no way to read a stored credential value back out.
 */
export const registerDesktopIpc = (host: DesktopIpcHost, dependencies: DesktopIpcDependencies): void => {
  const guard = (event: IpcInvokeEventLike): void => assertTrustedIpcSender(event, dependencies.trustedSender());

  host.handle(IPC_CHANNELS.getSnapshot, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArity(args);
      const query = parseSnapshotQuery(args[0]);
      return dependencies.runtime.getSnapshot(query);
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.refreshNow, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArity(args, 0);
      return publicRefreshState(await dependencies.runtime.refreshNow());
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.getRefreshState, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArity(args, 0);
      return publicRefreshState(dependencies.runtime.getRefreshState());
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.getAppInfo, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArity(args, 0);
      return dependencies.appInfo();
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.getSettings, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      return publicDesktopSettings(dependencies.settings.get());
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.updateSettings, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, INVALID_SETTINGS_PATCH);
      // Validation happens inside the store; an invalid patch throws before
      // anything is written, so a bad payload can never be half-applied.
      return await dependencies.settings.update(args[0]);
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.getCredentialStatuses, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      return dependencies.credentials.statuses().map((status) => ({
        name: status.name,
        configured: status.configured,
        source: status.source,
      }));
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.openCredentialWindow, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, INVALID_CREDENTIAL_REQUEST);
      await dependencies.credentials.open(args[0]);
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.clearCredential, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, INVALID_CREDENTIAL_REQUEST);
      return await dependencies.credentials.clear(args[0]);
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.getSubscriptionSnapshots, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      if (!dependencies.subscriptions) throw new Error(INVALID_REQUEST);
      return dependencies.subscriptions.list();
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.addSubscriptionSnapshot, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, INVALID_SUBSCRIPTION_ENTRY);
      if (!dependencies.subscriptions) throw new Error(INVALID_REQUEST);
      return await dependencies.subscriptions.add(args[0]);
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(IPC_CHANNELS.getSubscriptionLedger, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      if (!dependencies.subscriptionLedger) throw new Error(LEDGER_ERROR);
      return dependencies.subscriptionLedger.state();
    } catch (error) { throw new Error(publicIpcError(error)); }
  });

  host.handle(IPC_CHANNELS.createSubscriptionProfile, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, LEDGER_INPUT_ERROR);
      if (!dependencies.subscriptionLedger) throw new Error(LEDGER_ERROR);
      return await dependencies.subscriptionLedger.createProfile(args[0]);
    } catch (error) { throw new Error(publicIpcError(error)); }
  });

  host.handle(IPC_CHANNELS.addSubscriptionReading, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, LEDGER_INPUT_ERROR);
      if (!dependencies.subscriptionLedger) throw new Error(LEDGER_ERROR);
      return await dependencies.subscriptionLedger.addReading(args[0]);
    } catch (error) { throw new Error(publicIpcError(error)); }
  });

  host.handle(IPC_CHANNELS.getConnectorCatalog, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      if (!dependencies.activity) throw new Error(INVALID_REQUEST);
      return dependencies.activity.catalog();
    } catch (error) { throw new Error(publicIpcError(error)); }
  });

  host.handle(IPC_CHANNELS.getChatGptActivity, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      if (!dependencies.activity) throw new Error(INVALID_REQUEST);
      return dependencies.activity.summary();
    } catch (error) { throw new Error(publicIpcError(error)); }
  });

  host.handle(IPC_CHANNELS.importChatGptExport, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, IMPORT_ERROR);
      if (!validActivityAlias(args[0]) || !dependencies.activity) throw new Error(IMPORT_ERROR);
      // The native dialog selects the archive; renderer cannot supply filesystem paths.
      return await dependencies.activity.importZip(args[0]);
    } catch (error) { throw new Error(publicIpcError(error)); }
  });

  host.handle(IPC_CHANNELS.listApiAccounts, async (event,...args)=>{
    try{
      guard(event);assertIpcArityExact(args,0,API_ACCOUNT_ERROR);
      if(!dependencies.apiAccounts)throw new Error(API_ACCOUNT_STORE_ERROR);
      return dependencies.apiAccounts.list();
    }catch(error){throw new Error(publicIpcError(error));}
  });
  host.handle(IPC_CHANNELS.createApiAccount, async (event,...args)=>{
    try{
      guard(event);assertIpcArityExact(args,1,API_ACCOUNT_ERROR);
      if(!dependencies.apiAccounts)throw new Error(API_ACCOUNT_STORE_ERROR);
      return await dependencies.apiAccounts.create(parseCreateApiAccount(args[0]));
    }catch(error){throw new Error(publicIpcError(error));}
  });
  host.handle(IPC_CHANNELS.setApiAccountEnabled, async (event,...args)=>{
    try{
      guard(event);assertIpcArityExact(args,2,API_ACCOUNT_ERROR);
      if(!isApiAccountId(args[0])||typeof args[1]!=='boolean')throw new Error(API_ACCOUNT_ERROR);
      if(!dependencies.apiAccounts)throw new Error(API_ACCOUNT_STORE_ERROR);
      return await dependencies.apiAccounts.enabled(args[0],args[1]);
    }catch(error){throw new Error(publicIpcError(error));}
  });
  host.handle(IPC_CHANNELS.openApiAccountCredentialWindow, async (event,...args)=>{
    try{
      guard(event);assertIpcArityExact(args,1,API_ACCOUNT_ERROR);
      if(!isApiAccountId(args[0]))throw new Error(API_ACCOUNT_ERROR);
      if(!dependencies.apiAccounts)throw new Error(API_ACCOUNT_STORE_ERROR);
      return await dependencies.apiAccounts.openCredential(args[0]);
    }catch(error){throw new Error(publicIpcError(error));}
  });
  host.handle(IPC_CHANNELS.clearApiAccountCredential, async (event,...args)=>{
    try{
      guard(event);assertIpcArityExact(args,1,API_ACCOUNT_ERROR);
      if(!isApiAccountId(args[0]))throw new Error(API_ACCOUNT_ERROR);
      if(!dependencies.apiAccounts)throw new Error(API_ACCOUNT_STORE_ERROR);
      return await dependencies.apiAccounts.clearCredential(args[0]);
    }catch(error){throw new Error(publicIpcError(error));}
  });
  host.handle(IPC_CHANNELS.syncApiAccount, async (event,...args)=>{
    try{
      guard(event);assertIpcArityExact(args,1,API_ACCOUNT_ERROR);
      if(!isApiAccountId(args[0]))throw new Error(API_ACCOUNT_ERROR);
      if(!dependencies.apiAccounts)throw new Error(API_ACCOUNT_STORE_ERROR);
      return await dependencies.apiAccounts.sync(args[0]);
    }catch(error){throw new Error(publicIpcError(error));}
  });

  host.handle(IPC_CHANNELS.getT3CodeGrokActivity, async(event,...args)=>{
    try{
      guard(event);assertIpcArityExact(args,0,INVALID_REQUEST);
      if(!dependencies.t3CodeGrok)throw new Error(INVALID_REQUEST);
      return dependencies.t3CodeGrok.get();
    }catch(error){throw new Error(publicIpcError(error));}
  });
  host.handle(IPC_CHANNELS.getModelPricing,async(event,...args)=>{
    try{guard(event);assertIpcArityExact(args,0,INVALID_REQUEST);
      if(!dependencies.modelPricing)throw new Error(INVALID_REQUEST);
      return await dependencies.modelPricing.get();
    }catch(error){throw new Error(publicIpcError(error));}
  });
  host.handle(IPC_CHANNELS.refreshModelPricing,async(event,...args)=>{
    try{guard(event);assertIpcArityExact(args,0,INVALID_REQUEST);
      if(!dependencies.modelPricing)throw new Error(INVALID_REQUEST);
      return await dependencies.modelPricing.refresh();
    }catch(error){throw new Error(publicIpcError(error));}
  });
  host.handle(IPC_CHANNELS.getExchangeRate, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      if (!dependencies.exchangeRate) throw new Error(INVALID_REQUEST);
      return await dependencies.exchangeRate.get();
    } catch (error) { throw new Error(publicIpcError(error)); }
  });
  host.handle(IPC_CHANNELS.refreshExchangeRate, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      if (!dependencies.exchangeRate) throw new Error(INVALID_REQUEST);
      return await dependencies.exchangeRate.refresh();
    } catch (error) { throw new Error(publicIpcError(error)); }
  });
  host.handle(IPC_CHANNELS.listHistoricalPins, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      if (!dependencies.runtime.listHistoricalPins) throw new Error(INVALID_REQUEST);
      return dependencies.runtime.listHistoricalPins();
    } catch (error) { throw new Error(publicIpcError(error)); }
  });
  host.handle(IPC_CHANNELS.addHistoricalPin, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, INVALID_REQUEST);
      if (!dependencies.runtime.addHistoricalPin) throw new Error(INVALID_REQUEST);
      return dependencies.runtime.addHistoricalPin(args[0]);
    } catch (error) { throw new Error(publicIpcError(error)); }
  });

  host.handle(IPC_CHANNELS.openDataFolder, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      await dependencies.openDataFolder();
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });
};
