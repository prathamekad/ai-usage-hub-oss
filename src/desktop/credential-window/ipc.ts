import type { CredentialStatus } from '../credentials.ts';
import { INVALID_CREDENTIAL_REQUEST } from '../credentials.ts';
import {
  assertIpcArityExact,
  assertTrustedIpcSender,
  INVALID_REQUEST,
  publicIpcError,
} from '../ipc.ts';
import type {
  DesktopIpcHost,
  IpcInvokeEventLike,
  TrustedSenderPolicy,
} from '../ipc.ts';
import type { ProviderConnectionTestResult } from '../shared/protocol.ts';
import { CREDENTIAL_WINDOW_CHANNELS } from './protocol.ts';
import type { CredentialWindowContext } from './protocol.ts';

export interface CredentialWindowIpcDependencies {
  readonly trustedSender: () => TrustedSenderPolicy;
  readonly context: () => CredentialWindowContext;
  readonly test: (value: unknown) => Promise<ProviderConnectionTestResult>;
  readonly useSession: (value: unknown) => Promise<CredentialStatus>;
  readonly saveSecurely: (value: unknown) => Promise<CredentialStatus>;
  readonly close: () => void;
}

export const registerCredentialWindowIpc = (
  host: DesktopIpcHost,
  dependencies: CredentialWindowIpcDependencies,
): void => {
  const guard = (event: IpcInvokeEventLike): void =>
    assertTrustedIpcSender(event, dependencies.trustedSender());

  host.handle(CREDENTIAL_WINDOW_CHANNELS.getContext, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      return dependencies.context();
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(CREDENTIAL_WINDOW_CHANNELS.test, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, INVALID_CREDENTIAL_REQUEST);
      return await dependencies.test(args[0]);
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(CREDENTIAL_WINDOW_CHANNELS.useSession, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, INVALID_CREDENTIAL_REQUEST);
      return await dependencies.useSession(args[0]);
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(CREDENTIAL_WINDOW_CHANNELS.saveSecurely, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 1, INVALID_CREDENTIAL_REQUEST);
      return await dependencies.saveSecurely(args[0]);
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });

  host.handle(CREDENTIAL_WINDOW_CHANNELS.close, async (event, ...args) => {
    try {
      guard(event);
      assertIpcArityExact(args, 0, INVALID_REQUEST);
      dependencies.close();
    } catch (error) {
      throw new Error(publicIpcError(error));
    }
  });
};
