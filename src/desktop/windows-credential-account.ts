/**
 * Account-vault encryption through the native Credential Manager helper.
 * This is not Electron safeStorage. The file written by the vault holds a
 * marker, not the secret. A missing helper fails closed.
 */
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import type {SecretEncryption} from './credentials.ts';

export const ACCOUNT_VAULT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MARKER = Buffer.from('AIUH-CRED-1');

export const resolveCredentialHelper = (env: NodeJS.ProcessEnv = process.env): string | null => {
  const named = env['AIUH_CREDENTIAL_HELPER'];
  if (named && existsSync(named)) return named;
  return null;
};

const call = (helper: string, request: Record<string, string>): {status?: string; secret?: string} => {
  const child = spawnSync(helper, ['--credential-helper'], {
    input: JSON.stringify(request) + '\n',
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
  if (child.status !== 0) return {status: 'error'};
  const line = String(child.stdout ?? '').trim().split(/\r?\n/).pop() ?? '';
  try { return JSON.parse(line) as {status?: string; secret?: string}; }
  catch { return {status: 'error'}; }
};

export const createWindowsCredentialEncryption = (helper: string | null): SecretEncryption => ({
  isEncryptionAvailable: () => helper !== null && existsSync(helper),
  encryptString: async (plainText) => {
    if (!helper) throw new Error('secure storage is not available');
    const reply = call(helper, {op: 'put', accountId: ACCOUNT_VAULT_ID, secret: Buffer.from(plainText, 'utf8').toString('base64')});
    if (reply.status !== 'ok') throw new Error('the credential could not be stored');
    return Buffer.from(MARKER);
  },
  decryptString: async () => {
    if (!helper) throw new Error('secure storage is not available');
    const reply = call(helper, {op: 'get', accountId: ACCOUNT_VAULT_ID});
    if (reply.status !== 'ok' || typeof reply.secret !== 'string') throw new Error('secure storage is not available');
    return {value: Buffer.from(reply.secret, 'base64').toString('utf8'), shouldReEncrypt: false};
  },
});

export const clearWindowsCredentialAccount = (helper: string): boolean =>
  call(helper, {op: 'delete', accountId: ACCOUNT_VAULT_ID}).status === 'ok';
