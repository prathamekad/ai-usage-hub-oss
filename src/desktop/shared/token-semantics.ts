/**
 * Source-aware normalization from heterogeneous token counters to mutually
 * exclusive token categories.
 *
 * Background (verified against storage & collector implementations):
 *  - `hermes-statedb`, `hermes-statedb-archive-*`, `antigravity-native`,
 *    `claude/ccusage`, `grok/ccusage`, `opencode/ccusage`, `zcode/ccusage`:
 *    store mutually exclusive `input` (uncached), `cacheRead`, `cacheWrite`,
 *    `output` (visible), and `reasoning` (when provided).
 *  - `codex` (`ccusage`) & `t3code-grok-usage`: store uncached `input`, but
 *    `output` ALREADY includes `reasoning`.
 *  - `t3code-antigravity`: stores INCLUSIVE `input` (already includes
 *    `cacheRead`) AND INCLUSIVE `output` (already includes `reasoning`), so
 *    `total = input + output`.
 *
 * Normalizing slices into mutually exclusive buckets guarantees that stacked
 * visualizations, percentages, and API-equivalent pricing never bill or plot
 * cached input or reasoning tokens twice.
 */

import type { Metric } from '../../domain/availability.ts';
import { known, unknown } from '../../domain/availability.ts';
import type { TokenCounts } from '../../domain/tokens.ts';
import type { ObservationSlice } from '../../storage/query.ts';

export type TokenAccountingConvention =
  | 'exclusive_5bucket'
  | 'output_includes_reasoning'
  | 'input_includes_cache_output_includes_reasoning';

export const resolveTokenConvention = (sourceId: string, agent: string): TokenAccountingConvention => {
  if (sourceId === 't3code-antigravity') {
    return 'input_includes_cache_output_includes_reasoning';
  }
  if (sourceId === 't3code-grok-usage' || agent === 'codex') {
    return 'output_includes_reasoning';
  }
  return 'exclusive_5bucket';
};

// Preserve raw observations upstream. A contradictory inclusive pair is not a
// measured exclusive split; neither member is safe to price from that pair.
const splitExclusive = (outer: Metric<number>, inner: Metric<number>): readonly [Metric<number>, Metric<number>] => {
  if (outer.state !== 'known') return [unknown<number>(), inner];
  if (inner.state === 'not_applicable') return [outer, inner];
  if (inner.state !== 'known') return [unknown<number>(), inner];
  if (!Number.isSafeInteger(outer.value) || !Number.isSafeInteger(inner.value) ||
      outer.value < 0 || inner.value < 0 || inner.value > outer.value) {
    return [unknown<number>(), unknown<number>()];
  }
  return [known(outer.value - inner.value), inner];
};

export interface NormalizedTokenResult {
  readonly tokens: TokenCounts;
  readonly convention: TokenAccountingConvention;
  readonly adjustedInputForCache: boolean;
  readonly adjustedOutputForReasoning: boolean;
}

export const normalizeTokensToExclusive = (
  sourceId: string,
  agent: string,
  tokens: TokenCounts,
): NormalizedTokenResult => {
  const convention = resolveTokenConvention(sourceId, agent);
  if (convention === 'exclusive_5bucket') {
    return {
      tokens,
      convention,
      adjustedInputForCache: false,
      adjustedOutputForReasoning: false,
    };
  }
  if (convention === 'output_includes_reasoning') {
    const [output, reasoning] = splitExclusive(tokens.output, tokens.reasoning);
  const adjustedOut = output !== tokens.output || reasoning !== tokens.reasoning;
    return {
      tokens: {
        ...tokens,
        output, reasoning,
      },
      convention,
      adjustedInputForCache: false,
      adjustedOutputForReasoning: adjustedOut,
    };
  }
  // t3code-antigravity: input includes cacheRead AND output includes reasoning
  const [input, cacheRead] = splitExclusive(tokens.input, tokens.cacheRead);
  const adjustedIn = input !== tokens.input || cacheRead !== tokens.cacheRead;
  const [output, reasoning] = splitExclusive(tokens.output, tokens.reasoning);
  const adjustedOut = output !== tokens.output || reasoning !== tokens.reasoning;
  return {
    tokens: {
      ...tokens,
      input, cacheRead,
      output, reasoning,
    },
    convention,
    adjustedInputForCache: adjustedIn,
    adjustedOutputForReasoning: adjustedOut,
  };
};

export const normalizeObservationSliceToExclusive = (slice: ObservationSlice): ObservationSlice => {
  const normalized = normalizeTokensToExclusive(slice.sourceId, slice.agent, slice.tokens);
  if (!normalized.adjustedInputForCache && !normalized.adjustedOutputForReasoning) {
    return slice;
  }
  return {
    ...slice,
    tokens: normalized.tokens,
  };
};

/**
 * Checks whether the 5 mutually exclusive token components reconcile to `total`.
 * Returns null when a component is unknown or not provided, or total is not known.
 */
export const computeTokenReconciliationDelta = (tokens: TokenCounts): number | null => {
  if (
    tokens.input.state !== 'known' ||
    tokens.output.state !== 'known' ||
    tokens.total.state !== 'known' ||
    [tokens.cacheRead, tokens.cacheWrite, tokens.reasoning].some((m) => m.state !== 'known' && m.state !== 'not_applicable')
  ) {
    return null;
  }
  const cr = tokens.cacheRead.state === 'known' ? tokens.cacheRead.value : 0;
  const cw = tokens.cacheWrite.state === 'known' ? tokens.cacheWrite.value : 0;
  const reason = tokens.reasoning.state === 'known' ? tokens.reasoning.value : 0;
  const sum = tokens.input.value + tokens.output.value + cr + cw + reason;
  return tokens.total.value - sum;
};
