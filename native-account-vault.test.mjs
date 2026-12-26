import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createApiAccountSecretVault} from './src/desktop/api-account-secrets.ts';
import {createApiAccountStore} from './src/desktop/api-accounts.ts';
import {nodeFileIo} from './src/desktop/atomic-file.ts';
import {createWindowsCredentialEncryption, clearWindowsCredentialAccount} from './src/desktop/windows-credential-account.ts';

const helper = process.env.AIUH_CREDENTIAL_HELPER;
test('launched account vault stores the secret in Credential Manager', async (t) => {
  if (!helper) {
    t.skip('helper not built');
    return;
  }
  const root = mkdtempSync(path.join(tmpdir(), 'aiuh-vault-'));
  try {
    clearWindowsCredentialAccount(helper);
    const accounts = createApiAccountStore({dataDir: root, io: nodeFileIo});
    await accounts.load();
    const profile = await accounts.create({provider: 'openai', alias: 'desk'});
    const vault = createApiAccountSecretVault({
      dataDir: root,
      io: nodeFileIo,
      encryption: createWindowsCredentialEncryption(helper),
      accounts,
    });
    await vault.load();
    const saved = await vault.save(profile.id, 'synthetic-account-secret');
    assert.equal(saved.source, 'app_store');
    const reloaded = createApiAccountSecretVault({
      dataDir: root,
      io: nodeFileIo,
      encryption: createWindowsCredentialEncryption(helper),
      accounts,
    });
    await reloaded.load();
    assert.equal(reloaded.lookup(profile.id), 'synthetic-account-secret');
    const cleared = await vault.clear(profile.id);
    assert.equal(cleared.configured, false);
    clearWindowsCredentialAccount(helper);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
