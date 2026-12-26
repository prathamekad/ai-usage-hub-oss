import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IPC_CHANNELS,
  isTrustedIpcSender,
  isTrustedSenderFrameUrl,
  parseSnapshotQuery,
  publicIpcError,
  publicRefreshErrorMessage,
  publicRefreshState,
  publishRefreshState,
  registerDesktopIpc,
  toEntryUrl,
} from '../src/desktop/ipc.ts';
import type { DesktopIpcHost, IpcInvokeEventLike, TrustedSenderPolicy } from '../src/desktop/ipc.ts';
import type { DashboardSnapshot, RefreshState } from '../src/desktop/shared/protocol.ts';
import { defaultDesktopSettings, parseDesktopSettingsPatch } from '../src/desktop/settings.ts';
import { DESKTOP_CREDENTIAL_NAMES } from '../src/desktop/credentials.ts';
import type { CredentialStatus } from '../src/desktop/credentials.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SETTINGS_DEFAULTS = defaultDesktopSettings({ offline: false });

/** D4 dependencies for the shared registration assertions. */
const D4_DEPENDENCIES = {
  settings: {
    get: () => SETTINGS_DEFAULTS,
    update: async (patch: unknown) => parseDesktopSettingsPatch(patch, SETTINGS_DEFAULTS),
  },
  credentials: {
    statuses: (): readonly CredentialStatus[] =>
      DESKTOP_CREDENTIAL_NAMES.map((name) => ({ name, configured: false, source: 'missing' as const })),
    open: async (): Promise<void> => undefined,
    clear: async (): Promise<CredentialStatus> => ({
      name: DESKTOP_CREDENTIAL_NAMES[0],
      configured: false,
      source: 'missing',
    }),
  },
  openDataFolder: async (): Promise<void> => undefined,
};

test('invalid snapshot query arguments fail closed', () => {
  assert.deepEqual(parseSnapshotQuery(undefined), {});
  assert.deepEqual(parseSnapshotQuery(null), {});
  assert.throws(() => parseSnapshotQuery('last-week'));
  assert.throws(() => parseSnapshotQuery(1));
  assert.throws(() => parseSnapshotQuery(['2026-09-21']));
  assert.throws(() => parseSnapshotQuery({ from: 'yesterday' }));
  assert.throws(() => parseSnapshotQuery({ to: '09/27/2026' }));
  assert.throws(() => parseSnapshotQuery({ extra: '1' }));
  assert.throws(() => parseSnapshotQuery({ agents: 'claude' }));
  assert.throws(() => parseSnapshotQuery({ agents: [1] }));
  assert.deepEqual(parseSnapshotQuery({ from: '2026-09-21', to: '2026-09-27', agents: ['claude'] }), {
    from: '2026-09-21',
    to: '2026-09-27',
    agents: ['claude'],
  });
});

test('IPC errors are sanitized and never include environment contents', () => {
  const envLeak = publicIpcError(new Error(`missing ${JSON.stringify(process.env)}`));
  assert.equal(envLeak.includes('PATH='), false);
  assert.equal(envLeak.toLowerCase().includes('process.env'), false);
  const generic = publicIpcError({ surprise: true });
  assert.equal(generic, 'Operation failed');
  const long = publicIpcError(new Error('x'.repeat(500)));
  assert.equal(long.length <= 200, true);
});

const DEV_ENTRY = 'http://localhost:3000/main_window/index.html';
const PACKAGED_ROOT = process.platform === 'win32'
  ? 'C:/Users/example/Desktop/AI-Usage-Hub/app/out/AI Usage Hub-win32-x64/resources/app/.webpack/renderer'
  : '/Users/example/Desktop/AI-Usage-Hub/app/out/AI Usage Hub-darwin-arm64/resources/app/.webpack/renderer';
const PACKAGED_ENTRY = `${PACKAGED_ROOT}/main_window/index.html`;
const PACKAGED_FRAME_URL = process.platform === 'win32'
  ? 'file:///C:/Users/example/Desktop/AI-Usage-Hub/app/out/AI%20Usage%20Hub-win32-x64/resources/app/.webpack/renderer/main_window/index.html'
  : 'file:///Users/example/Desktop/AI-Usage-Hub/app/out/AI%20Usage%20Hub-darwin-arm64/resources/app/.webpack/renderer/main_window/index.html';
const PACKAGED_CREDENTIAL_URL = process.platform === 'win32'
  ? 'file:///C:/Users/example/Desktop/AI-Usage-Hub/app/out/AI%20Usage%20Hub-win32-x64/resources/app/.webpack/renderer/credential_window/index.html'
  : 'file:///Users/example/Desktop/AI-Usage-Hub/app/out/AI%20Usage%20Hub-darwin-arm64/resources/app/.webpack/renderer/credential_window/index.html';
const TRUSTED_ID = 7;

const trustedPolicy = (overrides: Partial<TrustedSenderPolicy> = {}): TrustedSenderPolicy => ({
  webContentsId: TRUSTED_ID,
  entryUrl: DEV_ENTRY,
  ...overrides,
});

const senderEvent = (
  options: {
    senderId?: number;
    destroyed?: boolean;
    frameUrl?: string;
    parent?: unknown;
    detached?: boolean;
    noSender?: boolean;
    noFrame?: boolean;
  } = {},
): IpcInvokeEventLike => ({
  sender: options.noSender === true ? null : { id: options.senderId ?? TRUSTED_ID, isDestroyed: () => options.destroyed === true },
  senderFrame:
    options.noFrame === true
      ? null
      : {
          url: options.frameUrl ?? DEV_ENTRY,
          parent: 'parent' in options ? options.parent : null,
          ...(options.detached === undefined ? {} : { detached: options.detached }),
        },
});

type Handler = (event: IpcInvokeEventLike, ...args: unknown[]) => unknown;

const recordingHost = (): DesktopIpcHost & { handlers: Map<string, Handler> } => {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
  };
};

/** Synthetic markers: none of these may cross to the renderer. */
const SYNTHETIC_SECRETS = {
  environment: 'PATH=C:\\Users\\example\\AppData\\Local\\Programs',
  credential: 'sk-live-EXAMPLENOTAREALKEY0123456789',
  provider: 'provider error: 401 Unauthorized for organization org_EXAMPLE',
  sensitivePath: 'C:\\Users\\example\\AppData\\Local\\hermes\\secrets.json',
  stack: 'at collect (C:\\Users\\example\\Desktop\\AI-Usage-Hub\\app\\src\\collectors\\xai\\client.ts:42:11)',
};

const RAW_RUNTIME_ERROR = Object.values(SYNTHETIC_SECRETS).join(' | ');

test('only the application window main frame is a trusted IPC sender', () => {
  assert.equal(isTrustedIpcSender(senderEvent(), trustedPolicy()), true);
  assert.equal(isTrustedIpcSender(senderEvent({ senderId: 99 }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ destroyed: true }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ noSender: true }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ noFrame: true }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ parent: {} }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ parent: undefined }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ detached: true }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ frameUrl: 'https://example.com/' }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ frameUrl: 'about:blank' }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ frameUrl: 'data:text/html,<html></html>' }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ frameUrl: 'file:///C:/Windows/win.ini' }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ frameUrl: 'http://localhost:4000/main_window/index.html' }), trustedPolicy()), false);
  assert.equal(isTrustedIpcSender(senderEvent({ frameUrl: 'https://localhost:3000/main_window/index.html' }), trustedPolicy()), false);
  // no window exists yet: nothing can be trusted
  assert.equal(isTrustedIpcSender(senderEvent(), trustedPolicy({ webContentsId: undefined })), false);
  // packaged builds load the bundled file: document and receive a filesystem path constant
  const packaged = trustedPolicy({ entryUrl: PACKAGED_ENTRY });
  const packagedFrame = PACKAGED_FRAME_URL;
  assert.equal(isTrustedIpcSender(senderEvent({ frameUrl: packagedFrame }), packaged), true);
  assert.equal(isTrustedIpcSender(senderEvent({ frameUrl: DEV_ENTRY }), packaged), false);
  assert.equal(isTrustedIpcSender(senderEvent({ frameUrl: packagedFrame }), trustedPolicy()), false);
});

test('the packaged entry constant is normalised from a filesystem path to a file URL', () => {
  assert.equal(toEntryUrl(DEV_ENTRY), DEV_ENTRY);
  const normalised = toEntryUrl(PACKAGED_ENTRY);
  assert.equal(normalised.startsWith('file:///'), true);
  assert.equal(normalised.endsWith('main_window/index.html'), true);
  const packagedFrame = PACKAGED_FRAME_URL;
  assert.equal(isTrustedSenderFrameUrl(packagedFrame, PACKAGED_ENTRY), true);
  assert.equal(
    isTrustedSenderFrameUrl('file:///C:/Windows/win.ini', PACKAGED_ENTRY),
    false,
    'a packaged WebContents must trust only the exact bundled entry document, not any file URL',
  );
  assert.equal(
    isTrustedSenderFrameUrl(
      PACKAGED_CREDENTIAL_URL,
      PACKAGED_ENTRY,
    ),
    false,
    'another packaged renderer file must not inherit this IPC trust',
  );
  assert.equal(isTrustedSenderFrameUrl('https://example.com/', PACKAGED_ENTRY), false);
  assert.equal(isTrustedSenderFrameUrl('about:blank', PACKAGED_ENTRY), false);
  assert.equal(toEntryUrl('\\\\server\\share\\index.html').startsWith('file:'), true);
});

test('privileged handlers cover exactly the narrow bridge channels and reject untrusted senders first', async () => {
  const host = recordingHost();
  const snapshotQueries: unknown[] = [];
  registerDesktopIpc(host, {
    runtime: {
      getSnapshot: (query) => {
        snapshotQueries.push(query);
        return { localUsage: {}, providerUsage: {} } as unknown as DashboardSnapshot;
      },
      refreshNow: async () => ({ status: 'ok', startedAt: 'a', finishedAt: 'b' }),
      getRefreshState: () => ({ status: 'idle' }),
    },
    trustedSender: () => trustedPolicy(),
    appInfo: () => ({
      name: 'AI Usage Hub',
      version: '0.1.0',
      rangeLabel: 'last 7 days',
      dataDir: 'C:\\data\\ai-usage-hub',
      databasePath: 'C:\\data\\ai-usage-hub\\usage.db',
      schemaVersion: 8,
    }),
    ...D4_DEPENDENCIES,
  });
  const channels = [...host.handlers.keys()].sort();
  assert.deepEqual(
    channels,
    [
      IPC_CHANNELS.getAppInfo,
      IPC_CHANNELS.getRefreshState,
      IPC_CHANNELS.getSnapshot,
      IPC_CHANNELS.refreshNow,
      IPC_CHANNELS.getSettings,
      IPC_CHANNELS.updateSettings,
      IPC_CHANNELS.getCredentialStatuses,
      IPC_CHANNELS.openCredentialWindow,
      IPC_CHANNELS.clearCredential,
      IPC_CHANNELS.openDataFolder,
      IPC_CHANNELS.getSubscriptionSnapshots,
      IPC_CHANNELS.addSubscriptionSnapshot,
      IPC_CHANNELS.getSubscriptionLedger,
      IPC_CHANNELS.createSubscriptionProfile,
      IPC_CHANNELS.addSubscriptionReading,
      IPC_CHANNELS.getConnectorCatalog,
      IPC_CHANNELS.getChatGptActivity,
      IPC_CHANNELS.importChatGptExport,
      IPC_CHANNELS.listApiAccounts,
      IPC_CHANNELS.createApiAccount,
      IPC_CHANNELS.setApiAccountEnabled,
      IPC_CHANNELS.openApiAccountCredentialWindow,
      IPC_CHANNELS.clearApiAccountCredential,
      IPC_CHANNELS.syncApiAccount,
      IPC_CHANNELS.getModelPricing,
      IPC_CHANNELS.refreshModelPricing,
      IPC_CHANNELS.getExchangeRate,
      IPC_CHANNELS.refreshExchangeRate,
      IPC_CHANNELS.getT3CodeGrokActivity,
      IPC_CHANNELS.listHistoricalPins,
      IPC_CHANNELS.addHistoricalPin,
    ].sort(),
  );
  const handler = (channel: string): Handler => host.handlers.get(channel)!;
  for (const channel of channels) {
    await assert.rejects(
      () => handler(channel)(senderEvent({ senderId: 99 }), 'x', 'y') as Promise<unknown>,
      /untrusted ipc sender/,
      `${channel} must reject another WebContents before reading arguments`,
    );
  }
  const event = senderEvent();
  assert.deepEqual(await (handler(IPC_CHANNELS.getSnapshot)(event, { from: '2026-09-21', to: '2026-09-27' }) as Promise<unknown>), {
    localUsage: {},
    providerUsage: {},
  });
  assert.deepEqual(snapshotQueries, [{ from: '2026-09-21', to: '2026-09-27' }]);
  assert.deepEqual(await (handler(IPC_CHANNELS.refreshNow)(event) as Promise<unknown>), {
    status: 'ok',
    startedAt: 'a',
    finishedAt: 'b',
  });
  assert.deepEqual(await (handler(IPC_CHANNELS.getRefreshState)(event) as Promise<unknown>), { status: 'idle' });
  assert.deepEqual(await (handler(IPC_CHANNELS.getAppInfo)(event) as Promise<unknown>), {
    name: 'AI Usage Hub',
    version: '0.1.0',
    rangeLabel: 'last 7 days',
    dataDir: 'C:\\data\\ai-usage-hub',
    databasePath: 'C:\\data\\ai-usage-hub\\usage.db',
    schemaVersion: 8,
  });
  assert.equal(
    await (handler(IPC_CHANNELS.openCredentialWindow)(
      event,
      DESKTOP_CREDENTIAL_NAMES[0],
    ) as Promise<unknown>),
    undefined,
  );
  await assert.rejects(
    () => handler(IPC_CHANNELS.getSnapshot)(event, { extra: '1' }) as Promise<unknown>,
    /invalid snapshot query/,
  );
  await assert.rejects(() => handler(IPC_CHANNELS.refreshNow)(event, 'extra') as Promise<unknown>, /invalid snapshot query/);
});

test('ChatGPT import IPC only accepts an account alias, never a renderer-supplied file path', async () => {
  const host = recordingHost();
  const selected: string[] = [];
  registerDesktopIpc(host, {
    runtime: {
      getSnapshot: () => ({}) as unknown as DashboardSnapshot,
      refreshNow: async () => ({status:'idle'}),
      getRefreshState: () => ({status:'idle'}),
    },
    trustedSender: () => trustedPolicy(),
    appInfo: () => ({
      name:'AI Usage Hub',version:'0.1.0',rangeLabel:'7 days',
      dataDir:'C:\\data',databasePath:'C:\\data\\usage.db',schemaVersion:8,
    }),
    ...D4_DEPENDENCIES,
    activity: {
      catalog: () => [],
      summary: () => ({accounts:[],daily:[],models:[],evidence:'estimated_visible_text',
        method:'visible_chars_divided_by_four_ceiling_per_message'}),
      importZip: async (alias) => {selected.push(alias);return {status:'cancelled'};},
    },
  });
  const call = (name: string, ...args: unknown[]) =>
    host.handlers.get(name)!(senderEvent(),...args) as Promise<unknown>;
  assert.deepEqual(await call(IPC_CHANNELS.getConnectorCatalog),[]);
  assert.deepEqual((await call(IPC_CHANNELS.getChatGptActivity) as {accounts: unknown[]}).accounts,[]);
  for (const bad of [undefined,99,{accountLabel:'Primary',path:'C:\\secrets'},
    'foo@example.com','sk-secret-test']) {
    await assert.rejects(() => call(IPC_CHANNELS.importChatGptExport,bad),/ChatGPT export could not be imported/);
  }
  await assert.rejects(() => call(IPC_CHANNELS.importChatGptExport,'Personal','C:\\archive.zip'),
    /ChatGPT export could not be imported/);
  assert.deepEqual(selected,[]);
  assert.deepEqual(await call(IPC_CHANNELS.importChatGptExport,'Personal'),{status:'cancelled'});
  assert.deepEqual(selected,['Personal']);
});

test('main process routes every privileged channel through the guarded registration', () => {
  const source = readFileSync(path.join(appRoot, 'src', 'desktop', 'main.ts'), 'utf8');
  assert.match(source, /registerDesktopIpc\(ipcMain/);
  assert.equal(/ipcMain\.handle\(/.test(source), false, 'handlers must be registered through registerDesktopIpc');
  assert.match(source, /publishRefreshState/);
});

test('the public refresh state carries only status, timestamps and the public message', () => {
  assert.deepEqual(publicRefreshState({ status: 'idle' }), { status: 'idle' });
  const publicState = publicRefreshState({
    status: 'error',
    startedAt: '2026-09-27T12:00:00.000Z',
    finishedAt: '2026-09-27T12:00:01.000Z',
    errorMessage: 'boom',
  });
  assert.deepEqual(Object.keys(publicState).sort(), ['errorMessage', 'finishedAt', 'startedAt', 'status']);
  assert.equal(publicState.errorMessage, 'Refresh failed');
});

test('no raw runtime error text reaches the renderer on any refresh-state path', async () => {
  const host = recordingHost();
  const rawState: RefreshState = {
    status: 'error',
    startedAt: '2026-09-27T12:00:00.000Z',
    finishedAt: '2026-09-27T12:00:01.000Z',
    errorMessage: RAW_RUNTIME_ERROR,
  };
  registerDesktopIpc(host, {
    runtime: {
      getSnapshot: () => ({}) as unknown as DashboardSnapshot,
      refreshNow: async () => rawState,
      getRefreshState: () => rawState,
    },
    trustedSender: () => trustedPolicy(),
    appInfo: () => ({
      name: 'AI Usage Hub',
      version: '0.1.0',
      rangeLabel: 'last 7 days',
      dataDir: 'C:\\data\\ai-usage-hub',
      databasePath: 'C:\\data\\ai-usage-hub\\usage.db',
      schemaVersion: 8,
    }),
    ...D4_DEPENDENCIES,
  });
  const event = senderEvent();
  const pushed: RefreshState[] = [];
  publishRefreshState(rawState, (state) => pushed.push(state));
  const paths: Array<[string, RefreshState]> = [
    ['refreshNow result', (await host.handlers.get(IPC_CHANNELS.refreshNow)!(event)) as RefreshState],
    ['getRefreshState result', (await host.handlers.get(IPC_CHANNELS.getRefreshState)!(event)) as RefreshState],
  ];
  assert.equal(pushed.length, 1);
  paths.push(['pushed refresh-state event', pushed[0]!]);
  for (const [label, state] of paths) {
    const serialized = JSON.stringify(state);
    assert.equal(state.status, 'error', `${label} must keep reporting the failure`);
    assert.equal(state.errorMessage, 'Refresh failed', `${label} must not forward the internal message`);
    assert.equal(state.startedAt, rawState.startedAt);
    assert.equal(state.finishedAt, rawState.finishedAt);
    for (const [kind, marker] of Object.entries(SYNTHETIC_SECRETS)) {
      assert.equal(serialized.includes(marker), false, `${label} leaked ${kind}`);
    }
  }
  for (const marker of Object.values(SYNTHETIC_SECRETS)) {
    assert.equal(RAW_RUNTIME_ERROR.includes(marker), true, 'the synthetic markers must be present internally');
  }
  assert.equal(rawState.errorMessage, RAW_RUNTIME_ERROR, 'internal state keeps the raw message');
});

test("only the app's own refresh messages survive sanitization", () => {
  assert.equal(publicRefreshErrorMessage('runtime is closed'), 'runtime is closed');
  assert.equal(publicRefreshErrorMessage(new Error('runtime is closed')), 'runtime is closed');
  assert.equal(publicRefreshErrorMessage(new Error('SQLITE_BUSY: database is locked')), 'Refresh failed');
  assert.equal(publicRefreshErrorMessage(new Error('C:\\Users\\example\\.env: no such file')), 'Refresh failed');
  assert.equal(publicRefreshErrorMessage(''), 'Refresh failed');
  assert.equal(publicRefreshErrorMessage(undefined), 'Refresh failed');
  assert.equal(publicRefreshErrorMessage({ message: 'boom' }), 'Refresh failed');
});
