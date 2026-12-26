/**
 * D4 credential vault.
 *
 * One encrypted, versioned blob under the data directory
 * (`desktop-secrets.bin`). The plaintext that is encrypted is exactly
 * `{ version: 1, secrets: { <allowlisted name>: <value> } }`; the file on disk
 * contains ciphertext bytes only — never a credential name or value in clear
 * text. Encryption is asynchronous and supplied by the caller, so the vault
 * itself stays free of Electron and is proven with a fake in tests.
 *
 * Resolution order for a collector: encrypted app store, then the existing named
 * environment variable, then missing. There is no plaintext fallback anywhere:
 * when secure storage is unavailable the app-store values are simply not used,
 * and saving or clearing fails closed instead of degrading.
 */

import path from 'node:path';
import { namedEnvironmentSecretLookup } from '../net/secrets.ts';
import {
  ANTHROPIC_ADMIN_CREDENTIAL_NAME,
  BAI_CREDENTIAL_NAME,
  OPENAI_ADMIN_CREDENTIAL_NAME,
  XAI_MANAGEMENT_CREDENTIAL_NAME,
} from '../net/secrets.ts';
import type { LookupSecret } from '../collectors/types.ts';
import { writeFileAtomic } from './atomic-file.ts';
import type { FileIo } from './atomic-file.ts';

export const DESKTOP_SECRETS_FILE_NAME = 'desktop-secrets.bin';
export const DESKTOP_CREDENTIAL_BLOB_VERSION = 1;

/** The exact allowlist this vault serves. Nothing else can be stored or read. */
export const DESKTOP_CREDENTIAL_NAMES = [
  BAI_CREDENTIAL_NAME,
  XAI_MANAGEMENT_CREDENTIAL_NAME,
  OPENAI_ADMIN_CREDENTIAL_NAME,
  ANTHROPIC_ADMIN_CREDENTIAL_NAME,
] as const;

export type DesktopCredentialName = (typeof DESKTOP_CREDENTIAL_NAMES)[number];

/** Bounds a submitted value so a paste cannot grow the blob without limit. */
export const MAX_CREDENTIAL_INPUT_LENGTH = 4096;

export type CredentialSource = 'session' | 'app_store' | 'environment' | 'missing';

export interface CredentialStatus {
  readonly name: DesktopCredentialName;
  readonly configured: boolean;
  readonly source: CredentialSource;
}

/** Asynchronous encryption, mirroring safeStorage's async surface. */
export interface SecretEncryption {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Promise<Buffer>;
  decryptString(encrypted: Buffer): Promise<{ readonly value: string; readonly shouldReEncrypt: boolean }>;
}

export const INVALID_CREDENTIAL_REQUEST = 'invalid credential request';
export const SECURE_STORAGE_UNAVAILABLE = 'secure storage is not available';
export const CREDENTIAL_STORE_FAILED = 'the credential could not be stored';

export const VAULT_DECRYPT_DIAGNOSTIC =
  'Stored credentials could not be decrypted; secure storage values are unavailable.';
export const VAULT_UNAVAILABLE_DIAGNOSTIC =
  'Secure storage is unavailable on this system; stored credentials are not loaded.';
export const VAULT_INVALID_DIAGNOSTIC = 'Stored credentials were invalid; secure storage values are unavailable.';

const allowedNames: ReadonlySet<string> = new Set(DESKTOP_CREDENTIAL_NAMES);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isCredentialName = (name: unknown): name is DesktopCredentialName =>
  typeof name === 'string' && allowedNames.has(name);

interface CredentialBlob {
  readonly version: 1;
  readonly secrets: Record<string, string>;
}

const serializeBlob = (secrets: ReadonlyMap<string, string>): string =>
  JSON.stringify({
    version: DESKTOP_CREDENTIAL_BLOB_VERSION,
    secrets: Object.fromEntries(secrets),
  } satisfies CredentialBlob);

/**
 * Strict plaintext validation: version 1, an object of allowlisted names with
 * non-empty string values inside the input bound. Anything else is treated as
 * corrupt, never partially trusted.
 */
export const parseCredentialBlob = (text: string): Record<string, string> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  if (parsed['version'] !== DESKTOP_CREDENTIAL_BLOB_VERSION) return undefined;
  const secrets = parsed['secrets'];
  if (!isPlainObject(secrets)) return undefined;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(secrets)) {
    if (!isCredentialName(name)) return undefined;
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_CREDENTIAL_INPUT_LENGTH) return undefined;
    result[name] = trimmed;
  }
  return result;
};

export interface DesktopCredentialVault {
  /** True once `load()` has completed (successfully or defensively). */
  readonly loaded: boolean;
  readonly diagnostic?: string;
  load(): Promise<void>;
  /** App-store value only — the lookup the collector context composes with env. */
  lookupAppValue: LookupSecret;
  /** App store, then named environment variable, then missing. */
  lookupSecret(name: string): string | undefined;
  statuses(): readonly CredentialStatus[];
  status(name: string): CredentialStatus;
  save(name: unknown, value: unknown): Promise<CredentialStatus>;
  clear(name: unknown): Promise<CredentialStatus>;
}

export const createDesktopCredentialVault = (options: {
  readonly dataDir: string;
  readonly io: FileIo;
  readonly encryption: SecretEncryption;
  readonly env?: NodeJS.ProcessEnv;
}): DesktopCredentialVault => {
  const filePath = path.join(options.dataDir, DESKTOP_SECRETS_FILE_NAME);
  const env = options.env ?? process.env;
  const environmentLookup = namedEnvironmentSecretLookup([...DESKTOP_CREDENTIAL_NAMES], env);
  const appValues = new Map<string, string>();
  let loaded = false;
  let diagnostic: string | undefined;
  // Serializes writes so two saves cannot interleave temporary files.
  let writeChain: Promise<unknown> = Promise.resolve();

  const statusOf = (name: string): CredentialStatus => {
    if (!isCredentialName(name)) throw new Error(INVALID_CREDENTIAL_REQUEST);
    if (appValues.has(name)) return { name, configured: true, source: 'app_store' };
    if (environmentLookup(name) !== undefined) return { name, configured: true, source: 'environment' };
    return { name, configured: false, source: 'missing' };
  };

  const writeBlob = async (): Promise<void> => {
    if (!options.encryption.isEncryptionAvailable()) throw new Error(SECURE_STORAGE_UNAVAILABLE);
    const encrypted = await options.encryption.encryptString(serializeBlob(appValues));
    await writeFileAtomic(options.io, filePath, encrypted);
  };

  const requireName = (name: unknown): DesktopCredentialName => {
    if (!isCredentialName(name)) throw new Error(INVALID_CREDENTIAL_REQUEST);
    return name;
  };

  const requireValue = (value: unknown): string => {
    if (typeof value !== 'string') throw new Error(INVALID_CREDENTIAL_REQUEST);
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_CREDENTIAL_INPUT_LENGTH) {
      throw new Error(INVALID_CREDENTIAL_REQUEST);
    }
    return trimmed;
  };

  return {
    get loaded(): boolean {
      return loaded;
    },
    get diagnostic(): string | undefined {
      return diagnostic;
    },
    async load(): Promise<void> {
      diagnostic = undefined;
      appValues.clear();
      let bytes: Buffer | undefined;
      try {
        bytes = await options.io.readBytes(filePath);
      } catch {
        loaded = true;
        diagnostic = VAULT_DECRYPT_DIAGNOSTIC;
        return;
      }
      loaded = true;
      if (bytes === undefined || bytes.length === 0) return;
      if (!options.encryption.isEncryptionAvailable()) {
        diagnostic = VAULT_UNAVAILABLE_DIAGNOSTIC;
        return;
      }
      let decrypted: { value: string; shouldReEncrypt: boolean };
      try {
        decrypted = await options.encryption.decryptString(bytes);
      } catch {
        diagnostic = VAULT_DECRYPT_DIAGNOSTIC;
        return;
      }
      const secrets = parseCredentialBlob(decrypted.value);
      if (secrets === undefined) {
        diagnostic = VAULT_INVALID_DIAGNOSTIC;
        return;
      }
      for (const [name, value] of Object.entries(secrets)) appValues.set(name, value);
      if (decrypted.shouldReEncrypt) {
        // The key changed underneath the file: rewrite it with the current key,
        // atomically, so the next read needs no upgrade.
        try {
          await writeBlob();
        } catch {
          diagnostic = CREDENTIAL_STORE_FAILED;
        }
      }
    },
    lookupAppValue: (name: string): string | undefined => {
      if (!isCredentialName(name)) return undefined;
      const value = appValues.get(name);
      if (value === undefined) return undefined;
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    },
    lookupSecret(name: string): string | undefined {
      const appValue = this.lookupAppValue(name);
      if (appValue !== undefined) return appValue;
      return environmentLookup(name);
    },
    statuses(): readonly CredentialStatus[] {
      return DESKTOP_CREDENTIAL_NAMES.map((name) => statusOf(name));
    },
    status(name: string): CredentialStatus {
      return statusOf(name);
    },
    save(name: unknown, value: unknown): Promise<CredentialStatus> {
      // Invalid input rejects like every other failure; a caller never has to
      // tell a synchronous throw apart from a failed write.
      let credential: DesktopCredentialName;
      let trimmed: string;
      try {
        credential = requireName(name);
        trimmed = requireValue(value);
      } catch (error) {
        return Promise.reject(error);
      }
      const write = writeChain.then(async () => {
        const previous = appValues.get(credential);
        appValues.set(credential, trimmed);
        try {
          await writeBlob();
        } catch (error) {
          if (previous === undefined) appValues.delete(credential);
          else appValues.set(credential, previous);
          if (error instanceof Error && error.message === SECURE_STORAGE_UNAVAILABLE) throw error;
          throw new Error(CREDENTIAL_STORE_FAILED);
        }
        // Only status crosses back to the caller; the value never does.
        return statusOf(credential);
      });
      writeChain = write.catch(() => undefined);
      return write;
    },
    clear(name: unknown): Promise<CredentialStatus> {
      let credential: DesktopCredentialName;
      try {
        credential = requireName(name);
      } catch (error) {
        return Promise.reject(error);
      }
      const write = writeChain.then(async () => {
        const previous = appValues.get(credential);
        appValues.delete(credential);
        if (previous !== undefined) {
          try {
            await writeBlob();
          } catch (error) {
            appValues.set(credential, previous);
            if (error instanceof Error && error.message === SECURE_STORAGE_UNAVAILABLE) throw error;
            throw new Error(CREDENTIAL_STORE_FAILED);
          }
        }
        return statusOf(credential);
      });
      writeChain = write.catch(() => undefined);
      return write;
    },
  };
};
