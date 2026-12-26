import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopCredentialBroker } from '../src/desktop/credential-broker.ts';
import { DESKTOP_CREDENTIAL_NAMES } from '../src/desktop/credentials.ts';
import type {
  CredentialStatus,
  DesktopCredentialName,
  DesktopCredentialVault,
} from '../src/desktop/credentials.ts';

const NAME = DESKTOP_CREDENTIAL_NAMES[0];

const fakeVault = () => {
  const values = new Map<DesktopCredentialName, string>();
  let saveCalls = 0;
  let clearCalls = 0;

  const status = (name: string): CredentialStatus => {
    const credential = name as DesktopCredentialName;
    return values.has(credential)
      ? { name: credential, configured: true, source: 'app_store' }
      : { name: credential, configured: false, source: 'missing' };
  };

  const vault: DesktopCredentialVault = {
    loaded: true,
    diagnostic: undefined,
    load: async () => undefined,
    lookupAppValue: (name) => values.get(name as DesktopCredentialName),
    lookupSecret: (name) => values.get(name as DesktopCredentialName),
    statuses: () => DESKTOP_CREDENTIAL_NAMES.map(status),
    status,
    save: async (name, value) => {
      saveCalls += 1;
      values.set(name as DesktopCredentialName, String(value).trim());
      return status(String(name));
    },
    clear: async (name) => {
      clearCalls += 1;
      values.delete(name as DesktopCredentialName);
      return status(String(name));
    },
  };

  return {
    vault,
    values,
    saveCalls: () => saveCalls,
    clearCalls: () => clearCalls,
  };
};

test('session-only credential stays in broker memory and never invokes persistent save', async () => {
  const fixture = fakeVault();
  const broker = createDesktopCredentialBroker(fixture.vault);
  const marker = 'SESSION_ONLY_SYNTHETIC_VALUE_DO_NOT_PERSIST';

  const status = await broker.useForSession(NAME, marker);

  assert.equal(status.source, 'session');
  assert.equal(status.configured, true);
  assert.equal(broker.lookupAppValue(NAME), marker);
  assert.equal(fixture.saveCalls(), 0);
  assert.equal(fixture.values.size, 0);
});

test('secure save persists through the vault and removes the session override', async () => {
  const fixture = fakeVault();
  const broker = createDesktopCredentialBroker(fixture.vault);

  await broker.useForSession(NAME, 'session-value');
  const status = await broker.saveSecurely(NAME, 'persistent-value');

  assert.equal(fixture.saveCalls(), 1);
  assert.equal(status.source, 'app_store');
  assert.equal(broker.lookupAppValue(NAME), 'persistent-value');
  assert.equal(fixture.values.get(NAME), 'persistent-value');
});

test('clear removes both the session override and persisted app value', async () => {
  const fixture = fakeVault();
  const broker = createDesktopCredentialBroker(fixture.vault);

  await broker.saveSecurely(NAME, 'persistent-value');
  await broker.useForSession(NAME, 'session-value');
  const status = await broker.clear(NAME);

  assert.equal(fixture.clearCalls(), 1);
  assert.equal(status.configured, false);
  assert.equal(status.source, 'missing');
  assert.equal(broker.lookupAppValue(NAME), undefined);
  assert.equal(fixture.values.size, 0);
});

test('clearSession drops only volatile values and reveals the persisted value again', async () => {
  const fixture = fakeVault();
  const broker = createDesktopCredentialBroker(fixture.vault);

  await broker.saveSecurely(NAME, 'persistent-value');
  await broker.useForSession(NAME, 'session-value');
  assert.equal(broker.lookupAppValue(NAME), 'session-value');

  broker.clearSession();

  assert.equal(broker.lookupAppValue(NAME), 'persistent-value');
  assert.equal(broker.status(NAME).source, 'app_store');
});
