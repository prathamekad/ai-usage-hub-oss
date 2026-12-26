/**
 * Cache-derived metric semantics.
 *
 * Definitions (the denominators are part of the contract):
 *
 *  - `freshInput`            = `input` (tokens processed without cache).
 *  - `cacheReadShare`        = cacheRead / (cacheRead + input).
 *                              Share of *input-side* tokens that came from cache.
 *                              It deliberately excludes cache-write tokens, so it is
 *                              computable for every source that reports input and
 *                              cache reads - which is all of them.
 *  - `effectiveUncachedInput`= input + cacheWrite.
 *                              Tokens that had to be processed fresh *and* tokens
 *                              written into the cache. Requires cache-write data;
 *                              when the source does not report it, the metric is
 *                              `not_provided` rather than silently equal to `input`.
 *  - `cacheWriteToReadRatio` = cacheWrite / cacheRead.
 *                              Cache churn indicator. `unknown`/`not_provided` when
 *                              either side is missing; `not_applicable` when cacheRead
 *                              is a known 0 (a ratio against zero has no meaning).
 *
 * Every metric propagates availability: if an input is unknown, the derived value
 * is unknown - never 0.
 */

import type { Metric } from '../domain/availability.ts';
import { combine, known, notApplicable, notProvided, unknown } from '../domain/availability.ts';
import type { TokenCounts } from '../domain/tokens.ts';

export interface CacheMetrics {
  readonly freshInput: Metric<number>;
  readonly cacheReadShare: Metric<number>;
  readonly effectiveUncachedInput: Metric<number>;
  readonly cacheWriteToReadRatio: Metric<number>;
}

const ratio = (numerator: Metric<number>, denominator: Metric<number>): Metric<number> => {
  const combined = combine(numerator, denominator, (n, d) => ({ n, d }));
  if (combined.state !== 'known') return { state: combined.state } as Metric<number>;
  if (combined.value.d === 0) return notApplicable<number>();
  return known(combined.value.n / combined.value.d);
};

const add = (left: Metric<number>, right: Metric<number>): Metric<number> => combine(left, right, (a, b) => a + b);

export const cacheMetrics = (tokens: TokenCounts): CacheMetrics => {
  const inputSide = add(tokens.cacheRead, tokens.input);
  return {
    freshInput: tokens.input,
    cacheReadShare: ratio(tokens.cacheRead, inputSide),
    effectiveUncachedInput: add(tokens.input, tokens.cacheWrite),
    cacheWriteToReadRatio: ratio(tokens.cacheWrite, tokens.cacheRead),
  };
};

/** Percentage form for display; keeps availability semantics. */
export const asPercent = (metric: Metric<number>): Metric<number> =>
  metric.state === 'known' ? known(metric.value * 100) : (metric as Metric<number>);

export const describeCacheMetrics = (metrics: CacheMetrics): string => {
  const share = metrics.cacheReadShare;
  const shareText = share.state === 'known' ? `${(share.value * 100).toFixed(1)}%` : share.state;
  return `cache-read share ${shareText}; fresh input ${
    metrics.freshInput.state === 'known' ? metrics.freshInput.value : metrics.freshInput.state
  }; effective uncached ${metrics.effectiveUncachedInput.state === 'known' ? metrics.effectiveUncachedInput.value : metrics.effectiveUncachedInput.state}`;
};

/** Convenience for tests: an all-unknown token bundle. */
export const unknownTokens = (): TokenCounts => ({
  input: unknown<number>(),
  output: unknown<number>(),
  reasoning: notProvided<number>(),
  cacheRead: unknown<number>(),
  cacheWrite: notProvided<number>(),
  total: unknown<number>(),
});
