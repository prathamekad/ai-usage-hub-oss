/**
 * Synthetic Anthropic Admin cost-report fixtures. Hand-written; no captured
 * credentials and no real organization data.
 */

export const SYNTHETIC_ANTHROPIC_ADMIN_SECRET = 'SYN-ANTHROPIC-ADMIN-KEY-0001';
export const SYNTHETIC_ANTHROPIC_STANDARD_SECRET = 'SYN-ANTHROPIC-STANDARD-KEY-0001';
export const ANTHROPIC_RAW_BODY_MARKER = 'UNIQUE_ANTHROPIC_RAW_BODY_MARKER_5e17';
export const ANTHROPIC_RATE_LIMIT_BODY = 'ANTHROPIC_RATE_LIMIT_BODY_DO_NOT_STORE';
export const ANTHROPIC_CURSOR_A = 'page_eyJfB';
export const ANTHROPIC_CURSOR_B = 'page_eyJcD';

export const anthropicBucket = (startingAt: string, amount: string, endingAt?: string) => ({
  starting_at: `${startingAt}T00:00:00Z`,
  ending_at: `${endingAt ?? startingAt}T23:59:59Z`,
  results: [{ amount, currency: 'USD' }],
});

/** Documented zero-cost interval: a valid daily bucket whose `results` is empty. */
export const anthropicEmptyInterval = (startingAt: string, endingAt?: string) => ({
  starting_at: `${startingAt}T00:00:00Z`,
  ending_at: `${endingAt ?? startingAt}T23:59:59Z`,
  results: [] as const,
});

export const anthropicCostPayload = (buckets: unknown[], extra: Record<string, unknown> = {}) => ({
  data: buckets,
  has_more: false,
  ...extra,
});

export const anthropicUsageResult = (options: {
  readonly model: string;
  readonly serviceTier: string;
  readonly uncached?: number;
  readonly cacheRead?: number;
  readonly cacheWrite5m?: number;
  readonly cacheWrite1h?: number;
  readonly output?: number;
  readonly webSearch?: number;
  readonly extra?: Record<string, unknown>;
}) => ({
  uncached_input_tokens: options.uncached ?? 0,
  cache_read_input_tokens: options.cacheRead ?? 0,
  cache_creation: {
    ephemeral_5m_input_tokens: options.cacheWrite5m ?? 0,
    ephemeral_1h_input_tokens: options.cacheWrite1h ?? 0,
  },
  output_tokens: options.output ?? 0,
  server_tool_use: {
    web_search_requests: options.webSearch ?? 0,
  },
  model: options.model,
  service_tier: options.serviceTier,
  ...(options.extra ?? {}),
});

export const anthropicUsageBucket = (startingAt: string, results: unknown[], endingAt?: string) => ({
  starting_at: `${startingAt}T00:00:00Z`,
  ending_at: `${endingAt ?? nextUtcDay(startingAt)}T00:00:00Z`,
  results,
});

export const anthropicUsagePayload = (buckets: unknown[], extra: Record<string, unknown> = {}) => ({
  data: buckets,
  has_more: false,
  ...extra,
});

const nextUtcDay = (isoDate: string): string => {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
};
