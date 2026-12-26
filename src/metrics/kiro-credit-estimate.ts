/**
 * Opt-in Kiro credit -> API-equivalent USD estimator.
 *
 * Kiro records credits, never token counters, so this is a scenario estimate:
 * it never creates token counts, never touches measured USD totals, and is
 * off unless the user enables it in Settings.
 *
 * `usd_per_credit`: credits x `usdPerCredit` (e.g. $0.02 Pro/Pro+, $0.04 overage).
 *
 * `cache_calibrated` (Claude Opus and Sonnet only; other models use
 * `usd_per_credit`): assume one credit at `usdPerCredit` buys coding work at the
 * model's uncached list rate, with KIRO_CODING_INPUT_PER_OUTPUT input tokens per
 * output token. The same work at the API with `cacheHitRate` of input served
 * from cache costs
 *
 *   factor = (R * (h * cacheRead + (1 - h) * input) + output) / (R * input + output)
 *
 * of the uncached price, so the estimate is `usdPerCredit * factor` per credit.
 * Rates are the pinned built-in Anthropic rates from api-equivalent-cost.ts;
 * cache writes are not modelled. At h = 0 the factor is 1 and both modes agree.
 */
import { pinnedModelRates } from './api-equivalent-cost.ts';

export const KIRO_CREDIT_ESTIMATION_MODES = ['cache_calibrated', 'usd_per_credit'] as const;
export type KiroCreditEstimationMode = (typeof KIRO_CREDIT_ESTIMATION_MODES)[number];

export interface KiroCreditEstimationSettings {
  readonly enabled: boolean;
  readonly mode: KiroCreditEstimationMode;
  readonly usdPerCredit: number;
  readonly cacheHitRate: number;
}

export const DEFAULT_KIRO_CREDIT_ESTIMATION: KiroCreditEstimationSettings = {
  enabled: false,
  mode: 'cache_calibrated',
  usdPerCredit: 0.04,
  cacheHitRate: 0.9,
};

export const KIRO_USD_PER_CREDIT_MAX = 10;
export const KIRO_CACHE_HIT_RATE_MAX = 0.99;
/** Input tokens (cached + fresh) per output token in a typical agentic coding turn. */
export const KIRO_CODING_INPUT_PER_OUTPUT = 15;

/** Family -> pinned reference rate card. Newer point releases share the family's pinned rates. */
const CALIBRATED_FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude-opus-/i, 'claude-opus-5.5'],
  [/^claude-sonnet-/i, 'claude-sonnet-5.5'],
];

export const isKiroCreditEstimationMode = (value: unknown): value is KiroCreditEstimationMode =>
  (KIRO_CREDIT_ESTIMATION_MODES as readonly string[]).includes(value as string);

export const isValidKiroUsdPerCredit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= KIRO_USD_PER_CREDIT_MAX;

export const isValidKiroCacheHitRate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= KIRO_CACHE_HIT_RATE_MAX;

export interface KiroCreditRate {
  readonly usdPerCredit: number;
  readonly basis: KiroCreditEstimationMode;
  /** Pinned rate card used for calibration; absent for the flat rate. */
  readonly referenceModel?: string;
  readonly source?: string;
}

export const kiroCreditRate = (model: string | undefined, settings: KiroCreditEstimationSettings): KiroCreditRate => {
  const flat: KiroCreditRate = { usdPerCredit: settings.usdPerCredit, basis: 'usd_per_credit' };
  if (settings.mode !== 'cache_calibrated' || model === undefined) return flat;
  const referenceModel = CALIBRATED_FAMILIES.find(([pattern]) => pattern.test(model))?.[1];
  const rates = referenceModel === undefined ? undefined : pinnedModelRates(referenceModel);
  if (!referenceModel || !rates) return flat;
  const ratio = KIRO_CODING_INPUT_PER_OUTPUT;
  const hit = settings.cacheHitRate;
  const cached = ratio * (hit * rates.cacheRead + (1 - hit) * rates.input) + rates.output;
  const uncached = ratio * rates.input + rates.output;
  return { usdPerCredit: settings.usdPerCredit * (cached / uncached), basis: 'cache_calibrated', referenceModel, source: rates.source };
};

export const estimateKiroCreditUsd = (
  credits: number,
  model: string | undefined,
  settings: KiroCreditEstimationSettings,
): { readonly usd: number; readonly rate: KiroCreditRate } => {
  const rate = kiroCreditRate(model, settings);
  return { usd: credits * rate.usdPerCredit, rate };
};

/** Provenance badge text, e.g. `Est. from Kiro credits (90% cache)` or `Est. from Kiro credits ($0.04/cr)`. */
export const kiroCreditEstimateLabel = (basis: KiroCreditEstimationMode, settings: KiroCreditEstimationSettings): string =>
  basis === 'cache_calibrated'
    ? `Est. from Kiro credits (${Math.round(settings.cacheHitRate * 100)}% cache)`
    : `Est. from Kiro credits ($${Number(settings.usdPerCredit.toFixed(4))}/cr)`;
