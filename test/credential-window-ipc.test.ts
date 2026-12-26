import assert from 'node:assert/strict';
import test from 'node:test';
import { DESKTOP_CREDENTIAL_NAMES } from '../src/desktop/credentials.ts';
import { registerCredentialWindowIpc } from '../src/desktop/credential-window/ipc.ts';
import { CREDENTIAL_WINDOW_CHANNELS } from '../src/desktop/credential-window/protocol.ts';
import type { DesktopIpcHost, IpcInvokeEventLike, TrustedSenderPolicy } from '../src/desktop/ipc.ts';

type Handler = (event: IpcInvokeEventLike, ...args: unknown[]) => unknown;

const host = (): DesktopIpcHost & { handlers: Map<string, Handler> } => {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
  };
};

const ENTRY = 'http://localhost:3000/credential_window/index.html';
const ID = 42;
const policy = (): TrustedSenderPolicy => ({ webContentsId: ID, entryUrl: ENTRY });
const event = (id = ID): IpcInvokeEventLike => ({
  sender: { id, isDestroyed: () => false },
  senderFrame: { url: ENTRY, parent: null },
});

test('credential-window IPC registers exactly its five one-purpose channels', () => {
  const target = host();
  registerCredentialWindowIpc(target, {
    trustedSender: policy,
    context: () => ({
      credentialName: DESKTOP_CREDENTIAL_NAMES[0],
      providerName: 'Synthetic provider',
      credentialLabel: 'Synthetic credential',
      placeholder: 'Enter value',
      help: 'Synthetic help',
      status: { name: DESKTOP_CREDENTIAL_NAMES[0], configured: false, source: 'missing' },
    }),
    test: async () => ({
      state: 'connected',
      message: 'verified',
      checkedAt: '2026-10-02T00:00:00.000Z',
      checks: [],
    }),
    useSession: async () => ({
      name: DESKTOP_CREDENTIAL_NAMES[0],
      configured: true,
      source: 'session',
    }),
    saveSecurely: async () => ({
      name: DESKTOP_CREDENTIAL_NAMES[0],
      configured: true,
      source: 'app_store',
    }),
    close: () => undefined,
  });

  assert.deepEqual([...target.handlers.keys()].sort(), Object.values(CREDENTIAL_WINDOW_CHANNELS).sort());
});

test('credential-window IPC rejects another WebContents before consuming credential input', async () => {
  const target = host();
  let received = false;
  registerCredentialWindowIpc(target, {
    trustedSender: policy,
    context: () => ({
      credentialName: DESKTOP_CREDENTIAL_NAMES[0],
      providerName: 'Synthetic provider',
      credentialLabel: 'Synthetic credential',
      placeholder: 'Enter value',
      help: 'Synthetic help',
      status: { name: DESKTOP_CREDENTIAL_NAMES[0], configured: false, source: 'missing' },
    }),
    test: async () => {
      received = true;
      throw new Error('must not run');
    },
    useSession: async () => {
      received = true;
      throw new Error('must not run');
    },
    saveSecurely: async () => {
      received = true;
      throw new Error('must not run');
    },
    close: () => {
      received = true;
    },
  });

  for (const channel of Object.values(CREDENTIAL_WINDOW_CHANNELS)) {
    await assert.rejects(
      () => target.handlers.get(channel)!(event(999), 'synthetic-secret') as Promise<unknown>,
      /untrusted ipc sender/,
    );
  }
  assert.equal(received, false);
});

test('credential-window test result never echoes the submitted value', async () => {
  const target = host();
  const marker = 'SYNTHETIC_NATIVE_WINDOW_SECRET_DO_NOT_ECHO';
  let received: unknown;
  registerCredentialWindowIpc(target, {
    trustedSender: policy,
    context: () => ({
      credentialName: DESKTOP_CREDENTIAL_NAMES[0],
      providerName: 'Synthetic provider',
      credentialLabel: 'Synthetic credential',
      placeholder: 'Enter value',
      help: 'Synthetic help',
      status: { name: DESKTOP_CREDENTIAL_NAMES[0], configured: false, source: 'missing' },
    }),
    test: async (value) => {
      received = value;
      return {
        state: 'connected',
        message: 'Connection verified.',
        checkedAt: '2026-10-02T00:00:00.000Z',
        checks: [{ lane: 'quota', status: 'ok' }],
      };
    },
    useSession: async () => ({
      name: DESKTOP_CREDENTIAL_NAMES[0],
      configured: true,
      source: 'session',
    }),
    saveSecurely: async () => ({
      name: DESKTOP_CREDENTIAL_NAMES[0],
      configured: true,
      source: 'app_store',
    }),
    close: () => undefined,
  });

  const result = await target.handlers.get(CREDENTIAL_WINDOW_CHANNELS.test)!(event(), marker);
  assert.equal(received, marker);
  assert.equal(JSON.stringify(result).includes(marker), false);
});
