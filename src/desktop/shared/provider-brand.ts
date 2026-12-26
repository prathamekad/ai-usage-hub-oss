/**
 * Presentation-only provider identity.
 *
 * Explicit integrations retain their own branding. For model rows, a known
 * model identifies the brand more reliably than a routing provider or price source.
 */

export type ProviderBrandId =
  | 'openai'
  | 'xai'
  | 'anthropic'
  | 'claude'
  | 'grok'
  | 'deepseek'
  | 'gemini'
  | 'mistral'
  | 'zai'
  | 'b-ai'
  | 'hermes-local'
  | 'ccusage-local';

export interface ProviderBrandQuery {
  readonly integrationId?: string;
  readonly providerName?: string;
  readonly modelKey?: string;
  readonly source?: string;
}

const INTEGRATION_BRANDS: Readonly<Record<string, ProviderBrandId>> = {
  openai: 'openai',
  xai: 'xai',
  anthropic: 'anthropic',
  'claude-subscription': 'claude',
  'grok-subscription': 'grok',
  'chatgpt-subscription': 'openai',
  deepseek: 'deepseek',
  'google-gemini': 'gemini',
  mistral: 'mistral',
  zai: 'zai',
  'b-ai': 'b-ai',
  'hermes-local': 'hermes-local',
  'ccusage-local': 'ccusage-local',
};

/** Exact display names from the integration catalog and collector constants. */
const PROVIDER_NAME_BRANDS: Readonly<Record<string, ProviderBrandId>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  xai: 'xai',
  'b.ai': 'b-ai',
  'b-ai': 'b-ai',
  bai: 'b-ai',
  deepseek: 'deepseek',
  'google gemini': 'gemini',
  gemini: 'gemini',
  'google-gemini': 'gemini',
  mistral: 'mistral',
  'z.ai': 'zai',
  'z.ai / glm': 'zai',
  zai: 'zai',
  'chatgpt subscription': 'openai',
  'claude subscription': 'claude',
  'grok subscription': 'grok',
  hermes: 'hermes-local',
  ccusage: 'ccusage-local',
};

/**
 * Exact model aliases from the pinned pricing catalog and live usage.
 * Xiaomi MiMo has no brand in the integration registry and is omitted.
 */
const MODEL_ALIAS_BRANDS: Readonly<Record<string, ProviderBrandId>> = {
  'deepseek-v4.1-flash': 'deepseek',
  'deepseek-v4.1-flash-uncensored': 'deepseek',
  'deepseek-flash': 'deepseek',
  'claude-opus-5-5': 'anthropic',
  'claude-opus-5.5': 'anthropic',
  'claude-opus-4-6': 'anthropic',
  'claude-sonnet-5': 'anthropic',
  'claude-sonnet-5-5': 'anthropic',
  'claude-sonnet-5.5': 'anthropic',
  'claude-sonnet-4-6': 'anthropic',
  'claude-haiku-4-5': 'anthropic',
  'claude-fable-5.1': 'anthropic',
  'claude-fable-5-1': 'anthropic',
  'grok-4.6': 'xai',
  'grok-4.7': 'xai',
  'grok-4.6-build': 'xai',
  'grok-4.7-build': 'xai',
  'grok-4.1': 'xai',
  'grok-4-fast': 'xai',
  'gpt-6-astra': 'openai',
  'gpt-6.2-astra': 'openai',
  'gpt-6.2-sol': 'openai',
  'gpt-6.1-sol': 'openai',
  'gpt-5.6-sol': 'openai',
  'gpt-5.6-luna': 'openai',
  'gpt-5.4': 'openai',
  'gpt-5.3-codex': 'openai',
  'gemini-4-carbon': 'gemini',
  'gemini-4-hydrogen': 'gemini',
  'gemini-4-hydrogen-high': 'gemini',
  'gemini-4-hydrogen-tiered-high': 'gemini',
  'gemini-4-hydrogen-tiered-xhigh': 'gemini',
  'gemini-4-neon': 'gemini',
  'gemini-3.8-flash-high': 'gemini',
  'glm-5.3-flash': 'zai',
};

// Match a model-shaped identifier, not just a leading brand word. A family
// match is for display only; it does not establish pricing or model availability.
const VERSION = /\d+(?:\.\d+)*/.source;
const VARIANTS = /(?:-[a-z0-9]+(?:\.[a-z0-9]+)*)*/.source;
const modelFamily = (stem: string, brand: ProviderBrandId) => ({
  pattern: new RegExp(`^(?:${stem})${VARIANTS}$`),
  brand,
});

const MODEL_FAMILIES = [
  modelFamily(`deepseek-(?:[vr]?${VERSION}|flash)`, 'deepseek'),
  modelFamily(`gemini-${VERSION}`, 'gemini'),
  modelFamily(`gpt-${VERSION}`, 'openai'),
  modelFamily(`claude-(?:(?:opus|sonnet|haiku|fable)-)?${VERSION}`, 'anthropic'),
  modelFamily(`grok-${VERSION}`, 'xai'),
  modelFamily(`mistral-(?:${VERSION}|small|medium|large|mini|nemo|saba)`, 'mistral'),
  modelFamily(`glm-${VERSION}`, 'zai'),
];

const SOURCE_PREFIXES: readonly { readonly prefix: string; readonly brand: ProviderBrandId }[] = [
  { prefix: 'Anthropic ', brand: 'anthropic' },
  { prefix: 'OpenAI ', brand: 'openai' },
  { prefix: 'xAI ', brand: 'xai' },
  { prefix: 'DeepSeek ', brand: 'deepseek' },
  { prefix: 'Z.AI ', brand: 'zai' },
];

const normalizeName = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, ' ');

const lookupBrand = (brands: Readonly<Record<string, ProviderBrandId>>, key: string): ProviderBrandId | undefined =>
  Object.hasOwn(brands, key) ? brands[key] : undefined;

export const resolveProviderBrand = (query: ProviderBrandQuery): ProviderBrandId | undefined => {
  if (query.integrationId !== undefined) {
    const fromId = lookupBrand(INTEGRATION_BRANDS, query.integrationId);
    if (fromId !== undefined) return fromId;
  }
  if (query.modelKey !== undefined) {
    const model = query.modelKey.trim().toLowerCase();
    const fromAlias = lookupBrand(MODEL_ALIAS_BRANDS, model);
    if (fromAlias !== undefined) return fromAlias;
    const family = MODEL_FAMILIES.find(({ pattern }) => pattern.test(model));
    if (family !== undefined) return family.brand;
  }
  if (query.providerName !== undefined && query.providerName.trim() !== '') {
    const fromName = lookupBrand(PROVIDER_NAME_BRANDS, normalizeName(query.providerName));
    if (fromName !== undefined) return fromName;
  }
  if (query.source !== undefined) {
    const fromSource = SOURCE_PREFIXES.find((entry) => query.source?.startsWith(entry.prefix));
    if (fromSource !== undefined) return fromSource.brand;
  }

  return undefined;
};

export const KNOWN_MODEL_BRAND_ALIASES: readonly string[] = Object.freeze(Object.keys(MODEL_ALIAS_BRANDS));
