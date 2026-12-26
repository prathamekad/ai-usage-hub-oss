/** Requested grouping for Phase 2C.1 provider organization usage. */
export const PROVIDER_USAGE_GROUP_BY = ['model', 'service_tier'] as const;

/** OpenAI Admin usage: repeated plain `group_by` keys. */
export const openAiUsageGroupByQuery = (): string =>
  PROVIDER_USAGE_GROUP_BY.map((field) => `group_by=${encodeURIComponent(field)}`).join('&');

/** Anthropic Messages usage: repeated bracketed `group_by[]` keys. */
export const anthropicUsageGroupByQuery = (): string =>
  PROVIDER_USAGE_GROUP_BY.map((field) => `group_by[]=${encodeURIComponent(field)}`).join('&');
