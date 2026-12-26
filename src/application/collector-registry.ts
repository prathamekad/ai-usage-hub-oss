/**
 * Production collector registry.
 *
 * One BaiStateProbe and one xAI client are shared across the lanes that need
 * them so a collect run does not duplicate provider reads. History, provider
 * usage, quota, balance and billing stay in separate registry slots.
 */

import type { AppConfig, LocalCollectorId } from '../config.ts';
import { localCollectorEnabled } from '../config.ts';
import { join } from 'node:path';
import { AntigravityQuotaCollector } from '../collectors/antigravity-quota.ts';
import { CollectorRegistry } from '../collectors/registry.ts';
import { CcusageHistoryCollector } from '../collectors/ccusage/collector.ts';
import { HermesStateDbCollector } from '../collectors/hermes/collector.ts';
import { HermesAuthPoolQuotaCollector } from '../collectors/hermes/quota.ts';
import { T3CodeGeminiCollector } from '../collectors/t3code.ts';
import { T3CodeGrokUsageCollector } from '../collectors/t3code-grok-usage.ts';
import { AntigravityNativeCollector } from '../collectors/antigravity-native.ts';
import { ClaudeCodeLocalCollector } from '../collectors/claude-code/collector.ts';
import { CursorLocalCollector } from '../collectors/cursor/collector.ts';
import { KiroLocalCollector } from '../collectors/kiro/collector.ts';
import { KiroCreditsQuotaCollector } from '../collectors/kiro/quota.ts';
import { OpenCodeLocalCollector } from '../collectors/opencode/collector.ts';
import { ClineLocalCollector } from '../collectors/cline/collector.ts';
import { BaiStateProbe } from '../collectors/bai/client.ts';
import { BaiQuotaCollector } from '../collectors/bai/quota.ts';
import { BaiBalanceCollector } from '../collectors/bai/balance.ts';
import { XaiManagementClient } from '../collectors/xai/client.ts';
import { XaiBalanceCollector } from '../collectors/xai/balance.ts';
import { XaiBillingCollector } from '../collectors/xai/billing.ts';
import { XaiHistoricalCostCollector } from '../collectors/xai/historical-cost.ts';
import { OpenAiCostsCollector } from '../collectors/openai/costs.ts';
import { OpenAiUsageCollector } from '../collectors/openai/usage.ts';
import { AnthropicCostReportCollector } from '../collectors/anthropic/cost-report.ts';
import { AnthropicUsageCollector } from '../collectors/anthropic/usage.ts';
import { unavailableQuotaCollector } from '../collectors/unavailable.ts';
import type { CollectorContext, HistoryCollector, LookupSecret } from '../collectors/types.ts';
import { productionHttpRequest } from '../net/http.ts';
import { XAI_TEAM_ID_NAME } from '../collectors/xai/team.ts';
import {
  ANTHROPIC_ADMIN_CREDENTIAL_NAME,
  BAI_CREDENTIAL_NAME,
  OPENAI_ADMIN_CREDENTIAL_NAME,
  XAI_MANAGEMENT_CREDENTIAL_NAME,
  namedEnvironmentSecretLookup,
} from '../net/secrets.ts';

export interface ProductionRegistryDependencies {
  readonly baiProbe?: BaiStateProbe;
  readonly xaiClient?: XaiManagementClient;
}

const LOCAL_HISTORY_COLLECTORS: ReadonlyArray<readonly [LocalCollectorId, () => HistoryCollector]> = [
  ['claude-code-local', () => new ClaudeCodeLocalCollector()],
  ['cursor-local', () => new CursorLocalCollector()],
  ['kiro-local', () => new KiroLocalCollector()],
  ['opencode-local', () => new OpenCodeLocalCollector()],
  ['cline-local', () => new ClineLocalCollector()],
];

const localHistoryCollectors = (config: AppConfig): HistoryCollector[] =>
  LOCAL_HISTORY_COLLECTORS.filter(([id]) => localCollectorEnabled(config, id)).map(([, create]) => create());

export const createProductionRegistry = (
  config: AppConfig,
  dependencies: ProductionRegistryDependencies = {},
): CollectorRegistry => {
  const baiProbe = dependencies.baiProbe ?? new BaiStateProbe();
  const xaiClient = dependencies.xaiClient ?? new XaiManagementClient();
  return new CollectorRegistry({
    history: [
      ...(config.ccusageEnabled
        ? [
            new CcusageHistoryCollector({
              ...(config.ccusagePath === undefined ? {} : { executablePath: config.ccusagePath }),
              offline: config.offline,
              ...(config.agents === undefined ? {} : { agents: config.agents }),
            }),
          ]
        : []),
      ...(config.hermesEnabled ? [new HermesStateDbCollector()] : []),
      new T3CodeGeminiCollector(),
      new T3CodeGrokUsageCollector(),
      new AntigravityNativeCollector(),
      ...localHistoryCollectors(config),
    ],
    quota: [
      new BaiQuotaCollector(baiProbe),
      new AntigravityQuotaCollector(join(config.dataDir, 'antigravity-quota')),
      new HermesAuthPoolQuotaCollector(),
      ...(localCollectorEnabled(config, 'kiro-local') ? [new KiroCreditsQuotaCollector()] : []),
      unavailableQuotaCollector(
        'chatgpt-subscription',
        'ChatGPT consumer subscription usage is not available until a documented programmatic source is integrated.',
      ),
      unavailableQuotaCollector(
        'claude-subscription',
        'Claude consumer subscription usage is not available until a documented programmatic source is integrated.',
      ),
      unavailableQuotaCollector(
        'grok-subscription',
        'Grok consumer subscription usage is not available until a documented programmatic source is integrated.',
      ),
    ],
    balance: [new BaiBalanceCollector(baiProbe), new XaiBalanceCollector(xaiClient)],
    billing: [
      new XaiBillingCollector(xaiClient),
      new XaiHistoricalCostCollector(xaiClient),
      new OpenAiCostsCollector(),
      new AnthropicCostReportCollector(),
    ],
    providerUsage: [new OpenAiUsageCollector(), new AnthropicUsageCollector()],
  });
};

/**
 * The production context. `appSecretLookup` — when supplied by the desktop main
 * process — is consulted first, and the existing named environment variable is
 * the fallback, so an app-stored credential resolves on the next collection
 * without rebuilding the context or the runtime. The environment allowlist and
 * its named-only lookup are unchanged: the environment is never enumerated.
 */
export const createProductionCollectorContext = (
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
  appSecretLookup?: LookupSecret,
): CollectorContext => {
  const environmentLookup = namedEnvironmentSecretLookup(
    [
      BAI_CREDENTIAL_NAME,
      XAI_MANAGEMENT_CREDENTIAL_NAME,
      XAI_TEAM_ID_NAME,
      OPENAI_ADMIN_CREDENTIAL_NAME,
      ANTHROPIC_ADMIN_CREDENTIAL_NAME,
    ],
    env,
  );
  return {
    ...(config.timezone === undefined ? {} : { timeZone: config.timezone }),
    ...(config.projectAliases === undefined ? {} : { projectAliases: config.projectAliases }),
    httpRequest: productionHttpRequest,
    lookupSecret: (name) => {
      const stored = appSecretLookup?.(name);
      return stored !== undefined ? stored : environmentLookup(name);
    },
    ...(config.offline ? { offline: true } : {}),
  };
};
