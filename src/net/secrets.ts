/**
 * Named secret lookup.
 *
 * Production wiring may read specifically named environment variables such as
 * BAI_API_KEY. Collectors never receive the rest of the environment and never
 * enumerate it. Empty or whitespace-only values are treated as missing.
 */

import type { LookupSecret } from '../collectors/types.ts';

export const BAI_CREDENTIAL_NAME = 'BAI_API_KEY';
export const XAI_MANAGEMENT_CREDENTIAL_NAME = 'XAI_MANAGEMENT_API_KEY';
export const OPENAI_ADMIN_CREDENTIAL_NAME = 'OPENAI_ADMIN_KEY';
export const ANTHROPIC_ADMIN_CREDENTIAL_NAME = 'ANTHROPIC_ADMIN_KEY';

export const namedEnvironmentSecretLookup = (
  names: readonly string[],
  env: NodeJS.ProcessEnv,
): LookupSecret => {
  const allowed = new Set(names);
  return (name) => {
    if (!allowed.has(name)) return undefined;
    const value = env[name];
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
};

export const staticSecretLookup = (secrets: Readonly<Record<string, string>>): LookupSecret => {
  return (name) => {
    const value = secrets[name];
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
};

export const bearerCredentialHeader = (secret: string): readonly [string, string] => ['Authorization', `Bearer ${secret}`];

/** Admin-key header for the Claude Platform cost-report endpoint. */
export const anthropicAdminCredentialHeader = (secret: string): readonly [string, string] => ['x-api-key', secret];
