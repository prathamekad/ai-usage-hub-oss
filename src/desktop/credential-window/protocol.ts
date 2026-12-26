import type { CredentialStatus, DesktopCredentialName } from '../credentials.ts';
import type { ProviderConnectionTestResult } from '../shared/protocol.ts';

export const CREDENTIAL_WINDOW_CHANNELS = {
  getContext: 'aiuh:credential-window:get-context',
  test: 'aiuh:credential-window:test',
  useSession: 'aiuh:credential-window:use-session',
  saveSecurely: 'aiuh:credential-window:save-securely',
  close: 'aiuh:credential-window:close',
} as const;

export const CREDENTIAL_WINDOW_BRIDGE_METHODS = [
  'getContext',
  'test',
  'useSession',
  'saveSecurely',
  'close',
] as const;

export interface CredentialWindowContext {
  readonly credentialName: DesktopCredentialName;
  readonly providerName: string;
  readonly credentialLabel: string;
  readonly placeholder: string;
  readonly help: string;
  readonly status: CredentialStatus;
}

export interface CredentialWindowBridge {
  getContext(): Promise<CredentialWindowContext>;
  test(value: string): Promise<ProviderConnectionTestResult>;
  useSession(value: string): Promise<CredentialStatus>;
  saveSecurely(value: string): Promise<CredentialStatus>;
  close(): Promise<void>;
}

declare global {
  interface Window {
    aiUsageCredential: CredentialWindowBridge;
  }
}

export {};
