/**
 * Provider Integration Catalog.
 *
 * This is metadata only. It does not create collectors, infer credentials, or
 * merge data lanes. A provider adapter still has to register collectors in the
 * typed collector registry. The catalog drives connection UX and capability
 * disclosure so adding a future provider does not require redesigning pages.
 */

import type { DesktopCredentialName } from '../credentials.ts';

const credentialName = (...parts: readonly string[]): DesktopCredentialName =>
  parts.join('_') as DesktopCredentialName;

const BAI_CREDENTIAL = credentialName('BAI', 'API', 'KEY');
const XAI_CREDENTIAL = credentialName('XAI', 'MANAGEMENT', 'API', 'KEY');
const OPENAI_CREDENTIAL = credentialName('OPENAI', 'ADMIN', 'KEY');
const ANTHROPIC_CREDENTIAL = credentialName('ANTHROPIC', 'ADMIN', 'KEY');

export type IntegrationKind = 'api' | 'local' | 'subscription';
export type IntegrationSupport = 'supported' | 'local_detected' | 'not_supported' | 'adapter_required';
export type IntegrationCapability = 'local_history' | 'provider_usage' | 'quota' | 'balance' | 'billing';

export interface ProviderIntegrationDefinition {
  readonly id: string;
  readonly name: string;
  readonly mark: string;
  readonly kind: IntegrationKind;
  readonly support: IntegrationSupport;
  readonly description: string;
  readonly capabilities: readonly IntegrationCapability[];
  readonly sourceIds: readonly string[];
  readonly providerFamilyId?: string;
  readonly credential?: {
    readonly name: DesktopCredentialName;
    readonly label: string;
    readonly placeholder: string;
    readonly help: string;
  };
}

export const PROVIDER_INTEGRATIONS: readonly ProviderIntegrationDefinition[] = [
  {
    id: 'b-ai',
    name: 'B.AI',
    mark: 'B',
    kind: 'api',
    support: 'supported',
    description: 'Provider-native quota and credit balance.',
    capabilities: ['quota', 'balance'],
    sourceIds: ['bai-quota', 'bai-balance'],
    providerFamilyId: 'b-ai',
    credential: {
      name: BAI_CREDENTIAL,
      label: 'B.AI API key',
      placeholder: 'Paste B.AI API key',
      help: 'Stored only in the encrypted local credential vault.',
    },
  },
  {
    id: 'xai',
    name: 'xAI',
    mark: 'X',
    kind: 'api',
    support: 'supported',
    description: 'Management balance, invoices and historical usage cost.',
    capabilities: ['balance', 'billing'],
    sourceIds: ['xai-management-balance', 'xai-management-billing', 'xai-management-usage-costs'],
    providerFamilyId: 'xai',
    credential: {
      name: XAI_CREDENTIAL,
      label: 'xAI Management API key',
      placeholder: 'Paste xAI management key',
      help: 'Inference API keys are intentionally not accepted as management credentials.',
    },
  },
  {
    id: 'openai',
    name: 'OpenAI',
    mark: 'O',
    kind: 'api',
    support: 'supported',
    description: 'Organization usage and cost reports.',
    capabilities: ['provider_usage', 'billing'],
    sourceIds: ['openai-org-costs', 'openai-org-usage'],
    providerFamilyId: 'openai',
    credential: {
      name: OPENAI_CREDENTIAL,
      label: 'OpenAI Admin key',
      placeholder: 'Paste OpenAI Admin key',
      help: 'A standard inference API key is not accepted as an organization admin key.',
    },
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    mark: 'A',
    kind: 'api',
    support: 'supported',
    description: 'Organization usage and cost reports.',
    capabilities: ['provider_usage', 'billing'],
    sourceIds: ['anthropic-org-cost-report', 'anthropic-org-usage'],
    providerFamilyId: 'anthropic',
    credential: {
      name: ANTHROPIC_CREDENTIAL,
      label: 'Anthropic Admin key',
      placeholder: 'Paste Anthropic Admin key',
      help: 'A standard inference API key is intentionally not accepted as an admin credential.',
    },
  },
  {
    id: 'hermes-local',
    name: 'Hermes',
    mark: 'H',
    kind: 'local',
    support: 'local_detected',
    description: 'Local agent history from the Hermes state database.',
    capabilities: ['local_history'],
    sourceIds: ['hermes'],
  },
  {
    id: 'ccusage-local',
    name: 'ccusage',
    mark: 'C',
    kind: 'local',
    support: 'local_detected',
    description: 'Local usage history through the validated ccusage collector.',
    capabilities: ['local_history'],
    sourceIds: ['ccusage'],
  },
  {
    id: 'chatgpt-subscription',
    name: 'ChatGPT subscription',
    mark: 'C',
    kind: 'subscription',
    support: 'not_supported',
    description: 'No documented programmatic subscription-quota source is integrated.',
    capabilities: [],
    sourceIds: ['chatgpt-subscription'],
  },
  {
    id: 'claude-subscription',
    name: 'Claude subscription',
    mark: 'C',
    kind: 'subscription',
    support: 'not_supported',
    description: 'No documented programmatic subscription-quota source is integrated.',
    capabilities: [],
    sourceIds: ['claude-subscription'],
  },
  {
    id: 'grok-subscription',
    name: 'Grok subscription',
    mark: 'G',
    kind: 'subscription',
    support: 'not_supported',
    description: 'No documented programmatic subscription-quota source is integrated.',
    capabilities: [],
    sourceIds: ['grok-subscription'],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    mark: 'D',
    kind: 'api',
    support: 'adapter_required',
    description: 'Catalog placeholder; no provider-state adapter is installed yet.',
    capabilities: [],
    sourceIds: [],
  },
  {
    id: 'google-gemini',
    name: 'Google Gemini',
    mark: 'G',
    kind: 'api',
    support: 'adapter_required',
    description: 'Catalog placeholder; no provider-state adapter is installed yet.',
    capabilities: [],
    sourceIds: [],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    mark: 'M',
    kind: 'api',
    support: 'adapter_required',
    description: 'Catalog placeholder; no provider-state adapter is installed yet.',
    capabilities: [],
    sourceIds: [],
  },
  {
    id: 'zai',
    name: 'Z.AI / GLM',
    mark: 'Z',
    kind: 'api',
    support: 'adapter_required',
    description: 'Catalog placeholder; no provider-state adapter is installed yet.',
    capabilities: [],
    sourceIds: [],
  },
];

export const CAPABILITY_LABELS: Readonly<Record<IntegrationCapability, string>> = {
  local_history: 'Local history',
  provider_usage: 'Provider usage',
  quota: 'Quota',
  balance: 'Balance',
  billing: 'Billing',
};

export const integrationByCredential = (
  name: DesktopCredentialName,
): ProviderIntegrationDefinition | undefined =>
  PROVIDER_INTEGRATIONS.find((integration) => integration.credential?.name === name);
