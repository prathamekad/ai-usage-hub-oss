/**
 * Cache-aware API-equivalent cost estimator.
 *
 * This is deliberately separate from actualCostUsd and source estimatedCostUsd.
 * It answers: "what would these measured tokens cost at pinned public list
 * rates?" It is never billing, never a balance deduction, and never merged with
 * provider billing records.
 *
 * Pricing snapshot: 2026-10-02. Public on-demand token rates only. Tool charges,
 * fast/regional processing and subscription economics are out of scope. When
 * aggregate history cannot identify a provider pricing tier (for example
 * short/long context or peak/off-peak), the estimator preserves the published
 * minimum/maximum range instead of inventing a tier.
 */
import type { Metric } from '../domain/availability.ts';
import { known, notProvided, unknown } from '../domain/availability.ts';
import type { TokenCounts } from '../domain/tokens.ts';

export const API_EQUIVALENT_PRICING_DATE = '2026-10-02';

/** Optional exact-ID catalog supplied by the guarded, local desktop pricing service. */
export interface ExternalModelRate {
  readonly model: string;
  readonly input: {readonly min:number;readonly max:number};
  readonly cacheRead: {readonly min:number;readonly max:number};
  readonly cacheWrite?: {readonly min:number;readonly max:number};
  readonly output: {readonly min:number;readonly max:number};
  readonly source: string;
  readonly verifiedAt: string;
}
/** Optional manual user rate override with explicit provenance. */
export interface ManualModelRate {
  readonly model: string;
  readonly inputUsdPer1M: number;
  readonly cacheReadUsdPer1M: number;
  readonly cacheWriteUsdPer1M?: number;
  readonly outputUsdPer1M: number;
  readonly reasoningUsdPer1M?: number;
  readonly effectiveDate: string;
  readonly note?: string;
}

const externalRates = new Map<string, ModelPrice>();
const manualRates = new Map<string, ModelPrice>();
const manualVersions = new Map<string, ModelPrice[]>();
const validDay=(day:string):boolean=>/^20\d\d-\d\d-\d\d$/.test(day)&&Number.isFinite(Date.parse(day))&&new Date(day).toISOString().slice(0,10)===day;

/** Installs validated user-configured manual price overrides (highest priority). */
export const installManualModelRates = (rates: readonly ManualModelRate[]): void => {
  manualRates.clear();
  manualVersions.clear();
  const validRate = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000;
  for (const entry of rates) {
    const key = entry.model.trim().toLowerCase();
    if (
      !/^[a-z0-9][a-z0-9._:/+-]{1,100}$/.test(key) ||
      !validRate(entry.inputUsdPer1M) ||
      !validRate(entry.cacheReadUsdPer1M) ||
      !validRate(entry.outputUsdPer1M) ||
      (entry.cacheWriteUsdPer1M !== undefined && !validRate(entry.cacheWriteUsdPer1M)) ||
      (entry.reasoningUsdPer1M !== undefined && !validRate(entry.reasoningUsdPer1M)) ||
      !validDay(entry.effectiveDate)
    ) {
      continue;
    }
    const version:ModelPrice = {
      aliases: [entry.model.trim()],
      input: fixed(entry.inputUsdPer1M),
      cacheRead: fixed(entry.cacheReadUsdPer1M),
      ...(entry.cacheWriteUsdPer1M === undefined ? {} : { cacheWrite: fixed(entry.cacheWriteUsdPer1M) }),
      output: fixed(entry.outputUsdPer1M),
      ...(entry.reasoningUsdPer1M === undefined ? {} : { reasoning: fixed(entry.reasoningUsdPer1M) }),
      source: entry.note?.trim()
        ? `Manual override (${entry.note.trim()})`
        : 'Manual user override',
      pricingDate: entry.effectiveDate,
    };
    const versions=manualVersions.get(key)??[];
    versions.push(version);manualVersions.set(key,versions);
  }
  const today=new Date().toISOString().slice(0,10);
  for(const key of manualVersions.keys()){
    const version=manualAt(key,today);
    if(version)manualRates.set(key,version);
  }
};

const manualAt=(key:string,date:string):ModelPrice|undefined=>{
  if(!validDay(date))return undefined;
  const candidates=(manualVersions.get(key)??[]).filter(p=>p.pricingDate!<=date).sort((a,b)=>b.pricingDate!.localeCompare(a.pricingDate!));
  const top=candidates[0];
  if(!top)return undefined;
  if(candidates.some(p=>p.pricingDate===top.pricingDate&&JSON.stringify(p)!==JSON.stringify(top)))return undefined;
  return top;
};

/** Explicit refresh/replacement, never speculative prefix matching. */
export const installExternalModelRates = (rates:readonly ExternalModelRate[]):void=>{
  externalRates.clear();
  for(const entry of rates){
    const good=(r:{min:number;max:number})=>Number.isFinite(r.min)&&Number.isFinite(r.max)&&r.min>=0&&r.max>=r.min&&r.max<=1_000;
    if(!/^[a-z0-9][a-z0-9._:/+-]{1,100}$/.test(entry.model)||
       !good(entry.input)||!good(entry.cacheRead)||!good(entry.output)||
       (entry.cacheWrite!==undefined&&!good(entry.cacheWrite))||
       entry.source!=='LiteLLM community model cost map' || !/^20\d{2}-\d\d-\d\d$/.test(entry.verifiedAt))continue;
    const asRate=(r:{min:number;max:number}):Rate=>r.min===r.max?fixed(r.min):ranged(r.min,r.max);
    externalRates.set(entry.model,{
      aliases:[entry.model],input:asRate(entry.input),cacheRead:asRate(entry.cacheRead),
      ...(entry.cacheWrite===undefined?{}:{cacheWrite:asRate(entry.cacheWrite)}),
      output:asRate(entry.output),source:entry.source,pricingDate:entry.verifiedAt,
    });
  }
};

interface Rate {
  readonly min: number;
  readonly estimate: number;
  readonly max: number;
}

interface ModelPrice {
  readonly aliases: readonly string[];
  readonly input: Rate;
  readonly cacheRead: Rate;
  readonly cacheWrite?: Rate;
  readonly output: Rate;
  readonly reasoning?: Rate;
  readonly source: string;
  readonly pricingDate?:string;
  /** xAI API output_tokens already includes reasoning_tokens, so do not bill reasoning twice. */
  readonly reasoningIncludedInOutput?:boolean;
}

const fixed = (value: number): Rate => ({ min: value, estimate: value, max: value });
const ranged = (min: number, max: number): Rate => ({
  min,
  estimate: (min + max) / 2,
  max,
});

const CATALOG: readonly ModelPrice[] = [
  {
    aliases:['gpt-6.2-sol'],input:ranged(2,4),cacheRead:ranged(0.10,0.20),
    cacheWrite:ranged(2.50,10),output:ranged(10,15),
    source:'OpenAI GPT-6.2 Sol Standard API (short/long context; 30m/12h cache retention)',
    pricingDate:'2026-11-18',
  },
  {
    aliases:['gpt-6.2-astra'],input:ranged(8,16),cacheRead:ranged(0.40,0.80),
    cacheWrite:ranged(10,40),output:ranged(40,60),
    source:'OpenAI GPT-6.2 Astra Standard API (short/long context; 30m/12h cache retention)',
    pricingDate:'2026-11-18',
  },
  {
    aliases: ['deepseek-v4.1-flash', 'deepseek-flash'],
    input: ranged(0.15, 0.30),
    cacheRead: ranged(0.003, 0.006),
    output: ranged(0.60, 1.20),
    source: 'DeepSeek V4.1 Flash public API peak/off-peak pricing',
  },
  {
    aliases: ['claude-opus-5-5', 'claude-opus-5.5'],
    input: fixed(4),
    cacheRead: fixed(0.20),
    cacheWrite: fixed(5),
    output: fixed(20),
    source: 'Anthropic Claude Opus 5.5 public API pricing',
  },
  {
    aliases: ['claude-sonnet-5', 'claude-sonnet-5-5', 'claude-sonnet-5.5'],
    input: fixed(2),
    cacheRead: fixed(0.20),
    cacheWrite: fixed(2.50),
    output: fixed(10),
    source: 'Anthropic Claude Sonnet 5/5.5 public API pricing',
  },
  {
    aliases: ['claude-fable-5.1', 'claude-fable-5-1'],
    input: fixed(10),
    cacheRead: fixed(0.25),
    cacheWrite: fixed(12.50),
    output: fixed(50),
    source: 'Anthropic Claude Fable 5.1 public API pricing',
  },
  {
    aliases: ['grok-4.6', 'grok-4.7', 'grok-4.6-build', 'grok-4.7-build'],
    input: ranged(2, 4),
    cacheRead: ranged(0.50, 1),
    output: ranged(6, 12),
    reasoningIncludedInOutput:true,
    pricingDate:'2026-11-23',
    source: 'xAI Grok 4.6/4.7 standard API-equivalent reference for Grok Build; context <200k / >=200k unresolved; not subscription charges or Grok Build pricing',
  },
  {
    aliases: ['gpt-6-astra'],
    input: ranged(5, 10),
    cacheRead: ranged(0.50, 1),
    cacheWrite: ranged(6.25, 12.50),
    output: ranged(25, 37.50),
    source: 'OpenAI GPT-6 Astra public API short/long-context pricing',
  },
  {
    aliases: ['gpt-6.1-sol'],
    input: fixed(2),
    cacheRead: fixed(0.10),
    cacheWrite: fixed(2.50),
    output: fixed(10),
    source: 'OpenAI GPT-6.1 Sol standard API pricing',
  },
  {
    aliases: ['gpt-5.6-sol'],
    input: fixed(4),
    cacheRead: fixed(0.40),
    cacheWrite: fixed(5),
    output: fixed(20),
    source: 'OpenAI GPT-5.6 Sol standard API pricing',
  },
  {
    aliases: ['gpt-5.6-luna'],
    input: fixed(0.20),
    cacheRead: fixed(0.02),
    cacheWrite: fixed(0.25),
    output: fixed(1.20),
    source: 'OpenAI GPT-5.6 Luna standard API pricing',
  },
  {
    aliases: ['mimo-v2.6-flash'],
    input: fixed(0.14),
    cacheRead: fixed(0.0028),
    output: fixed(0.28),
    source: 'Xiaomi MiMo V2.6 Flash public API pricing',
  },
  {
    aliases: ['glm-5.3-flash'],
    input: fixed(0.15),
    cacheRead: fixed(0.03),
    output: fixed(0.50),
    source: 'Z.AI GLM-5.3 Flash public list pricing',
  },
];

const catalogByAlias = new Map<string, ModelPrice>();
for (const price of CATALOG) {
  for (const alias of price.aliases) catalogByAlias.set(alias.toLowerCase(), price);
}

export const PRICING_STALE_DAYS = 90;

/** Built-in pinned list rates (USD / 1M tokens) only; manual and external rates never apply. */
export const pinnedModelRates = (
  alias: string,
): { readonly input: number; readonly cacheRead: number; readonly output: number; readonly source: string } | undefined => {
  const price = catalogByAlias.get(alias.toLowerCase());
  return price && {
    input: price.input.estimate,
    cacheRead: price.cacheRead.estimate,
    output: price.output.estimate,
    source: price.source,
  };
};

export const isPricingDateStale = (pricingDate: string | undefined, nowMs: number = Date.now()): boolean => {
  if (!pricingDate) return true;
  const parsed = Date.parse(pricingDate);
  if (!Number.isFinite(parsed)) return true;
  return (nowMs - parsed) / 86_400_000 > PRICING_STALE_DAYS;
};

export interface ModelPricingCatalogEntry {
  readonly model: string;
  readonly aliases: readonly string[];
  readonly input: Rate;
  readonly cacheRead: Rate;
  readonly cacheWrite?: Rate;
  readonly output: Rate;
  readonly reasoning?: Rate;
  readonly source: string;
  readonly pricingDate: string;
  readonly registryKind: 'manual' | 'builtin' | 'external';
  readonly reasoningIncludedInOutput: boolean;
}

export const listModelPricingCatalog = (): readonly ModelPricingCatalogEntry[] => {
  const entries: ModelPricingCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const [model, price] of manualRates.entries()) {
    seen.add(model.toLowerCase());
    entries.push({
      model,
      aliases: price.aliases,
      input: price.input,
      cacheRead: price.cacheRead,
      ...(price.cacheWrite === undefined ? {} : { cacheWrite: price.cacheWrite }),
      output: price.output,
      ...(price.reasoning === undefined ? {} : { reasoning: price.reasoning }),
      source: price.source,
      pricingDate: price.pricingDate ?? API_EQUIVALENT_PRICING_DATE,
      registryKind: 'manual',
      reasoningIncludedInOutput: false,
    });
  }
  for (const price of CATALOG) {
    const model = price.aliases[0]!;
    if (seen.has(model.toLowerCase())) continue;
    seen.add(model.toLowerCase());
    entries.push({
      model,
      aliases: price.aliases,
      input: price.input,
      cacheRead: price.cacheRead,
      ...(price.cacheWrite === undefined ? {} : { cacheWrite: price.cacheWrite }),
      output: price.output,
      ...(price.reasoning === undefined ? {} : { reasoning: price.reasoning }),
      source: price.source,
      pricingDate: price.pricingDate ?? API_EQUIVALENT_PRICING_DATE,
      registryKind: 'builtin',
      reasoningIncludedInOutput: price.reasoningIncludedInOutput === true,
    });
  }
  for (const [model, price] of externalRates.entries()) {
    if (seen.has(model.toLowerCase()) || catalogByAlias.has(model.toLowerCase())) continue;
    seen.add(model.toLowerCase());
    entries.push({
      model,
      aliases: price.aliases,
      input: price.input,
      cacheRead: price.cacheRead,
      ...(price.cacheWrite === undefined ? {} : { cacheWrite: price.cacheWrite }),
      output: price.output,
      ...(price.reasoning === undefined ? {} : { reasoning: price.reasoning }),
      source: price.source,
      pricingDate: price.pricingDate ?? API_EQUIVALENT_PRICING_DATE,
      registryKind: 'external',
      reasoningIncludedInOutput: price.reasoningIncludedInOutput === true,
    });
  }
  return entries;
};

export interface ApiEquivalentRow {
  readonly label: string;
  readonly tokens: TokenCounts;
}

export interface ApiEquivalentEstimateOptions {
  /**
   * Set true when callers have already normalized tokens into mutually
   * exclusive buckets (visible `output` separate from `reasoning`), so `output +
   * reasoning` is billed exactly once even for model entries flagged
   * `reasoningIncludedInOutput`.
   */
  readonly tokensAlreadyExclusive?: boolean;
  /** Reference-rate scenario date, NOT historical usage-date evidence. */
  readonly referenceDate?: string;
}

export type UnpricedReason = 'unknown_model' | 'missing_tokens' | 'missing_cache_write_rate';

export interface ApiEquivalentModelCostEstimate {
  readonly label: string;
  readonly estimatedUsd: Metric<number>;
  readonly minimumUsd: Metric<number>;
  readonly maximumUsd: Metric<number>;
  readonly priced: boolean;
  readonly estimateBasis: 'fixed_rates' | 'midpoint_of_unresolved_tiers';
  readonly source?: string;
  readonly pricingDate: string;
  readonly registryKind?: 'manual' | 'builtin' | 'external';
  readonly unpricedReason?: UnpricedReason;
}

export interface ApiEquivalentCostEstimate {
  readonly estimatedUsd: Metric<number>;
  readonly minimumUsd: Metric<number>;
  readonly maximumUsd: Metric<number>;
  readonly estimateBasis: 'fixed_rates' | 'midpoint_of_unresolved_tiers';
  readonly coverageShare: Metric<number>;
  readonly complete: boolean;
  readonly pricedModels: number;
  readonly unpricedModels: readonly string[];
  readonly pricingDate: string;
}

const knownOrZeroWhenNotSeparate = (metric: Metric<number>): number | undefined => {
  if (metric.state === 'known') return metric.value;
  if (metric.state === 'not_provided' || metric.state === 'not_applicable') return 0;
  return undefined;
};
const requiredKnown = (metric: Metric<number>): number | undefined =>
  metric.state === 'known' ? metric.value : undefined;

const componentCost = (
  tokens: number,
  rate: Rate,
): { min: number; estimate: number; max: number } => ({
  min: (tokens / 1_000_000) * rate.min,
  estimate: (tokens / 1_000_000) * rate.estimate,
  max: (tokens / 1_000_000) * rate.max,
});

export const estimateApiEquivalentModelCost = (
  row: ApiEquivalentRow,
  options: ApiEquivalentEstimateOptions = {},
): ApiEquivalentModelCostEstimate => {
  const key = row.label.trim().toLowerCase();
  const manual = manualAt(key,options.referenceDate??new Date().toISOString().slice(0,10));
  const builtin = manual ? undefined : catalogByAlias.get(key);
  const external = manual || builtin ? undefined : externalRates.get(key);
  const price = manual ?? builtin ?? external;
  const registryKind = manual ? 'manual' : builtin ? 'builtin' : external ? 'external' : undefined;

  const input = requiredKnown(row.tokens.input);
  const cacheRead = requiredKnown(row.tokens.cacheRead);
  const output = requiredKnown(row.tokens.output);
  const reasoning = options.tokensAlreadyExclusive && row.tokens.reasoning.state === 'not_provided' ? undefined : knownOrZeroWhenNotSeparate(row.tokens.reasoning);
  const cacheWrite = requiredKnown(row.tokens.cacheWrite);

  if (price === undefined) {
    return {
      label: row.label,
      estimatedUsd: notProvided<number>(),
      minimumUsd: notProvided<number>(),
      maximumUsd: notProvided<number>(),
      priced: false,
      estimateBasis: 'fixed_rates',
      pricingDate: API_EQUIVALENT_PRICING_DATE,
      unpricedReason: 'unknown_model',
    };
  }

  if (
    input === undefined ||
    cacheRead === undefined ||
    output === undefined ||
    reasoning === undefined ||
    cacheWrite === undefined ||
    [input,cacheRead,output,reasoning,cacheWrite].some(n=>!Number.isSafeInteger(n)||n<0) ||
    (options.tokensAlreadyExclusive && (row.tokens.total.state!=='known'||!Number.isSafeInteger(row.tokens.total.value)||input+cacheRead+output+reasoning+cacheWrite!==row.tokens.total.value))
  ) {
    return {
      label: row.label,
      estimatedUsd: notProvided<number>(),
      minimumUsd: notProvided<number>(),
      maximumUsd: notProvided<number>(),
      priced: false,
      estimateBasis: 'fixed_rates',
      source: price.source,
      pricingDate: price.pricingDate ?? API_EQUIVALENT_PRICING_DATE,
      ...(registryKind ? { registryKind } : {}),
      unpricedReason: 'missing_tokens',
    };
  }

  if (cacheWrite > 0 && price.cacheWrite === undefined) {
    return {
      label: row.label,
      estimatedUsd: notProvided<number>(),
      minimumUsd: notProvided<number>(),
      maximumUsd: notProvided<number>(),
      priced: false,
      estimateBasis: 'fixed_rates',
      source: price.source,
      pricingDate: price.pricingDate ?? API_EQUIVALENT_PRICING_DATE,
      ...(registryKind ? { registryKind } : {}),
      unpricedReason: 'missing_cache_write_rate',
    };
  }

  const inputCost = componentCost(input, price.input);
  const cacheCost = componentCost(cacheRead, price.cacheRead);
  const skipReasoningForInclusive = !options.tokensAlreadyExclusive && price.reasoningIncludedInOutput === true;
  const effectiveReasoningTokens = skipReasoningForInclusive ? 0 : reasoning;
  const outputCost = componentCost(output, price.output);
  const reasoningCost =
    effectiveReasoningTokens === 0
      ? { min: 0, estimate: 0, max: 0 }
      : componentCost(effectiveReasoningTokens, price.reasoning ?? price.output);
  const writeCost =
    cacheWrite === 0
      ? { min: 0, estimate: 0, max: 0 }
      : componentCost(cacheWrite, price.cacheWrite!);

  const minimum = inputCost.min + cacheCost.min + writeCost.min + outputCost.min + reasoningCost.min;
  const estimate =
    inputCost.estimate + cacheCost.estimate + writeCost.estimate + outputCost.estimate + reasoningCost.estimate;
  const maximum = inputCost.max + cacheCost.max + writeCost.max + outputCost.max + reasoningCost.max;

  return {
    label: row.label,
    estimatedUsd: known(estimate),
    minimumUsd: known(minimum),
    maximumUsd: known(maximum),
    priced: true,
    estimateBasis:
      minimum === maximum ? 'fixed_rates' : 'midpoint_of_unresolved_tiers',
    source: price.source,
    pricingDate: price.pricingDate ?? API_EQUIVALENT_PRICING_DATE,
    ...(registryKind ? { registryKind } : {}),
  };
};

export const estimateApiEquivalentCost = (
  rows: readonly ApiEquivalentRow[],
  options: ApiEquivalentEstimateOptions = {},
): ApiEquivalentCostEstimate => {
  let estimate = 0;
  let minimum = 0;
  let maximum = 0;
  let pricedModels = 0;
  let usesTieredMidpoint = false;
  let coveredTokens = 0;
  let totalTokens = 0;
  let coverageKnown = true;
  const unpricedModels: string[] = [];

  for (const row of rows) {
    const total = requiredKnown(row.tokens.total);
    if (total === undefined) coverageKnown = false;
    else totalTokens += total;

    const modelCost = estimateApiEquivalentModelCost(row, options);
    if (
      !modelCost.priced ||
      modelCost.estimatedUsd.state !== 'known' ||
      modelCost.minimumUsd.state !== 'known' ||
      modelCost.maximumUsd.state !== 'known'
    ) {
      unpricedModels.push(row.label);
      continue;
    }

    estimate += modelCost.estimatedUsd.value;
    if (modelCost.estimateBasis === 'midpoint_of_unresolved_tiers') usesTieredMidpoint = true;
    minimum += modelCost.minimumUsd.value;
    maximum += modelCost.maximumUsd.value;
    pricedModels += 1;
    if (total !== undefined) coveredTokens += total;
  }

  const hasPriced = pricedModels > 0;
  const complete = hasPriced && unpricedModels.length === 0 && coverageKnown;
  const coverageShare =
    !coverageKnown || totalTokens <= 0
      ? unknown<number>()
      : known(coveredTokens / totalTokens);

  return {
    estimatedUsd: hasPriced ? known(estimate) : notProvided<number>(),
    minimumUsd: hasPriced ? known(minimum) : notProvided<number>(),
    maximumUsd: hasPriced ? known(maximum) : notProvided<number>(),
    estimateBasis: usesTieredMidpoint ? 'midpoint_of_unresolved_tiers' : 'fixed_rates',
    coverageShare,
    complete,
    pricedModels,
    unpricedModels,
    pricingDate: API_EQUIVALENT_PRICING_DATE,
  };
};
