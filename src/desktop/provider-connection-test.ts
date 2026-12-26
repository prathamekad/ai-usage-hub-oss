/**
 * Ephemeral provider-connection testing.
 *
 * The submitted credential is held only in memory for this call. It is never
 * written to the vault, database, logs or diagnostics. Tests reuse the real
 * read-only provider collectors and the bounded HTTPS transport.
 */
import type {
  BoundedHttpRequestFn,
  CollectResult,
  CollectorContext,
  Diagnostic,
} from '../collectors/types.ts';
import { BaiStateProbe } from '../collectors/bai/client.ts';
import { BaiQuotaCollector } from '../collectors/bai/quota.ts';
import { BaiBalanceCollector } from '../collectors/bai/balance.ts';
import { XaiManagementClient } from '../collectors/xai/client.ts';
import { XaiBalanceCollector } from '../collectors/xai/balance.ts';
import { XaiBillingCollector } from '../collectors/xai/billing.ts';
import { XAI_TEAM_ID_NAME } from '../collectors/xai/team.ts';
import { OpenAiUsageCollector } from '../collectors/openai/usage.ts';
import { OpenAiCostsCollector } from '../collectors/openai/costs.ts';
import { AnthropicUsageCollector } from '../collectors/anthropic/usage.ts';
import { AnthropicCostReportCollector } from '../collectors/anthropic/cost-report.ts';
import { productionHttpRequest } from '../net/http.ts';
import {
  ANTHROPIC_ADMIN_CREDENTIAL_NAME,
  BAI_CREDENTIAL_NAME,
  OPENAI_ADMIN_CREDENTIAL_NAME,
  XAI_MANAGEMENT_CREDENTIAL_NAME,
} from '../net/secrets.ts';
import {
  INVALID_CREDENTIAL_REQUEST,
  MAX_CREDENTIAL_INPUT_LENGTH,
  isCredentialName,
} from './credentials.ts';
import type { DesktopCredentialName } from './credentials.ts';
import type {
  ProviderConnectionTestCheck,
  ProviderConnectionTestLane,
  ProviderConnectionTestResult,
  ProviderConnectionTestState,
} from './shared/protocol.ts';
export interface ProviderConnectionTestDependencies {
  readonly httpRequest?: BoundedHttpRequestFn;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

interface TestCheck {
  readonly lane: ProviderConnectionTestLane;
  readonly run: (context: CollectorContext) => Promise<CollectResult<unknown>>;
}

const requireInput = (
  name: unknown,
  value: unknown,
): { readonly name: DesktopCredentialName; readonly value: string } => {
  if (!isCredentialName(name) || typeof value !== 'string') {
    throw new Error(INVALID_CREDENTIAL_REQUEST);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CREDENTIAL_INPUT_LENGTH) {
    throw new Error(INVALID_CREDENTIAL_REQUEST);
  }
  return { name, value: trimmed };
};

const checksFor = (name: DesktopCredentialName): readonly TestCheck[] => {
  if (name === BAI_CREDENTIAL_NAME) {
    const probe = new BaiStateProbe();
    return [
      { lane: 'quota', run: (context) => new BaiQuotaCollector(probe).collect(context) },
      { lane: 'balance', run: (context) => new BaiBalanceCollector(probe).collect(context) },
    ];
  }
  if (name === XAI_MANAGEMENT_CREDENTIAL_NAME) {
    const client = new XaiManagementClient();
    return [
      { lane: 'balance', run: (context) => new XaiBalanceCollector(client).collect(context) },
      { lane: 'billing', run: (context) => new XaiBillingCollector(client).collect(context) },
    ];
  }
  if (name === OPENAI_ADMIN_CREDENTIAL_NAME) {
    return [
      { lane: 'provider_usage', run: (context) => new OpenAiUsageCollector().collect(context) },
      { lane: 'billing', run: (context) => new OpenAiCostsCollector().collect(context) },
    ];
  }
  if (name === ANTHROPIC_ADMIN_CREDENTIAL_NAME) {
    return [
      { lane: 'provider_usage', run: (context) => new AnthropicUsageCollector().collect(context) },
      { lane: 'billing', run: (context) => new AnthropicCostReportCollector().collect(context) },
    ];
  }
  return [];
};
const allDiagnostics = (results: readonly CollectResult<unknown>[]): readonly Diagnostic[] =>
  results.flatMap((result) => result.diagnostics);

const hasCode = (diagnostics: readonly Diagnostic[], ...codes: readonly string[]): boolean =>
  diagnostics.some((entry) => codes.includes(entry.code));

const hasRateLimit = (diagnostics: readonly Diagnostic[]): boolean =>
  diagnostics.some(
    (entry) =>
      entry.code === 'rate_limited' ||
      (entry.code === 'transient_error' && /HTTP\s+429\b/.test(entry.message)),
  );

const stateFrom = (
  results: readonly CollectResult<unknown>[],
): ProviderConnectionTestState => {
  const diagnostics = allDiagnostics(results);
  if (hasCode(diagnostics, 'offline')) return 'offline';
  if (hasCode(diagnostics, 'unauthorized')) return 'unauthorized';
  if (hasCode(diagnostics, 'forbidden')) return 'permission_missing';
  if (hasRateLimit(diagnostics)) return 'rate_limited';
  if (hasCode(diagnostics, 'team_id_required', 'malformed_team_id', 'malformed_scope')) {
    return 'configuration_required';
  }
  if (hasCode(diagnostics, 'network_error', 'timeout', 'transient_error')) return 'unavailable';
  if (results.some((result) => result.status === 'error')) return 'error';
  if (results.some((result) => result.status === 'unavailable')) return 'unavailable';
  return 'connected';
};

const PUBLIC_MESSAGES: Readonly<Record<ProviderConnectionTestState, string>> = {
  connected: 'Connection verified for all supported data lanes.',
  unauthorized: 'The credential was rejected by the provider.',
  permission_missing: 'The credential lacks permission for one or more required reports.',
  rate_limited: 'The provider rate-limited the test. Try again shortly.',
  offline: 'Turn off Offline mode to test provider connections.',
  configuration_required: 'Additional provider configuration is required before this connection can be used.',
  unavailable: 'The provider could not be reached or verified right now.',
  error: 'The provider response could not be validated safely.',
};

const publicChecks = (
  checks: readonly TestCheck[],
  results: readonly CollectResult<unknown>[],
): readonly ProviderConnectionTestCheck[] =>
  checks.map((check, index) => {
    const status = results[index]?.status;
    return {
      lane: check.lane,
      status:
        status === 'ok'
          ? 'ok'
          : status === 'empty'
            ? 'empty'
            : status === 'partial'
              ? 'partial'
              : 'failed',
    };
  });
export const testProviderCredential = async (
  name: unknown,
  value: unknown,
  options: {
    readonly offline: boolean;
    readonly dependencies?: ProviderConnectionTestDependencies;
  },
): Promise<ProviderConnectionTestResult> => {
  const credential = requireInput(name, value);
  const now = options.dependencies?.now ?? (() => new Date());

  if (options.offline) {
    return {
      state: 'offline',
      message: PUBLIC_MESSAGES.offline,
      checkedAt: now().toISOString(),
      checks: checksFor(credential.name).map((check) => ({ lane: check.lane, status: 'failed' })),
    };
  }

  const env = options.dependencies?.env ?? process.env;
  const httpRequest = options.dependencies?.httpRequest ?? productionHttpRequest;
  const context: CollectorContext = {
    httpRequest,
    lookupSecret: (requested) => {
      if (requested === credential.name) return credential.value;
      if (requested === XAI_TEAM_ID_NAME) {
        const team = env[XAI_TEAM_ID_NAME]?.trim();
        return team === undefined || team.length === 0 ? undefined : team;
      }
      return undefined;
    },
  };

  const checks = checksFor(credential.name);
  if (checks.length === 0) throw new Error(INVALID_CREDENTIAL_REQUEST);

  const results: CollectResult<unknown>[] = [];
  for (const check of checks) {
    try {
      results.push(await check.run(context));
    } catch {
      results.push({
        status: 'error',
        data: [],
        diagnostics: [],
      });
    }
  }

  const state = stateFrom(results);
  return {
    state,
    message: PUBLIC_MESSAGES[state],
    checkedAt: now().toISOString(),
    checks: publicChecks(checks, results),
  };
};
