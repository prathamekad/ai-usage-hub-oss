/**
 * Token accounting.
 *
 * Terminology follows what the source tools actually record, not a single
 * universal model:
 *
 *  - `input`      fresh (uncached) input tokens processed by the model.
 *  - `output`     generated output tokens (excluding reasoning, where the source separates them).
 *  - `reasoning`  reasoning/thinking tokens. Some sources report them inside `output`,
 *                 some as a separate counter; we store exactly what the source reports.
 *  - `cacheRead`  tokens served from a prompt cache.
 *  - `cacheWrite` tokens written into a prompt cache ("cache creation" in Anthropic terms).
 *  - `total`      total processed tokens as reported by the source. We never silently
 *                 recompute it when the source reports one; if the source omits it and
 *                 every component is known we record the arithmetic sum.
 *
 * Not every source reports every dimension (e.g. Codex logs have no cache-write
 * concept, so `cacheWrite` is `not_provided` for Codex-derived records unless the
 * source explicitly reports 0). Unknown is never treated as zero.
 */

import type { Metric } from './availability.ts';
import { known, notProvided, sumMetrics, unknown, isKnown } from './availability.ts';
import { addNonNegativeSafeIntegers } from './integers.ts';

export interface TokenCounts {
  readonly input: Metric<number>;
  readonly output: Metric<number>;
  readonly reasoning: Metric<number>;
  readonly cacheRead: Metric<number>;
  readonly cacheWrite: Metric<number>;
  readonly total: Metric<number>;
}

export interface TokenCountsInput {
  input?: Metric<number>;
  output?: Metric<number>;
  reasoning?: Metric<number>;
  cacheRead?: Metric<number>;
  cacheWrite?: Metric<number>;
  total?: Metric<number>;
}

const withDefault = (metric: Metric<number> | undefined): Metric<number> => metric ?? notProvided<number>();

/**
 * Builds a TokenCounts record. `total` is filled in only when it is explicitly
 * provided; use `withComputedTotal` when an arithmetic total is desired.
 */
export const tokenCounts = (input: TokenCountsInput): TokenCounts => ({
  input: withDefault(input.input),
  output: withDefault(input.output),
  reasoning: withDefault(input.reasoning),
  cacheRead: withDefault(input.cacheRead),
  cacheWrite: withDefault(input.cacheWrite),
  total: withDefault(input.total),
});

/** Components that make up a "total processed tokens" figure when a source provides them. */
export const TOTAL_COMPONENTS: ReadonlyArray<keyof Omit<TokenCounts, 'total'>> = [
  'input',
  'output',
  'reasoning',
  'cacheRead',
  'cacheWrite',
];

/**
 * Returns `total` unchanged when known. Otherwise:
 *  - any `unknown` component  -> the derived total is `unknown` (we know the
 *    dimension exists but have no value, so pretending otherwise would be wrong);
 *  - otherwise the sum of the known components; a `not_provided` component
 *    contributes nothing (the source has no such concept), and when no component
 *    is known at all the total stays `not_provided` rather than becoming 0.
 *
 * The sum treats `reasoning` as an extra counter only when the source reported it
 * separately; sources that fold reasoning into output report no separate counter,
 * which shows up here as `not_provided` and therefore does not change the total.
 */
export const withComputedTotal = (tokens: TokenCounts): TokenCounts => {
  // Only compute a total when the source did not provide a total field at all.
  // An explicit unknown/not-applicable total is a source semantic decision and
  // must never be overwritten by arithmetic over the component counters.
  if (tokens.total.state !== 'not_provided') return tokens;

  const components = [
    tokens.input,
    tokens.output,
    tokens.reasoning,
    tokens.cacheRead,
    tokens.cacheWrite,
  ];
  if (components.some((metric) => metric.state === 'unknown')) {
    return { ...tokens, total: unknown<number>() };
  }
  const knownComponents = components.filter(isKnown);
  return {
    ...tokens,
    total: sumMetrics(knownComponents.map((metric) => known(metric.value))),
  };
};

export const emptyTokenCounts = (): TokenCounts =>
  tokenCounts({
    input: notProvided<number>(),
    output: notProvided<number>(),
    reasoning: notProvided<number>(),
    cacheRead: notProvided<number>(),
    cacheWrite: notProvided<number>(),
    total: notProvided<number>(),
  });

/**
 * Like `withComputedTotal`, but component addition uses checked non-negative
 * safe-integer arithmetic. Overflow or an unsafe known component makes the
 * derived total `unknown` rather than wrapping.
 */
export const withSafeComputedTotal = (tokens: TokenCounts): TokenCounts => {
  if (tokens.total.state !== 'not_provided') return tokens;

  const components = [tokens.input, tokens.output, tokens.reasoning, tokens.cacheRead, tokens.cacheWrite];
  if (components.some((metric) => metric.state === 'unknown')) {
    return { ...tokens, total: unknown<number>() };
  }
  const knownComponents = components.filter(isKnown);
  if (knownComponents.length === 0) {
    return { ...tokens, total: notProvided<number>() };
  }
  let total = 0;
  for (const metric of knownComponents) {
    const added = addNonNegativeSafeIntegers(total, metric.value);
    if (!added.ok) {
      return { ...tokens, total: unknown<number>() };
    }
    total = added.value;
  }
  return { ...tokens, total: known(total) };
};

/** Structural equality that keeps availability states meaningful. */
export const tokenCountsEqual = (a: TokenCounts, b: TokenCounts): boolean => {
  const keys: ReadonlyArray<keyof TokenCounts> = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'total'];
  return keys.every((key) => {
    const left = a[key];
    const right = b[key];
    if (left.state !== right.state) return false;
    if (left.state === 'known' && right.state === 'known') return left.value === right.value;
    return true;
  });
};
