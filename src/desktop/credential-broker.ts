/**
 * Credential broker.
 *
 * Session values live only in this process. Persisted values remain owned by the
 * encrypted desktop vault. The broker exposes lookup for collectors but no
 * renderer-facing readback primitive.
 */
import {
  INVALID_CREDENTIAL_REQUEST,
  MAX_CREDENTIAL_INPUT_LENGTH,
  isCredentialName,
} from './credentials.ts';
import type {
  CredentialStatus,
  DesktopCredentialName,
  DesktopCredentialVault,
} from './credentials.ts';
import type { LookupSecret } from '../collectors/types.ts';

export type BrokerCredentialSource = CredentialStatus['source'] | 'session';

export interface BrokerCredentialStatus {
  readonly name: DesktopCredentialName;
  readonly configured: boolean;
  readonly source: BrokerCredentialSource;
}

export interface DesktopCredentialBroker {
  load(): Promise<void>;
  statuses(): readonly BrokerCredentialStatus[];
  status(name: string): BrokerCredentialStatus;
  lookupAppValue: LookupSecret;
  useForSession(name: unknown, value: unknown): Promise<BrokerCredentialStatus>;
  saveSecurely(name: unknown, value: unknown): Promise<BrokerCredentialStatus>;
  clear(name: unknown): Promise<BrokerCredentialStatus>;
  clearSession(): void;
}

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

export const createDesktopCredentialBroker = (
  vault: DesktopCredentialVault,
): DesktopCredentialBroker => {
  const sessionValues = new Map<DesktopCredentialName, string>();

  const status = (name: string): BrokerCredentialStatus => {
    const credential = requireName(name);
    if (sessionValues.has(credential)) {
      return { name: credential, configured: true, source: 'session' };
    }
    return vault.status(credential);
  };

  return {
    load: () => vault.load(),
    statuses: () => vault.statuses().map((entry) => status(entry.name)),
    status,
    lookupAppValue: (name: string): string | undefined => {
      if (!isCredentialName(name)) return undefined;
      const sessionValue = sessionValues.get(name);
      if (sessionValue !== undefined) return sessionValue;
      return vault.lookupAppValue(name);
    },
    async useForSession(name: unknown, value: unknown): Promise<BrokerCredentialStatus> {
      const credential = requireName(name);
      sessionValues.set(credential, requireValue(value));
      return status(credential);
    },
    async saveSecurely(name: unknown, value: unknown): Promise<BrokerCredentialStatus> {
      const credential = requireName(name);
      const nextValue = requireValue(value);
      await vault.save(credential, nextValue);
      sessionValues.delete(credential);
      return status(credential);
    },
    async clear(name: unknown): Promise<BrokerCredentialStatus> {
      const credential = requireName(name);
      const previous = sessionValues.get(credential);
      sessionValues.delete(credential);
      try {
        await vault.clear(credential);
      } catch (error) {
        if (previous !== undefined) sessionValues.set(credential, previous);
        throw error;
      }
      return status(credential);
    },
    clearSession(): void {
      sessionValues.clear();
    },
  };
};
