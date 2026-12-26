/**
 * D4 privacy proofs.
 *
 * A synthetic credential value is pushed through the real D4 seams — the
 * settings store, the encrypted vault, a live ApplicationRuntime, the DTOs the
 * bridge hands the renderer, the public IPC error mapping and the diagnostics —
 * and then every artifact that could plausibly hold it is read back and
 * searched. The value may only ever exist in the vault's in-memory map and the
 * ciphertext the vault wrote.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopSettingsStore } from '../src/desktop/settings-store.ts';
import { createDesktopCredentialVault, DESKTOP_SECRETS_FILE_NAME } from '../src/desktop/credentials.ts';
import type { SecretEncryption } from '../src/desktop/credentials.ts';
import { nodeFileIo } from '../src/desktop/atomic-file.ts';
import { createAppInfoProvider } from '../src/desktop/app-info.ts';
import { publicIpcError } from '../src/desktop/ipc.ts';
import { defaultDesktopSettings } from '../src/desktop/settings.ts';
import { createDesktopContextProvider } from '../src/desktop/collection-context.ts';
import { ApplicationRuntime } from '../src/application/runtime.ts';
import type { CollectionResult } from '../src/application/collect.ts';
import type { AppConfig } from '../src/config.ts';
import { BAI_CREDENTIAL_NAME } from '../src/net/secrets.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SYNTHETIC_SECRET = 'd4-synthetic-secret-marker-9f3a1c7e';
const MARKER = Buffer.from(SYNTHETIC_SECRET, 'utf8');

const xorBuffer = (input: Buffer, mask = 0x5a): Buffer => {
  const output = Buffer.alloc(input.length);
  for (let index = 0; index < input.length; index += 1) output[index] = (input[index] ?? 0) ^ mask;
  return output;
};

const fakeEncryption = (): SecretEncryption => ({
  isEncryptionAvailable: () => true,
  async encryptString(plainText) {
    return xorBuffer(Buffer.from(plainText, 'utf8'));
  },
  async decryptString(encrypted) {
    return { value: xorBuffer(Buffer.from(encrypted)).toString('utf8'), shouldReEncrypt: false };
  },
});

const listFiles = async (directory: string): Promise<string[]> => {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await listFiles(full)));
    else found.push(full);
  }
  return found;
};

const captureConsole = async (work: () => Promise<void>): Promise<string[]> => {
  const captured: string[] = [];
  const target = console as unknown as Record<string, (...args: unknown[]) => void>;
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const originals = methods.map((method) => target[method] ?? (() => undefined));
  for (const method of methods) {
    target[method] = (...args: unknown[]) => {
      captured.push(args.map((arg) => String(arg)).join(' '));
    };
  }
  try {
    await work();
  } finally {
    methods.forEach((method, index) => {
      target[method] = originals[index] ?? (() => undefined);
    });
  }
  return captured;
};

test('a synthetic secret never reaches the settings file, the DTOs or a diagnostic', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aiuh-d4-privacy-'));
  const io = nodeFileIo;
  const captured = await captureConsole(async () => {
    const store = createDesktopSettingsStore({ dataDir, io, defaults: { offline: false }, onApplied: () => undefined });
    await store.load();
    await store.update({ theme: 'dark', alerts: { lowBalanceThresholds: { 'bai|provider|account|credit': '250' } } });
    const settings = store.current;
    const serialized = JSON.stringify(settings);
    assert.equal(serialized.includes(SYNTHETIC_SECRET), false, 'the settings DTO is clean');
    assert.equal(/secret|token|password|apiKey/i.test(serialized), false, 'and holds no secret-shaped field');
    assert.equal(Object.keys(settings).includes('secrets'), false);

    // A settings file that smuggles a secret-shaped field is rejected wholesale.
    const smuggled = JSON.stringify({ ...defaultDesktopSettings({ offline: false }), apiKey: SYNTHETIC_SECRET });
    const { parseDesktopSettingsText } = await import('../src/desktop/settings.ts');
    const parsed = parseDesktopSettingsText(smuggled, { offline: false });
    assert.equal(parsed.usedDefaults, true);
    assert.equal(JSON.stringify(parsed).includes(SYNTHETIC_SECRET), false, 'the fallback result never echoes the file');
  });
  const settingsFile = await readFile(path.join(dataDir, 'desktop-settings.json'), 'utf8');
  assert.equal(settingsFile.includes(SYNTHETIC_SECRET), false);
  assert.equal(captured.join('\n').includes(SYNTHETIC_SECRET), false, 'nothing logged the value');
});

test('a corrupt settings file with secret-shaped junk is reported with fixed text only', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aiuh-d4-privacy-corrupt-'));
  const io = nodeFileIo;
  const store = createDesktopSettingsStore({ dataDir, io, defaults: { offline: false }, onApplied: () => undefined });
  await store.load();
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(dataDir, 'desktop-settings.json'), `{"apiKey":"${SYNTHETIC_SECRET}"`, 'utf8');
  const captured = await captureConsole(async () => {
    const reloaded = createDesktopSettingsStore({ dataDir, io, defaults: { offline: false }, onApplied: () => undefined });
    const result = await reloaded.load();
    assert.equal(result.usedDefaults, true);
    assert.equal(result.diagnostic?.includes(SYNTHETIC_SECRET), false);
    assert.equal(result.diagnostic?.includes('apiKey'), false, 'raw file content never appears in the diagnostic');
    assert.equal(JSON.stringify(result).includes(SYNTHETIC_SECRET), false);
  });
  assert.equal(captured.join('\n').includes(SYNTHETIC_SECRET), false);
});

test('the encrypted vault file holds ciphertext only — no value, no credential name', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aiuh-d4-privacy-vault-'));
  const io = nodeFileIo;
  const vault = createDesktopCredentialVault({ dataDir, io, encryption: fakeEncryption(), env: {} });
  await vault.load();
  const status = await vault.save(BAI_CREDENTIAL_NAME, SYNTHETIC_SECRET);
  assert.deepEqual(status, { name: BAI_CREDENTIAL_NAME, configured: true, source: 'app_store' });

  const blob = await readFile(path.join(dataDir, DESKTOP_SECRETS_FILE_NAME));
  assert.equal(blob.includes(MARKER), false, 'the plaintext value is not in the blob');
  assert.equal(blob.includes(Buffer.from(BAI_CREDENTIAL_NAME, 'utf8')), false, 'nor is the credential name');
  assert.equal(blob.length > 0, true);

  const statuses = JSON.stringify(vault.statuses());
  assert.equal(statuses.includes(SYNTHETIC_SECRET), false);
  assert.equal(statuses.includes('configured'), true, 'statuses carry the semantic fields only');
  assert.deepEqual(JSON.parse(statuses)[0], { name: BAI_CREDENTIAL_NAME, configured: true, source: 'app_store' });
});

test('a corrupt vault is reported without echoing bytes, and the value is still usable in memory only', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aiuh-d4-privacy-corrupt-vault-'));
  const io = nodeFileIo;
  const { writeFile } = await import('node:fs/promises');
  // A file whose raw bytes contain the marker as text: loading must never echo it.
  await writeFile(path.join(dataDir, DESKTOP_SECRETS_FILE_NAME), Buffer.from(`garbage ${SYNTHETIC_SECRET}`, 'utf8'));
  const captured = await captureConsole(async () => {
    const vault = createDesktopCredentialVault({ dataDir, io, encryption: fakeEncryption(), env: {} });
    await vault.load();
    assert.equal(typeof vault.diagnostic, 'string');
    assert.equal(vault.diagnostic?.includes(SYNTHETIC_SECRET), false);
    assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), undefined);
  });
  assert.equal(captured.join('\n').includes(SYNTHETIC_SECRET), false);
});

test('neither SQLite, its WAL, its SHM nor any data file ends up holding the secret', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aiuh-d4-privacy-db-'));
  const config: AppConfig = {
    dataDir,
    dbPath: path.join(dataDir, 'usage.db'),
    offline: false,
    projectAliases: {},
    hermesEnabled: false,
    ccusageEnabled: false,
  };
  const io = nodeFileIo;
  const vault = createDesktopCredentialVault({ dataDir, io, encryption: fakeEncryption(), env: {} });
  await vault.load();
  await vault.save(BAI_CREDENTIAL_NAME, SYNTHETIC_SECRET);

  const observed: Array<string | undefined> = [];
  const runtime = new ApplicationRuntime({
    config,
    context: createDesktopContextProvider({ config: () => config, appSecretLookup: (name) => vault.lookupAppValue(name) }),
    collect: async (input) => {
      // The collector resolves the credential (as production collectors do) and
      // must still leave nothing behind.
      observed.push(input.context.lookupSecret?.(BAI_CREDENTIAL_NAME));
      return { report: [], providerState: { balances: [] }, billing: [], providerUsage: [] } as unknown as CollectionResult;
    },
  });
  runtime.open();
  await runtime.refreshNow();
  assert.deepEqual(observed, [SYNTHETIC_SECRET], 'the runtime collection did resolve the app value');
  runtime.close();

  for (const file of await listFiles(dataDir)) {
    const info = await stat(file);
    if (info.size === 0) continue;
    const bytes = await readFile(file);
    assert.equal(bytes.includes(MARKER), false, `${path.basename(file)} must not contain the secret`);
  }
});

test('the AppInfo DTO exposes the documented facts and no secret', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aiuh-d4-privacy-info-'));
  const appInfo = createAppInfoProvider({
    name: 'AI Usage Hub',
    rangeLabel: 'Last 30 days',
    version: () => '0.1.0',
    timeZone: 'Asia/Kolkata',
    dataDir,
    databasePath: path.join(dataDir, 'usage.db'),
    schemaVersion: 8,
  })();
  assert.deepEqual(Object.keys(appInfo).sort(), [
    'dataDir',
    'databasePath',
    'name',
    'rangeLabel',
    'schemaVersion',
    'timeZone',
    'version',
  ]);
  const serialized = JSON.stringify(appInfo);
  assert.equal(serialized.includes(SYNTHETIC_SECRET), false);
  assert.equal(/key|credential|secret/i.test(serialized), false);
});

test('public IPC errors are fixed texts: a secret-bearing message never crosses', () => {
  assert.equal(publicIpcError(new Error(`failed with ${SYNTHETIC_SECRET}`)), 'Operation failed');
  assert.equal(publicIpcError(`raw ${SYNTHETIC_SECRET}`), 'Operation failed');
  assert.equal(publicIpcError({ message: SYNTHETIC_SECRET }), 'Operation failed');
  // Recognized messages from this app pass through unchanged.
  assert.equal(publicIpcError(new Error('untrusted ipc sender')), 'untrusted ipc sender');
});

test('no renderer source, stylesheet or shared copy carries the marker or a raw secret channel', async () => {
  for (const file of await listFiles(path.join(appRoot, 'src', 'desktop', 'renderer'))) {
    const text = await readFile(file, 'utf8');
    assert.equal(text.includes(SYNTHETIC_SECRET), false, `${path.basename(file)} must not embed test secrets`);
  }
  const display = await readFile(path.join(appRoot, 'src', 'desktop', 'shared', 'display.ts'), 'utf8');
  assert.equal(display.includes(SYNTHETIC_SECRET), false);
  // The value has exactly one in-memory home: the vault's own module.
  const credentials = await readFile(path.join(appRoot, 'src', 'desktop', 'credentials.ts'), 'utf8');
  assert.equal(credentials.includes('getStoreValue'), false);
  assert.equal(/getValue\s*\(/.test(credentials), false, 'there is no public getter for a stored value');
});
