/**
 * D4 credential vault: the allowlist, the async encryption path, the
 * precedence rules, the fail-closed behaviour when secure storage is
 * unavailable, and the proof that a stored value never appears in clear text.
 *
 * Encryption is a deterministic in-memory double (a byte transform), so
 * "the file on disk is ciphertext" is an assertion rather than a hope. The
 * last test wires the vault into a real ApplicationRuntime to prove a newly
 * saved value applies to the next collection without a restart.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createDesktopCredentialVault,
  DESKTOP_CREDENTIAL_NAMES,
  DESKTOP_SECRETS_FILE_NAME,
  INVALID_CREDENTIAL_REQUEST,
  MAX_CREDENTIAL_INPUT_LENGTH,
  parseCredentialBlob,
  SECURE_STORAGE_UNAVAILABLE,
  VAULT_DECRYPT_DIAGNOSTIC,
  VAULT_INVALID_DIAGNOSTIC,
  VAULT_UNAVAILABLE_DIAGNOSTIC,
} from '../src/desktop/credentials.ts';
import type { SecretEncryption } from '../src/desktop/credentials.ts';
import { nodeFileIo } from '../src/desktop/atomic-file.ts';
import type { FileIo } from '../src/desktop/atomic-file.ts';
import { ApplicationRuntime } from '../src/application/runtime.ts';
import type { CollectionResult } from '../src/application/collect.ts';
import type { AppConfig } from '../src/config.ts';
import { createDesktopContextProvider } from '../src/desktop/collection-context.ts';
import {
  ANTHROPIC_ADMIN_CREDENTIAL_NAME,
  BAI_CREDENTIAL_NAME,
  OPENAI_ADMIN_CREDENTIAL_NAME,
  XAI_MANAGEMENT_CREDENTIAL_NAME,
} from '../src/net/secrets.ts';

const DATA_DIR = path.join('C:', 'scratch', 'd4-credentials');
const SECRETS_FILE = path.join(DATA_DIR, DESKTOP_SECRETS_FILE_NAME);
const SECRET_VALUE = 'd4-secret-value-000000000000';
const OTHER_SECRET = 'd4-second-secret-111111111111';

const createMemoryIo = (): { io: FileIo; files: Map<string, Buffer>; ops: string[] } => {
  const files = new Map<string, Buffer>();
  const ops: string[] = [];
  const io: FileIo = {
    async readText(file) {
      return files.get(file)?.toString('utf8');
    },
    async readBytes(file) {
      return files.get(file);
    },
    async writeBytes(file, data) {
      ops.push(`write ${path.basename(file)}`);
      files.set(file, Buffer.from(data));
    },
    async rename(from, to) {
      ops.push(`rename ${path.basename(from)} -> ${path.basename(to)}`);
      const data = files.get(from);
      if (data === undefined) throw new Error('ENOENT: no such file');
      files.delete(from);
      files.set(to, data);
    },
    async mkdir(directory) {
      ops.push(`mkdir ${path.basename(directory)}`);
    },
    async remove(file) {
      files.delete(file);
    },
  };
  return { io, files, ops };
};

/** A byte transform stands in for safeStorage; it is deliberately not identity. */
const createFakeEncryption = (options: { available?: boolean; reEncrypt?: boolean } = {}) => {
  const state = {
    available: options.available ?? true,
    reEncrypt: options.reEncrypt ?? false,
    encryptCalls: 0,
    decryptCalls: 0,
    failNextEncrypt: false,
    failDecrypt: false,
  };
  const key = 0x5a;
  const bytesOf = (input: Buffer | string): Buffer => (typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input));
  const xor = (input: Buffer, mask: number): Buffer => {
    const output = Buffer.alloc(input.length);
    for (let index = 0; index < input.length; index += 1) output[index] = (input[index] ?? 0) ^ mask;
    return output;
  };
  const encryption: SecretEncryption = {
    isEncryptionAvailable: () => state.available,
    async encryptString(plainText) {
      state.encryptCalls += 1;
      if (state.failNextEncrypt) {
        state.failNextEncrypt = false;
        throw new Error('encryption backend refused');
      }
      return xor(bytesOf(plainText), key);
    },
    async decryptString(encrypted) {
      state.decryptCalls += 1;
      if (state.failDecrypt) throw new Error('decryption backend refused');
      return { value: xor(bytesOf(encrypted), key).toString('utf8'), shouldReEncrypt: state.reEncrypt };
    },
  };
  return { encryption, state };
};

test('the vault serves exactly the four allowlisted names', async () => {
  assert.deepEqual([...DESKTOP_CREDENTIAL_NAMES], [
    BAI_CREDENTIAL_NAME,
    XAI_MANAGEMENT_CREDENTIAL_NAME,
    OPENAI_ADMIN_CREDENTIAL_NAME,
    ANTHROPIC_ADMIN_CREDENTIAL_NAME,
  ]);
  const { io } = createMemoryIo();
  const { encryption } = createFakeEncryption();
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await vault.load();
  assert.equal(vault.statuses().length, 4);
  for (const status of vault.statuses()) {
    assert.deepEqual(Object.keys(status).sort(), ['configured', 'name', 'source']);
  }
  await assert.rejects(() => vault.save('SOMETHING_ELSE', SECRET_VALUE), new RegExp(INVALID_CREDENTIAL_REQUEST));
  await assert.rejects(() => vault.clear('SOMETHING_ELSE'), new RegExp(INVALID_CREDENTIAL_REQUEST));
  await assert.rejects(() => vault.save(BAI_CREDENTIAL_NAME, '   '), new RegExp(INVALID_CREDENTIAL_REQUEST));
  await assert.rejects(() => vault.save(BAI_CREDENTIAL_NAME, 42), new RegExp(INVALID_CREDENTIAL_REQUEST));
  await assert.rejects(() => vault.save(BAI_CREDENTIAL_NAME, 'x'.repeat(MAX_CREDENTIAL_INPUT_LENGTH + 1)), new RegExp(INVALID_CREDENTIAL_REQUEST));
});

test('save and load use the asynchronous encryption path and keep values trimmed', async () => {
  const { io, files } = createMemoryIo();
  const { encryption, state } = createFakeEncryption();
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await vault.load();
  const status = await vault.save(BAI_CREDENTIAL_NAME, `  ${SECRET_VALUE}  `);
  assert.deepEqual(status, { name: BAI_CREDENTIAL_NAME, configured: true, source: 'app_store' });
  assert.equal(state.encryptCalls, 1, 'the async encrypt path is the one used');
  const onDisk = files.get(SECRETS_FILE) ?? Buffer.alloc(0);
  assert.equal(onDisk.includes(SECRET_VALUE), false, 'ciphertext on disk');
  assert.equal(onDisk.includes(BAI_CREDENTIAL_NAME), false, 'not even the name is stored in clear text');

  const reloaded = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await reloaded.load();
  assert.equal(state.decryptCalls, 1, 'the async decrypt path is the one used');
  assert.equal(reloaded.lookupSecret(BAI_CREDENTIAL_NAME), SECRET_VALUE, 'trimmed value round-trips');
  assert.equal(reloaded.lookupSecret('NOT_ALLOWLISTED'), undefined, 'non-allowlisted lookups resolve nothing');
});

test('encryption unavailable: saving fails closed and nothing plaintext is written', async () => {
  const { io, files, ops } = createMemoryIo();
  const { encryption } = createFakeEncryption({ available: false });
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: { [BAI_CREDENTIAL_NAME]: 'env-value' } });
  await vault.load();
  await assert.rejects(() => vault.save(BAI_CREDENTIAL_NAME, SECRET_VALUE), new RegExp(SECURE_STORAGE_UNAVAILABLE));
  assert.equal(files.size, 0, 'no fallback file exists');
  assert.deepEqual(ops, [], 'no write path is even attempted');
  assert.equal(await vault.clear(BAI_CREDENTIAL_NAME).then((status) => status.source), 'environment');
  assert.equal(files.size, 0, 'clearing cannot rewrite what was never loaded');
  // Environment fallback keeps working with secure storage unavailable.
  assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), 'env-value');
});

test('an existing blob with encryption unavailable degrades to environment values', async () => {
  const { io, files } = createMemoryIo();
  const { encryption } = createFakeEncryption();
  const seeded = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await seeded.load();
  await seeded.save(BAI_CREDENTIAL_NAME, SECRET_VALUE);
  const unavailable = createFakeEncryption({ available: false });
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption: unavailable.encryption, env: { [BAI_CREDENTIAL_NAME]: 'env-value' } });
  await vault.load();
  assert.equal(vault.diagnostic, VAULT_UNAVAILABLE_DIAGNOSTIC);
  assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), 'env-value');
  assert.equal(vault.status(BAI_CREDENTIAL_NAME).source, 'environment');
  assert.equal(files.get(SECRETS_FILE)?.includes(SECRET_VALUE), false);
});

test('app-store values take precedence over the environment and clear falls back', async () => {
  const { io } = createMemoryIo();
  const { encryption } = createFakeEncryption();
  const env = { [BAI_CREDENTIAL_NAME]: 'env-value' } as NodeJS.ProcessEnv;
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env });
  await vault.load();
  assert.deepEqual(vault.status(BAI_CREDENTIAL_NAME), { name: BAI_CREDENTIAL_NAME, configured: true, source: 'environment' });
  assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), 'env-value');
  await vault.save(BAI_CREDENTIAL_NAME, SECRET_VALUE);
  assert.deepEqual(vault.status(BAI_CREDENTIAL_NAME), { name: BAI_CREDENTIAL_NAME, configured: true, source: 'app_store' });
  assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), SECRET_VALUE, 'app store wins');
  const afterClear = await vault.clear(BAI_CREDENTIAL_NAME);
  assert.deepEqual(afterClear, { name: BAI_CREDENTIAL_NAME, configured: true, source: 'environment' });
  assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), 'env-value');
  assert.equal(env[BAI_CREDENTIAL_NAME], 'env-value', 'the environment object is never mutated');
  const withoutEnv = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await withoutEnv.load();
  const missing = await withoutEnv.clear(OPENAI_ADMIN_CREDENTIAL_NAME);
  assert.deepEqual(missing, { name: OPENAI_ADMIN_CREDENTIAL_NAME, configured: false, source: 'missing' });
});

test('a save never returns the value — only the status', async () => {
  const { io, files } = createMemoryIo();
  const { encryption } = createFakeEncryption();
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await vault.load();
  await vault.save(OPENAI_ADMIN_CREDENTIAL_NAME, SECRET_VALUE);
  await vault.save(ANTHROPIC_ADMIN_CREDENTIAL_NAME, OTHER_SECRET);
  const serialized = JSON.stringify({ statuses: vault.statuses() });
  assert.equal(serialized.includes(SECRET_VALUE), false);
  assert.equal(serialized.includes(OTHER_SECRET), false);
  // Both values survive together: one encrypted blob, several credentials.
  const reloaded = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await reloaded.load();
  assert.equal(reloaded.lookupSecret(OPENAI_ADMIN_CREDENTIAL_NAME), SECRET_VALUE);
  assert.equal(reloaded.lookupSecret(ANTHROPIC_ADMIN_CREDENTIAL_NAME), OTHER_SECRET);
  assert.equal(files.get(SECRETS_FILE)?.includes(OTHER_SECRET), false);
});

test('a corrupt encrypted blob fails safely and keeps the environment fallback', async () => {
  const { io, files } = createMemoryIo();
  const { encryption } = createFakeEncryption();
  files.set(SECRETS_FILE, Buffer.from('definitely not a valid encrypted blob', 'utf8'));
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: { [BAI_CREDENTIAL_NAME]: 'env-value' } });
  await vault.load();
  assert.equal(vault.diagnostic, VAULT_INVALID_DIAGNOSTIC, 'decryptable but not a valid blob is still corruption');
  assert.deepEqual(vault.statuses().filter((entry) => entry.source === 'app_store'), []);
  assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), 'env-value');
  // Saving after a corrupt load replaces the blob cleanly.
  const status = await vault.save(BAI_CREDENTIAL_NAME, SECRET_VALUE);
  assert.equal(status.source, 'app_store');
  const repaired = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await repaired.load();
  assert.equal(repaired.lookupSecret(BAI_CREDENTIAL_NAME), SECRET_VALUE);
});

test('a decrypt failure is reported as such and never crashes the start', async () => {
  const { io, files } = createMemoryIo();
  const { encryption } = createFakeEncryption();
  const seeded = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await seeded.load();
  await seeded.save(BAI_CREDENTIAL_NAME, SECRET_VALUE);
  const failing = createFakeEncryption();
  failing.state.failDecrypt = true;
  const vault = createDesktopCredentialVault({
    dataDir: DATA_DIR,
    io,
    encryption: failing.encryption,
    env: { [BAI_CREDENTIAL_NAME]: 'env-value' },
  });
  await vault.load();
  assert.equal(vault.diagnostic, VAULT_DECRYPT_DIAGNOSTIC);
  assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), 'env-value', 'environment fallback still applies');
  assert.equal(files.has(SECRETS_FILE), true, 'the unreadable blob is left untouched');
});

test('a decryptable blob with an invalid payload is rejected as corrupt', async () => {
  const { io, files } = createMemoryIo();
  const { encryption } = createFakeEncryption();
  // Encrypt an object with an unknown version, then load it.
  const plain = JSON.stringify({ version: 2, secrets: { [BAI_CREDENTIAL_NAME]: SECRET_VALUE } });
  files.set(SECRETS_FILE, await encryption.encryptString(plain));
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await vault.load();
  assert.equal(vault.diagnostic, VAULT_INVALID_DIAGNOSTIC);
  assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), undefined);
  assert.equal(parseCredentialBlob(plain), undefined);
  assert.equal(parseCredentialBlob(JSON.stringify({ version: 1, secrets: { NOPE: 'x' } })), undefined);
  assert.equal(parseCredentialBlob(JSON.stringify({ version: 1, secrets: { [BAI_CREDENTIAL_NAME]: '' } })), undefined);
  assert.deepEqual(parseCredentialBlob(JSON.stringify({ version: 1, secrets: { [BAI_CREDENTIAL_NAME]: SECRET_VALUE } })), {
    [BAI_CREDENTIAL_NAME]: SECRET_VALUE,
  });
});

test('shouldReEncrypt rewrites the blob atomically with the current key', async () => {
  const { io, files, ops } = createMemoryIo();
  const first = createFakeEncryption();
  const seeded = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption: first.encryption, env: {} });
  await seeded.load();
  await seeded.save(BAI_CREDENTIAL_NAME, SECRET_VALUE);
  const writesAfterSeeding = ops.length;
  const second = createFakeEncryption({ reEncrypt: true });
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption: second.encryption, env: {} });
  await vault.load();
  assert.equal(second.state.encryptCalls, 1, 'the upgraded blob was written');
  assert.equal(second.state.decryptCalls, 1);
  assert.equal(vault.lookupSecret(BAI_CREDENTIAL_NAME), SECRET_VALUE, 'values survive the upgrade');
  const rewriteOps = ops.slice(writesAfterSeeding).filter((op) => op.startsWith('write') || op.startsWith('rename'));
  assert.deepEqual(rewriteOps, [
    `write ${DESKTOP_SECRETS_FILE_NAME}.tmp`,
    `rename ${DESKTOP_SECRETS_FILE_NAME}.tmp -> ${DESKTOP_SECRETS_FILE_NAME}`,
  ], 'the rewrite goes through the temporary file atomically');
  assert.equal(files.has(SECRETS_FILE), true);

  // A failed rewrite still leaves the values usable and reports a fixed message.
  const third = createFakeEncryption({ reEncrypt: true });
  third.state.failNextEncrypt = true;
  const vault3 = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption: third.encryption, env: {} });
  await vault3.load();
  assert.equal(vault3.diagnostic, 'the credential could not be stored');
  assert.equal(vault3.lookupSecret(BAI_CREDENTIAL_NAME), SECRET_VALUE);
});

test('the vault keeps a stable path and never leaves a temporary file behind', async () => {
  const { io, files } = createMemoryIo();
  const { encryption } = createFakeEncryption();
  const vault = createDesktopCredentialVault({ dataDir: DATA_DIR, io, encryption, env: {} });
  await vault.load();
  await vault.save(BAI_CREDENTIAL_NAME, SECRET_VALUE);
  await vault.clear(BAI_CREDENTIAL_NAME);
  assert.deepEqual([...files.keys()], [SECRETS_FILE], 'exactly one blob file, no temporary');
  assert.equal([...files.keys()].some((file) => file.endsWith('.tmp')), false);
  const blob = files.get(SECRETS_FILE) ?? Buffer.alloc(0);
  assert.equal(blob.length > 0, true, 'an empty vault still has an encrypted blob on disk');
  assert.equal(blob.includes(SECRET_VALUE), false);
});

test('a saved app value reaches the next collection without restarting the runtime', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aiuh-d4-runtime-'));
  const config: AppConfig = {
    dataDir,
    dbPath: path.join(dataDir, 'usage.db'),
    offline: false,
    projectAliases: {},
    hermesEnabled: false,
    ccusageEnabled: false,
  };
  const { io } = createMemoryIo();
  const { encryption } = createFakeEncryption();
  // The environment fallback inside the collector context reads the process
  // environment, exactly like production, so the test provides it there.
  process.env[OPENAI_ADMIN_CREDENTIAL_NAME] = 'env-value';
  try {
    const vault = createDesktopCredentialVault({ dataDir, io, encryption, env: process.env });
    await vault.load();

    const observed: Array<string | undefined> = [];
    const runtime = new ApplicationRuntime({
      config,
      context: createDesktopContextProvider({
        config: () => config,
        appSecretLookup: (name) => vault.lookupAppValue(name),
      }),
      collect: async (input) => {
        observed.push(input.context.lookupSecret?.(BAI_CREDENTIAL_NAME));
        observed.push(input.context.lookupSecret?.(OPENAI_ADMIN_CREDENTIAL_NAME));
        return {
          report: [],
          providerState: { balances: [] },
          billing: [],
          providerUsage: [],
        } as unknown as CollectionResult;
      },
    });
    runtime.open();
    await runtime.refreshNow();
    assert.deepEqual(observed, [undefined, 'env-value'], 'first collection: environment fallback');

    await vault.save(BAI_CREDENTIAL_NAME, SECRET_VALUE);
    await runtime.refreshNow();
    assert.deepEqual(observed.slice(2), [SECRET_VALUE, 'env-value'], 'next collection sees the app value');

    await vault.clear(OPENAI_ADMIN_CREDENTIAL_NAME);
    await vault.save(OPENAI_ADMIN_CREDENTIAL_NAME, OTHER_SECRET);
    await runtime.refreshNow();
    assert.deepEqual(observed.slice(4), [SECRET_VALUE, OTHER_SECRET], 'precedence survives later changes');

    // The one database owner never changed: the same runtime object served every run.
    assert.equal(runtime.getRefreshState().status, 'ok');
    runtime.close();
    await assert.rejects(() => runtime.refreshNow(), /runtime is closed/);
  } finally {
    delete process.env[OPENAI_ADMIN_CREDENTIAL_NAME];
  }
});
