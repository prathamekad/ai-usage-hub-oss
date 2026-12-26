/**
 * Synthetic OpenAI Admin cost-report fixtures. Hand-written; no captured
 * credentials and no real organization data.
 */

export const SYNTHETIC_OPENAI_ADMIN_SECRET = 'SYN-OPENAI-ADMIN-KEY-0001';
export const SYNTHETIC_OPENAI_STANDARD_SECRET = 'SYN-OPENAI-STANDARD-KEY-0001';
export const OPENAI_RAW_BODY_MARKER = 'UNIQUE_OPENAI_RAW_BODY_MARKER_9d31';
export const OPENAI_RATE_LIMIT_BODY = 'OPENAI_RATE_LIMIT_BODY_DO_NOT_STORE';
export const OPENAI_CURSOR_A = 'cursor_A_abc123';
export const OPENAI_CURSOR_B = 'cursor_B_def456';

/** One daily ungrouped costs bucket (times are Unix seconds). Documented container is `results`. */
export const openAiBucket = (startSeconds: number, value: number, currency = 'usd') => ({
  object: 'bucket',
  start_time: startSeconds,
  end_time: startSeconds + 86400,
  results: [{ object: 'organization.costs.result', amount: { value, currency } }],
});

export const dayStart = (isoDate: string): number => Math.floor(Date.parse(`${isoDate}T00:00:00.000Z`) / 1000);

export const openAiCostsPayload = (buckets: unknown[], extra: Record<string, unknown> = {}) => ({
  object: 'page',
  data: buckets,
  has_more: false,
  next_page: null,
  ...extra,
});

/** One grouped completions-usage result. Documented container is `results`. */
export const openAiUsageResult = (options: {
  readonly model: string;
  readonly serviceTier: string;
  readonly inputUncached?: number;
  readonly inputCached?: number;
  readonly inputCacheWrite?: number;
  readonly output?: number;
  readonly inputTokens?: number;
  readonly modelRequests?: number;
  readonly extra?: Record<string, unknown>;
}) => ({
  object: 'organization.usage.completions.result',
  input_uncached_tokens: options.inputUncached ?? 0,
  input_cached_tokens: options.inputCached ?? 0,
  input_cache_write_tokens: options.inputCacheWrite ?? 0,
  output_tokens: options.output ?? 0,
  input_tokens: options.inputTokens ?? (options.inputUncached ?? 0) + (options.inputCached ?? 0),
  num_model_requests: options.modelRequests ?? 0,
  model: options.model,
  service_tier: options.serviceTier,
  ...(options.extra ?? {}),
});

export const openAiUsageBucket = (
  startSeconds: number,
  results: unknown[],
  extra: Record<string, unknown> = {},
) => ({
  object: 'bucket',
  start_time: startSeconds,
  end_time: startSeconds + 86400,
  results,
  ...extra,
});

export const openAiUsagePayload = (buckets: unknown[], extra: Record<string, unknown> = {}) => ({
  object: 'page',
  data: buckets,
  has_more: false,
  next_page: null,
  ...extra,
});
