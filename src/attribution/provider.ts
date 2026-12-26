/**
 * Provider resolution.
 *
 * Sources rarely state the provider explicitly. Rather than inventing a
 * provider inside stored telemetry, the stored record keeps `provider: unknown`
 * and reporting resolves one here, always tagged with how it was resolved so an
 * inference never masquerades as a source-reported fact.
 */

import { describeMetric, isKnown, known, unknown } from '../domain/availability.ts';
import type { Metric } from '../domain/availability.ts';
import type { Provenance } from '../domain/provenance.ts';

export interface ResolvedProvider {
  readonly provider: Metric<string>;
  readonly provenance: Provenance;
  readonly note?: string;
}

/**
 * Agents that are, by construction, single-provider CLIs. This is a statement
 * about the tool, not about a model: OpenCode is deliberately absent because it
 * routes to many providers.
 */
const SINGLE_PROVIDER_AGENTS: Readonly<Record<string, string>> = {
  claude: 'anthropic',
  codex: 'openai',
  grok: 'xai',
  gemini: 'google',
  antigravity: 'google',
  kimi: 'moonshot',
  qwen: 'alibaba',
};

const MODEL_PREFIX_PROVIDERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude[-/]/i, 'anthropic'],
  [/^gpt[-/]|^o\d|^chatgpt/i, 'openai'],
  [/^grok[-/]/i, 'xai'],
  [/^gemini[-/]/i, 'google'],
  [/^deepseek[-/.]/i, 'deepseek'],
  [/^mistral|^codestral/i, 'mistral'],
  [/^llama/i, 'meta'],
  [/^qwen/i, 'alibaba'],
  [/^kimi|^moonshot/i, 'moonshot'],
  [/^glm/i, 'zhipu'],
];

/** Provider names normalized from billing-provider strings reported by tools. */
const REPORTED_PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  openai_codex: 'openai',
  xai: 'xai',
  xai_oauth: 'xai',
  grok: 'xai',
  google: 'google',
  vertex: 'google',
  vertex_ai: 'google',
  deepseek: 'deepseek',
  moonshot: 'moonshot',
  mistral: 'mistral',
  meta: 'meta',
  alibaba: 'alibaba',
  zhipu: 'zhipu',
};

/**
 * Billing *channels* are not providers: they are resellers/proxies/gateways.
 * They are preserved on the record's `channel` field instead.
 */
export const BILLING_CHANNELS: ReadonlySet<string> = new Set(['custom', 'b-ai', 'openrouter', 'bedrock', 'azure']);

export const normalizeReportedProvider = (raw: string | null | undefined): { provider?: string; channel?: string } => {
  const value = raw?.trim().toLowerCase();
  if (!value) return {};
  // Channel names may be written with hyphens, underscores or spaces; compare
  // them in a single canonical separator form before doing anything else.
  const separatorNormalized = value.replace(/[\s._-]+/g, '-');
  if (BILLING_CHANNELS.has(separatorNormalized)) return { channel: separatorNormalized };
  const normalized = value.replace(/[\s.-]+/g, '_');
  const alias = REPORTED_PROVIDER_ALIASES[normalized];
  if (alias) return { provider: alias };
  // Unknown labels that look like a provider name pass through unchanged.
  return { provider: normalized };
};

export const providerFromModel = (model: string | undefined): string | undefined => {
  if (!model) return undefined;
  for (const [pattern, provider] of MODEL_PREFIX_PROVIDERS) {
    if (pattern.test(model)) return provider;
  }
  return undefined;
};

/**
 * Resolution order:
 *  1. explicit provider reported by the source (reconstructed_local: it is a
 *     source fact, carried through the normalizer),
 *  2. single-provider agent mapping,
 *  3. model-name prefix.
 *
 * Returns `unknown` rather than guessing when nothing applies.
 */
export const resolveProvider = (options: {
  reported: Metric<string>;
  agent: string;
  model?: string;
}): ResolvedProvider => {
  if (isKnown(options.reported)) {
    return { provider: known(options.reported.value), provenance: 'reconstructed_local', note: 'reported by source' };
  }
  const byAgent = SINGLE_PROVIDER_AGENTS[options.agent.toLowerCase()];
  if (byAgent) {
    return { provider: known(byAgent), provenance: 'reconstructed_local', note: `single-provider agent: ${options.agent}` };
  }
  const byModel = providerFromModel(options.model);
  if (byModel) {
    return { provider: known(byModel), provenance: 'reconstructed_local', note: 'inferred from model name' };
  }
  return { provider: unknown<string>(), provenance: 'unknown', note: 'provider not available' };
};

export const describeResolvedProvider = (resolved: ResolvedProvider): string =>
  `${describeMetric(resolved.provider)}${resolved.note ? ` (${resolved.note})` : ''}`;
