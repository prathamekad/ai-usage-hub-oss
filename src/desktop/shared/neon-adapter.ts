/**
 * Authoritative production data adapter for the Gemini Neon V2 desktop UI.
 *
 * Pure and Node-free: transforms backend snapshots, settings, credentials,
 * API account profiles, subscription ledgers, ChatGPT imports, T3 Code Grok
 * summaries, model pricing, and exchange-rate state into reconciled view models
 * for all 11 workspaces while strictly preserving:
 *  - mutually exclusive token accounting across diverse source schemas,
 *  - cross-lane isolation (billing vs subscriptions vs API-equivalent vs local),
 *  - explicit unknown-vs-zero & partial-cost disclosure,
 *  - account/project/provider/model/date filter consistency, and
 *  - privacy redaction.
 */

import type { Metric } from '../../domain/availability.ts';
import { known, mergeAvailability, notApplicable, notProvided } from '../../domain/availability.ts';
import { canonicalizeDecimalText } from '../../domain/decimal.ts';
import {
  estimateApiEquivalentCost,
  estimateApiEquivalentModelCost,
  installExternalModelRates,
  installManualModelRates,
  isPricingDateStale,
  listModelPricingCatalog,
} from '../../metrics/api-equivalent-cost.ts';
import type { ManualModelRate, ModelPricingCatalogEntry, UnpricedReason } from '../../metrics/api-equivalent-cost.ts';
import { estimateKiroCreditUsd, KIRO_CODING_INPUT_PER_OUTPUT, kiroCreditEstimateLabel } from '../../metrics/kiro-credit-estimate.ts';
import type { KiroCreditEstimationMode } from '../../metrics/kiro-credit-estimate.ts';
import type { CollectDiagnosticView, CollectRunView, DashboardSnapshot } from '../../application/snapshot.ts';
import type { RefreshState } from '../../application/runtime.ts';
import type { ObservationSlice, SessionDetailRow, SummaryRow } from '../../storage/query.ts';
import type { TokenCounts } from '../../domain/tokens.ts';
import { kiroCreditEstimationSettings } from '../settings.ts';
import type { DesktopCurrency, DesktopSettingsV1 } from '../settings.ts';
import type { CredentialStatus } from '../credentials.ts';
import { PRODUCTION_COLLECTORS_CATALOG } from './collectors-catalog.ts';
import type { CollectorCatalogEntry } from './collectors-catalog.ts';
import {
  compactCountField,
  exactAmountText,
  fieldText,
  formatIsoDay,
  formatSystemStamp,
  percentField,
} from './common.ts';
import type { FieldText } from './common.ts';
import { currencyPrivacyMasked, formatMoney, resolveExchangeRate } from './currency.ts';
import type { ExchangeRateProvenance, ExchangeRateSnapshot } from './currency.ts';
import { PROVIDER_INTEGRATIONS } from './integrations.ts';
import type { ProviderIntegrationDefinition } from './integrations.ts';
import type {
  ApiAccountStatus,
  ChatGptActivitySummary,
  DesktopAppInfo,
  ModelPricingSnapshot,
  SubscriptionLedgerState,
  SubscriptionProfile,
  SubscriptionReading,
  SubscriptionSnapshot,
  T3CodeGrokActivity,
} from './protocol.ts';
import { resolveProviderBrand } from './provider-brand.ts';
import type { ProviderBrandId } from './provider-brand.ts';
import { buildProviderSyncOverview } from './provider-sync-health.ts';
import type { ProviderSyncHealth } from './provider-sync-health.ts';
import { API_PROVIDER_FAMILIES, CONSUMER_SUBSCRIPTION_FAMILIES, buildProviderCards } from './providers.ts';
import type { ProviderCard } from './providers.ts';
import { dayKeysInRange, periodRangeStatus, billingPeriodStatus } from './ranges.ts';
import type { DashboardRange } from './ranges.ts';
import { SUBSCRIPTION_WINDOW_LABELS } from './subscription-types.ts';
import { periodFeeAllocations } from './overview-subscription-kpis.ts';
import { composeTokenParts } from './token-composition.ts';
import type { TokenComposition } from './token-composition.ts';
import { normalizeObservationSliceToExclusive, normalizeTokensToExclusive } from './token-semantics.ts';
import { rankModels, hermesSessionEffort, type ModelIntelligence, type EffortLane } from './model-intelligence.ts';
import { attributeProvenance, observationsFromStoredEvent, projectSessionCohort, COLLECTOR_PARSER_PINS, type EffortPriceCard, type HistoricalComponentQuote, type ParserPin, type ProvenanceObservation, type ProvenanceReport } from './model-provenance.ts';
import { buildPerformanceViewModel, selectPerformanceEvents } from './perf-analytics.ts';
import type { PerformanceWorkspaceViewModel } from './perf-analytics.ts';

export type { PerformanceWorkspaceViewModel } from './perf-analytics.ts';

export type WorkspaceId =
  | 'overview'
  | 'usage'
  | 'performance'
  | 'models'
  | 'providers'
  | 'projects'
  | 'cost'
  | 'subscriptions'
  | 'accounts'
  | 'collectors'
  | 'settings';

export interface NeonGlobalFilters {
  readonly provider: string;
  readonly account: string;
  readonly agent: string;
  readonly model: string;
  readonly project: string;
  readonly search: string;
}

export const DEFAULT_GLOBAL_FILTERS: NeonGlobalFilters = {
  provider: 'all',
  account: 'all',
  agent: 'all',
  model: 'all',
  project: 'all',
  search: '',
};

export interface FilterOption {
  readonly value: string;
  readonly label: string;
  readonly kind?: 'personal' | 'business' | 'api_profile' | 'subscription' | 'local' | 'unattributed';
}

export interface NeonFilterOptions {
  readonly providers: readonly FilterOption[];
  readonly accounts: readonly FilterOption[];
  readonly agents: readonly FilterOption[];
  readonly models: readonly FilterOption[];
  readonly projects: readonly FilterOption[];
}

export interface NeonSourceData {
  readonly snapshot: DashboardSnapshot | null;
  readonly settings: DesktopSettingsV1;
  readonly range: DashboardRange;
  readonly refreshState: RefreshState;
  readonly credentials: readonly CredentialStatus[];
  readonly apiAccounts: readonly ApiAccountStatus[];
  readonly subscriptionLedger: SubscriptionLedgerState | null;
  readonly legacySubscriptions: readonly SubscriptionSnapshot[];
  readonly modelPricing: ModelPricingSnapshot | null;
  readonly exchangeRate?: ExchangeRateSnapshot | null;
  readonly chatGptActivity: ChatGptActivitySummary | null;
  readonly t3CodeGrok: T3CodeGrokActivity | null;
  readonly appInfo: DesktopAppInfo | null;
  readonly desktopCapabilitiesAvailable: boolean;
  readonly filters: NeonGlobalFilters;
  readonly provenanceObservations?: readonly ProvenanceObservation[];
  readonly provenanceParsers?: readonly ParserPin[];
  readonly provenancePriceCards?: readonly EffortPriceCard[];
  readonly historicalQuotes?: readonly HistoricalComponentQuote[];
}

export interface AggregatedTokenTotals {
  readonly input: Metric<number>;
  readonly output: Metric<number>;
  readonly reasoning: Metric<number>;
  readonly cacheRead: Metric<number>;
  readonly cacheWrite: Metric<number>;
  readonly total: Metric<number>;
  readonly cacheHitRatio: Metric<number>;
  readonly estimatedCostUsd: Metric<number>;
  readonly actualCostUsd: Metric<number>;
  /** Kiro credits; a separate unit that is never folded into the USD totals. */
  readonly credits: Metric<number>;
  readonly estimatedCostPartial: boolean;
  readonly estimatedCostMissingBuckets: number;
  readonly estimatedCostTotalBuckets: number;
  readonly observations: number;
}

export interface DailySeriesRow {
  readonly day: string;
  readonly shortDay: string;
  readonly hasObservation: boolean;
  readonly input: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
  readonly total: number | null;
  readonly uncachedInputPlusOutput: number | null;
  readonly estimatedCostUsd: number | null;
  readonly actualCostUsd: number | null;
  readonly cacheHitPct: number | null;
}

export interface ProviderSummaryItem {
  readonly key: string;
  readonly label: string;
  readonly brandId?: ProviderBrandId;
  readonly tokens: AggregatedTokenTotals;
  readonly shareOfTokens: number | null;
  readonly apiEquivUsd: number | null;
  readonly apiEquivPartial: boolean;
  readonly unpricedModels: readonly string[];
  readonly modelCount: number;
  readonly agentCount: number;
}

/** Opt-in USD estimate derived from recorded Kiro credits; never a token-measured value. */
export interface KiroCreditEstimateItem {
  readonly usd: number;
  readonly usdPerCredit: number;
  readonly basis: KiroCreditEstimationMode;
  /** Provenance badge text, e.g. `Est. from Kiro credits (90% cache)`. */
  readonly label: string;
}

export interface ModelAnalyticsItem {
  readonly model: string;
  readonly displayLabel?: string;
  readonly isAggregateRemainder?: boolean;
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly brandId?: ProviderBrandId;
  readonly agents: readonly string[];
  readonly tokens: AggregatedTokenTotals;
  readonly shareOfTokens: number | null;
  readonly pricingKnown: boolean;
  readonly pricingSource?: string;
  readonly pricingDate?: string;
  readonly pricingAgeDays?: number | null;
  readonly pricingIsStale?: boolean;
  readonly registryKind?: 'manual' | 'builtin' | 'external';
  readonly unpricedReason?: UnpricedReason;
  readonly pricingTierNote?: string;
  readonly estimateBasis?: 'fixed_rates' | 'midpoint_of_unresolved_tiers';
  readonly inputUsdPer1M?: number;
  readonly cachedInputUsdPer1M?: number;
  readonly cacheWriteUsdPer1M?: number;
  readonly outputUsdPer1M?: number;
  readonly reasoningUsdPer1M?: number;
  readonly apiEquivUsd: number | null;
  readonly apiEquivRangeUsd?: readonly [number, number];
  readonly estimatedCacheSavingsUsd: number | null;
  readonly performanceCoverage: 'available' | 'partial' | 'unavailable';
  /** Present only when Kiro credit estimation is enabled and the model recorded credits. */
  readonly kiroCreditEstimate?: KiroCreditEstimateItem;
}

export interface ProjectAnalyticsItem {
  readonly projectId: string;
  readonly label: string;
  readonly attributed: boolean;
  readonly agents: readonly string[];
  readonly providers: readonly string[];
  readonly models: readonly string[];
  readonly tokens: AggregatedTokenTotals;
  readonly shareOfTokens: number | null;
  readonly apiEquivUsd: number | null;
  readonly apiEquivPartial: boolean;
  readonly unpricedModels: readonly string[];
}

export interface AgentAnalyticsItem {
  readonly agent: string;
  readonly label: string;
  readonly selectedSource: string;
  readonly skippedSources: readonly string[];
  readonly providers: readonly string[];
  readonly models: readonly string[];
  readonly tokens: AggregatedTokenTotals;
  readonly shareOfTokens: number | null;
  readonly apiEquivUsd: number | null;
  readonly apiEquivPartial: boolean;
  readonly unpricedModels: readonly string[];
}

export interface SessionAnalyticsItem {
  readonly sessionKey: string;
  readonly sessionId: string;
  readonly displaySessionId: string;
  readonly agent: string;
  readonly sourceId: string;
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly brandId?: ProviderBrandId;
  readonly models: readonly string[];
  readonly account: string;
  readonly rawAccountKey: string;
  readonly projectLabel: string;
  readonly attributed: boolean;
  readonly date: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly durationMs: number | null;
  readonly tokens: TokenCounts;
  readonly estimatedCostUsd: Metric<number>;
  readonly actualCostUsd: Metric<number>;
  readonly credits: Metric<number>;
}

export interface CollectorStatusItem {
  readonly catalog: CollectorCatalogEntry;
  readonly status: 'ok' | 'empty' | 'partial' | 'error' | 'unavailable' | 'stale' | 'no_runs' | 'offline' | 'inactive';
  readonly rawStatus?: string;
  readonly latestStartedAt?: string;
  readonly latestFinishedAt?: string | null;
  readonly records: number;
  readonly historyRuns: readonly CollectRunView[];
  readonly diagnostics: readonly CollectDiagnosticView[];
}

export interface CollectorHealthOverview {
  readonly total: number;
  readonly healthyCount: number;
  readonly degradedCount: number;
  readonly unavailableCount: number;
  readonly items: readonly CollectorStatusItem[];
}

export interface ProviderWorkspaceCard {
  readonly id: string;
  readonly name: string;
  readonly brandId?: ProviderBrandId;
  readonly integration?: ProviderIntegrationDefinition;
  readonly providerCard?: ProviderCard;
  readonly syncHealth?: ProviderSyncHealth;
  readonly apiAccounts: readonly ApiAccountStatus[];
  readonly observedSummary?: ProviderSummaryItem;
  readonly balances: DashboardSnapshot['providerState']['balances'];
  readonly quotas: DashboardSnapshot['providerState']['quotas'];
  readonly orgUsageRows: DashboardSnapshot['providerUsage'];
  readonly billingRows: DashboardSnapshot['billing'];
}

export interface SubscriptionProfileItem {
  readonly profile: SubscriptionProfile;
  readonly displayAccount: string;
  readonly brandId?: ProviderBrandId;
  readonly latestReading?: SubscriptionReading;
  readonly allReadings: readonly SubscriptionReading[];
  readonly utilizationPercent: number | null;
  readonly alertTriggered: boolean;
}

export interface NativeCurrencyTotal {
  readonly currency: string;
  readonly exactText: string;
}

export interface CostBillingViewModel {
  readonly costReports: {
    readonly rows: DashboardSnapshot['billing'];
    readonly knownUsdTotal: number | null;
    readonly currencyTotals: readonly NativeCurrencyTotal[];
    readonly count: number;
    readonly outsideRangeCount: number;
    readonly unknownPeriodCount: number;
    readonly partialPeriodCount: number;
    readonly containedCount: number;
    readonly scopeRestricted: boolean;
  };
  readonly invoices: {
    readonly rows: DashboardSnapshot['billing'];
    readonly knownUsdTotal: number | null;
    readonly currencyTotals: readonly NativeCurrencyTotal[];
    readonly count: number;
    readonly outsideRangeCount: number;
    readonly unknownPeriodCount: number;
    readonly partialPeriodCount: number;
    readonly containedCount: number;
    readonly scopeRestricted: boolean;
  };
  readonly subscriptionSpend: {
    readonly usdTotal: number | null;
    readonly inrTotal: number | null;
    readonly readingCount: number;
    readonly note: string;
  };
  readonly apiEquivalent: {
    readonly estimateUsd: number | null;
    readonly minimumUsd: number | null;
    readonly maximumUsd: number | null;
    readonly basis: 'fixed_rates' | 'midpoint_of_unresolved_tiers';
    readonly coverageText: string;
    readonly coverageShare: number | null;
    readonly complete: boolean;
    readonly pricedModelCount: number;
    readonly unpricedModels: readonly string[];
    readonly byModel: readonly ModelAnalyticsItem[];
  };
  /** Null unless the user enabled Kiro credit estimation and credits were recorded in scope. */
  readonly kiroCreditEstimate: {
    readonly usd: number;
    readonly credits: number;
    readonly label: string;
    readonly note: string;
    /** Token-measured API-equivalent plus the credit-derived estimate. */
    readonly combinedApiEquivalentUsd: number;
  } | null;
  readonly historicalValuation: {
    readonly text: string;
    readonly complete: boolean;
    readonly priced: number;
    readonly eligible: number;
    readonly usdNumerator: string | null;
    readonly inrNumerator: string | null;
    readonly withheld: readonly {readonly id: string; readonly reason: string}[];
  };
  readonly estimatedCacheSavings: {
    readonly usd: number | null;
    readonly cacheReadTokens: Metric<number>;
    readonly note: string;
  };
  readonly localElectricity: {
    readonly enabled: boolean;
    readonly available: false;
    readonly note: string;
  };
}

export interface DetectedAccountItem {
  readonly filterKey: string;
  readonly account: string;
  readonly kind: 'personal' | 'business' | 'local' | 'api_profile' | 'subscription' | 'unattributed';
  readonly agents: readonly string[];
  readonly tokens: number | null;
  readonly observations: number;
}

export interface NeonViewModel {
  readonly currency: DesktopCurrency;
  readonly currencyProvenance: ExchangeRateProvenance;
  readonly privacyRedaction: boolean;
  readonly hasSnapshot: boolean;
  readonly isEmpty: boolean;
  readonly range: DashboardRange;
  readonly filterOptions: NeonFilterOptions;
  readonly activeFilterCount: number;
  readonly filterImpactNotice: string | null;
  readonly totals: AggregatedTokenTotals;
  readonly composition: TokenComposition;
  readonly dailySeries: readonly DailySeriesRow[];
  readonly hermesCalendar?: DashboardSnapshot['localUsage']['hermesCalendar'];
  readonly sourceCoverageIssues?: DashboardSnapshot['localUsage']['coverageIssues'];
  readonly providers: readonly ProviderSummaryItem[];
  readonly models: readonly ModelAnalyticsItem[];
  readonly projects: readonly ProjectAnalyticsItem[];
  readonly agents: readonly AgentAnalyticsItem[];
  readonly sessions: readonly SessionAnalyticsItem[];
  readonly collectors: CollectorHealthOverview;
  readonly providerCards: readonly ProviderWorkspaceCard[];
  readonly consumerFamilies: typeof CONSUMER_SUBSCRIPTION_FAMILIES;
  readonly costBilling: CostBillingViewModel;
  readonly performance: PerformanceWorkspaceViewModel;
  readonly modelIntelligence: ModelIntelligence;
  readonly hermesSessionEffort: EffortLane | null;
  readonly provenance: ProvenanceReport;
  readonly subscriptions: {
    readonly profiles: readonly SubscriptionProfileItem[];
    readonly providerQuotas: DashboardSnapshot['providerState']['quotas'];
    readonly legacySnapshots: readonly SubscriptionSnapshot[];
    readonly alertThresholdPct: number;
  };
  readonly accounts: {
    readonly apiAccounts: readonly ApiAccountStatus[];
    readonly legacyCredentials: readonly CredentialStatus[];
    readonly detectedCliAccounts: readonly DetectedAccountItem[];
    readonly subscriptionAccountsCount: number;
  };
  readonly pricingCatalog: readonly ModelPricingCatalogEntry[];
  readonly pricingStaleCount: number;
  readonly syncOverview: ReturnType<typeof buildProviderSyncOverview>;
}

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xai: 'xAI',
  google: 'Google Gemini',
  gemini: 'Google Gemini',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  meta: 'Meta',
  alibaba: 'Alibaba / Qwen',
  moonshot: 'Moonshot / Kimi',
  zhipu: 'Z.AI / GLM',
  zai: 'Z.AI / GLM',
  'b-ai': 'B.AI',
  unknown: 'Unattributed Provider',
};

const KNOWN_MULTI_MODEL_PREFIXES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude[-/]/i, 'anthropic'],
  [/^gpt[-/]|^o\d|^chatgpt/i, 'openai'],
  [/^grok[-/]/i, 'xai'],
  [/^gemini[-/]/i, 'google'],
  [/^deepseek[-/.]/i, 'deepseek'],
  [/^mistral|^codestral/i, 'mistral'],
  [/^glm/i, 'zhipu'],
  [/^kimi|^moonshot/i, 'moonshot'],
  [/^qwen/i, 'alibaba'],
];

export const redactIdentifier = (
  value: string,
  kind: 'project' | 'account' | 'session',
  privacyRedaction: boolean,
): string => {
  if (!privacyRedaction) return value;
  let hash = 0;
  for (let idx = 0; idx < value.length; idx += 1) {
    hash = ((hash << 5) - hash + value.charCodeAt(idx)) | 0;
  }
  const tag = Math.abs(hash).toString(36).toUpperCase().slice(0, 5).padStart(4, '0');
  if (kind === 'project') return `Project-${tag}`;
  if (kind === 'account') return `Account-${tag}`;
  return `sess_${tag.toLowerCase()}`;
};

export const normalizeProviderKey = (raw: string | undefined, model?: string): string => {
  const cleaned = raw?.trim().toLowerCase();
  if (cleaned && cleaned !== '' && cleaned !== 'unknown') {
    if (cleaned.includes('anthropic') || cleaned === 'claude') return 'anthropic';
    if (cleaned.includes('openai') || cleaned === 'chatgpt') return 'openai';
    if (cleaned.includes('xai') || cleaned === 'grok') return 'xai';
    if (cleaned.includes('google') || cleaned.includes('gemini') || cleaned === 'antigravity') return 'google';
    if (cleaned.includes('deepseek')) return 'deepseek';
    if (cleaned.includes('zhipu') || cleaned.includes('z.ai') || cleaned === 'zai') return 'zhipu';
    if (cleaned.includes('b-ai') || cleaned === 'b.ai' || cleaned === 'bai') return 'b-ai';
    return cleaned;
  }
  if (model) {
    for (const [pattern, key] of KNOWN_MULTI_MODEL_PREFIXES) {
      if (pattern.test(model)) return key;
    }
  }
  return 'unknown';
};

export const providerDisplayName = (providerKey: string): string =>
  PROVIDER_DISPLAY_NAMES[providerKey] ?? providerKey.toUpperCase();

const brandForProviderKey = (providerKey: string): ProviderBrandId | undefined => {
  if (providerKey === 'google') return 'gemini';
  if (providerKey === 'zhipu') return 'zai';
  return resolveProviderBrand({ providerName: providerKey });
};

const stableOpaqueAccountToken = (raw: string): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(36)}_${h2.toString(36)}`;
};

const accountFilterKeyForMetric = (
  account: Metric<string>,
  kindHint: 'local' | 'external' = 'local',
): string => {
  if (account.state !== 'known') return '__unattributed__';
  const val = account.value.trim();
  if (!val) return '__unattributed__';
  return `${kindHint}_${stableOpaqueAccountToken(val)}`;
};

const inferAccountKind = (rawValue: string): 'personal' | 'local' | 'business' => {
  const lower = rawValue.trim().toLowerCase();
  if (lower === 'default' || lower === 'personal') return 'personal';
  if (/org|team|work|corp|enterprise|prod/i.test(lower)) return 'business';
  return 'local';
};

const formatAccountDisplayLabel = (
  rawValue: string,
  privacyRedaction: boolean,
  suffix?: string,
): string => {
  const visible = redactIdentifier(rawValue, 'account', privacyRedaction);
  if (rawValue.toLowerCase() === 'default') {
    return suffix ? `Personal (${visible}) · ${suffix}` : `Personal (${visible})`;
  }
  return suffix ? `${visible} · ${suffix}` : visible;
};

/**
 * Sums known values across heterogeneous subsets while returning non-known ONLY
 * when zero elements carry a `known` figure.
 */
const sumKnownOrUnavailable = (metrics: readonly Metric<number>[]): Metric<number> => {
  let anyKnown = false;
  let total = 0;
  for (const metric of metrics) {
    if (metric.state === 'known') {
      anyKnown = true;
      total += metric.value;
    }
  }
  if (anyKnown) return known(total);
  if (metrics.length === 0) return notProvided<number>();
  return { state: mergeAvailability(metrics.map((m) => m.state)) } as Metric<number>;
};

interface CostAggregationDetail {
  readonly amount: Metric<number>;
  readonly partial: boolean;
  readonly missingBuckets: number;
  readonly totalBuckets: number;
}

const sliceGroupCost = (
  slices: readonly ObservationSlice[],
  kind: 'estimated' | 'actual' | 'credits',
  preferAggregate: boolean,
): CostAggregationDetail => {
  if (slices.length === 0) {
    return { amount: notProvided<number>(), partial: false, missingBuckets: 0, totalBuckets: 0 };
  }
  const pickAmount = (slice: ObservationSlice): Metric<number> =>
    kind === 'estimated' ? slice.estimatedCostUsd : kind === 'actual' ? slice.actualCostUsd : slice.credits ?? notProvided<number>();
  const byBucket = new Map<string, ObservationSlice[]>();
  for (const [index, slice] of slices.entries()) {
    // In 24H each slice is its own measured interval, not a parallel
    // model/aggregate representation of the same daily bucket.
    const key = slice.interval ? `interval:${index}` : `${slice.agent}|${slice.date}|${slice.sourceId}`;
    const list = byBucket.get(key) ?? [];
    list.push(slice);
    byBucket.set(key, list);
  }
  const bucketCosts: number[] = [];
  let missingBuckets = 0;
  for (const bucket of byBucket.values()) {
    const withCost = bucket.filter((s) => pickAmount(s).state === 'known');
    if (withCost.length === 0) {
      missingBuckets += 1;
      continue;
    }
    const aggregates = preferAggregate ? withCost.filter((s) => s.model.state !== 'known') : [];
    const models = withCost.filter((s) => s.model.state === 'known');
    const source = bucket[0]?.interval ? withCost : aggregates.length > 0 ? aggregates : models;
    if (source.length === 0) {
      missingBuckets += 1;
      continue;
    }
    bucketCosts.push(
      source.reduce((sum, s) => {
        const amt = pickAmount(s);
        return sum + (amt.state === 'known' ? amt.value : 0);
      }, 0),
    );
  }
  const totalBuckets = byBucket.size;
  if (bucketCosts.length === 0) {
    return { amount: notProvided<number>(), partial: false, missingBuckets, totalBuckets };
  }
  return {
    amount: known(bucketCosts.reduce((sum, v) => sum + v, 0)),
    partial: missingBuckets > 0,
    missingBuckets,
    totalBuckets,
  };
};

const computeCacheHitRatio = (input: Metric<number>, cacheRead: Metric<number>): Metric<number> => {
  if (input.state !== 'known' || cacheRead.state !== 'known') return notProvided<number>();
  const denom = input.value + cacheRead.value;
  if (denom <= 0) return notApplicable<number>();
  return known(cacheRead.value / denom);
};

const aggregateSlices = (
  slices: readonly ObservationSlice[],
  preferAggregateCost: boolean,
): AggregatedTokenTotals => {
  const input = sumKnownOrUnavailable(slices.map((s) => s.tokens.input));
  const output = sumKnownOrUnavailable(slices.map((s) => s.tokens.output));
  const reasoning = sumKnownOrUnavailable(slices.map((s) => s.tokens.reasoning));
  const cacheRead = sumKnownOrUnavailable(slices.map((s) => s.tokens.cacheRead));
  const cacheWrite = sumKnownOrUnavailable(slices.map((s) => s.tokens.cacheWrite));
  const total = sumKnownOrUnavailable(slices.map((s) => s.tokens.total));
  const est = sliceGroupCost(slices, 'estimated', preferAggregateCost);
  const act = sliceGroupCost(slices, 'actual', preferAggregateCost);
  const credits = sliceGroupCost(slices, 'credits', preferAggregateCost);
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total,
    cacheHitRatio: computeCacheHitRatio(input, cacheRead),
    estimatedCostUsd: est.amount,
    actualCostUsd: act.amount,
    credits: credits.amount,
    estimatedCostPartial: est.partial,
    estimatedCostMissingBuckets: est.missingBuckets,
    estimatedCostTotalBuckets: est.totalBuckets,
    observations: slices.length,
  };
};

const totalsFromSummaryRows = (rows: readonly SummaryRow[]): AggregatedTokenTotals => {
  if (rows.length === 0) {
    return {
      input: notProvided<number>(),
      output: notProvided<number>(),
      reasoning: notProvided<number>(),
      cacheRead: notProvided<number>(),
      cacheWrite: notProvided<number>(),
      total: notProvided<number>(),
      cacheHitRatio: notProvided<number>(),
      estimatedCostUsd: notProvided<number>(),
      actualCostUsd: notProvided<number>(),
      credits: notProvided<number>(),
      estimatedCostPartial: false,
      estimatedCostMissingBuckets: 0,
      estimatedCostTotalBuckets: 0,
      observations: 0,
    };
  }
  const input = sumKnownOrUnavailable(rows.map((r) => r.tokens.input));
  const output = sumKnownOrUnavailable(rows.map((r) => r.tokens.output));
  const reasoning = sumKnownOrUnavailable(rows.map((r) => r.tokens.reasoning));
  const cacheRead = sumKnownOrUnavailable(rows.map((r) => r.tokens.cacheRead));
  const cacheWrite = sumKnownOrUnavailable(rows.map((r) => r.tokens.cacheWrite));
  const total = sumKnownOrUnavailable(rows.map((r) => r.tokens.total));
  const knownEstRows = rows.filter((r) => r.estimatedCostUsd.state === 'known').length;
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total,
    cacheHitRatio: computeCacheHitRatio(input, cacheRead),
    estimatedCostUsd: sumKnownOrUnavailable(rows.map((r) => r.estimatedCostUsd)),
    actualCostUsd: sumKnownOrUnavailable(rows.map((r) => r.actualCostUsd)),
    credits: sumKnownOrUnavailable(rows.map((r) => r.credits ?? notProvided<number>())),
    estimatedCostPartial: knownEstRows > 0 && knownEstRows < rows.length,
    estimatedCostMissingBuckets: rows.length - knownEstRows,
    estimatedCostTotalBuckets: rows.length,
    observations: rows.reduce((sum, r) => sum + r.observations, 0),
  };
};

const syntheticSlicesFromSummary = (snapshot: DashboardSnapshot): ObservationSlice[] => {
  const rows = snapshot.localUsage.byModel.length > 0 ? snapshot.localUsage.byModel : snapshot.localUsage.byAgent;
  return rows.map((row) => {
    const modelName = snapshot.localUsage.byModel.length > 0 ? row.key : undefined;
    const providerKey = normalizeProviderKey(undefined, modelName ?? row.agents[0]);
    return {
      date: snapshot.metadata.range.to ?? snapshot.metadata.generatedAt.slice(0, 10),
      agent: row.agents[0] ?? row.key,
      sourceId: 'summary-fallback',
      provider: providerKey === 'unknown' ? notProvided<string>() : known(providerKey),
      channel: notProvided<string>(),
      model: modelName ? known(modelName) : notProvided<string>(),
      account: notProvided<string>(),
      tokens: row.tokens,
      estimatedCostUsd: row.estimatedCostUsd,
      actualCostUsd: row.actualCostUsd,
      credits: row.credits ?? notProvided<number>(),
    };
  });
};

const matchesAccountMetric = (
  metric: Metric<string>,
  filterValue: string,
  apiAccounts: readonly ApiAccountStatus[],
): boolean => {
  if (filterValue === 'all') return true;
  if (filterValue === '__unattributed__') return metric.state !== 'known';
  if (filterValue.startsWith('local_')) {
    return accountFilterKeyForMetric(metric, 'local') === filterValue;
  }
  if (filterValue.startsWith('local:')) {
    const target = filterValue.slice('local:'.length);
    return metric.state === 'known' && metric.value.trim() === target;
  }
  if (filterValue.startsWith('api:')) {
    const profileId = filterValue.slice('api:'.length);
    const prof = apiAccounts.find((a) => a.profile.id === profileId);
    if (metric.state !== 'known') return false;
    const val = metric.value.trim();
    return val === profileId || (prof !== undefined && val.toLowerCase() === prof.profile.alias.toLowerCase());
  }
  if (filterValue.startsWith('acct_')) {
    return accountFilterKeyForMetric(metric, 'external') === filterValue;
  }
  return metric.state === 'known' && metric.value.trim() === filterValue;
};

const matchesFilters = (
  slice: ObservationSlice,
  filters: NeonGlobalFilters,
  apiAccounts: readonly ApiAccountStatus[],
  privacyRedaction: boolean,
): boolean => {
  const providerKey = normalizeProviderKey(
    slice.provider.state === 'known' ? slice.provider.value : undefined,
    slice.model.state === 'known' ? slice.model.value : undefined,
  );
  if (filters.provider !== 'all' && providerKey !== filters.provider) return false;
  if (filters.account !== 'all' && !matchesAccountMetric(slice.account, filters.account, apiAccounts)) return false;
  if (filters.agent !== 'all' && slice.agent !== filters.agent) return false;
  const modelVal = slice.model.state === 'known' ? slice.model.value : '__aggregate_remainder__';
  if (filters.model !== 'all' && modelVal !== filters.model) return false;
  const projectKey = slice.projectId ?? '__unattributed__';
  if (filters.project !== 'all' && projectKey !== filters.project) return false;
  const search = filters.search.trim().toLowerCase();
  if (search !== '') {
    const rawProject = slice.projectLabel ?? 'unattributed';
    const visibleProject = slice.projectId
      ? redactIdentifier(rawProject, 'project', privacyRedaction)
      : 'unattributed';
    const visibleAccount =
      slice.account.state === 'known'
        ? redactIdentifier(slice.account.value, 'account', privacyRedaction)
        : 'unattributed';
    const haystack = [slice.agent, providerKey, providerDisplayName(providerKey), modelVal, visibleProject, visibleAccount]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(search)) return false;
  }
  return true;
};

const buildSummaryRowFromSlices = (key: string, label: string, slices: readonly ObservationSlice[]): SummaryRow => {
  const totals = aggregateSlices(slices, true);
  return {
    key,
    label,
    agents: [...new Set(slices.map((s) => s.agent))].sort(),
    tokens: {
      input: totals.input,
      output: totals.output,
      reasoning: totals.reasoning,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      total: totals.total,
    },
    estimatedCostUsd: totals.estimatedCostUsd,
    actualCostUsd: totals.actualCostUsd,
    credits: totals.credits,
    observations: slices.length,
  };
};

const percentile = (sortedAsc: readonly number[], pct: number): number | null => {
  if (sortedAsc.length === 0) return null;
  const index = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((pct / 100) * sortedAsc.length) - 1));
  return sortedAsc[index] ?? null;
};

const findCatalogEntry = (
  modelName: string,
  catalog: readonly ModelPricingCatalogEntry[],
): ModelPricingCatalogEntry | undefined => {
  const normalized = modelName.trim().toLowerCase();
  return catalog.find(
    (entry) =>
      entry.model.toLowerCase() === normalized ||
      entry.aliases.some((alias) => alias.toLowerCase() === normalized),
  );
};

const parseScaledDecimal = (rawText: string): { readonly coefficient: bigint; readonly scale: number } | null => {
  const canon = canonicalizeDecimalText(rawText);
  if (!canon.ok) return null;
  const neg = canon.value.startsWith('-');
  const unsigned = neg ? canon.value.slice(1) : canon.value;
  const dot = unsigned.indexOf('.');
  const intPart = dot === -1 ? unsigned : unsigned.slice(0, dot);
  const fracPart = dot === -1 ? '' : unsigned.slice(dot + 1);
  const digits = (intPart + fracPart) || '0';
  const coef = BigInt(digits);
  return { coefficient: neg ? -coef : coef, scale: fracPart.length };
};

/** Exact canonical decimal summation grouped by currency without intermediate floats. */
const sumExactBillingByCurrency = (
  rows: DashboardSnapshot['billing'],
): { readonly knownUsdTotal: number | null; readonly currencyTotals: readonly NativeCurrencyTotal[] } => {
  const buckets = new Map<string, { scaledSum: bigint; scale: number }>();
  for (const row of rows) {
    if (row.amount.state !== 'known' || row.currency.state !== 'known') continue;
    const cur = row.currency.value.trim().toUpperCase();
    const parsed = parseScaledDecimal(row.amount.value);
    if (!parsed) continue;
    const existing = buckets.get(cur);
    if (!existing) {
      buckets.set(cur, { scaledSum: parsed.coefficient, scale: parsed.scale });
    } else if (existing.scale === parsed.scale) {
      existing.scaledSum += parsed.coefficient;
    } else if (existing.scale < parsed.scale) {
      const diff = 10n ** BigInt(parsed.scale - existing.scale);
      buckets.set(cur, { scaledSum: existing.scaledSum * diff + parsed.coefficient, scale: parsed.scale });
    } else {
      const diff = 10n ** BigInt(existing.scale - parsed.scale);
      existing.scaledSum += parsed.coefficient * diff;
    }
  }
  const currencyTotals: NativeCurrencyTotal[] = [...buckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([currency, { scaledSum, scale }]) => {
      const neg = scaledSum < 0n;
      const abs = neg ? -scaledSum : scaledSum;
      const raw = abs.toString().padStart(scale + 1, '0');
      const whole = scale === 0 ? raw : raw.slice(0, raw.length - scale);
      const frac = scale === 0 ? '' : `.${raw.slice(raw.length - scale)}`.replace(/\.?0+$/, '');
      return { currency, exactText: `${neg ? '-' : ''}${whole}${frac}` };
    });
  const usdEntry = currencyTotals.find((c) => c.currency === 'USD');
  const usdVal = usdEntry ? Number(usdEntry.exactText) : null;
  return {
    knownUsdTotal: usdVal !== null && Number.isFinite(usdVal) ? usdVal : null,
    currencyTotals,
  };
};

/**
 * Kiro credits in their own unit, e.g. `135.4 credits`. Never converted to
 * the display currency; hidden by the privacy mask like any spend figure.
 */
export const formatCredits = (credits: Metric<number> | undefined): string | null => {
  if (credits?.state !== 'known') return null;
  if (currencyPrivacyMasked()) return '•••• credits';
  return `${credits.value.toLocaleString('en-US', { maximumFractionDigits: 2 })} credits`;
};

export const formatTokenNumber = (value: number | null | undefined): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'Unavailable';
  return compactCountField(known(value)).text;
};

export const formatDurationMs = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  if (mins < 60) return `${mins}m ${remSec}s`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m`;
};

function displayedHistoricalValuation(snapshot: {readonly historicalValuation?: {readonly evidence: readonly {readonly observationId: string; readonly sourceId: string; readonly model: string; readonly date: string; readonly tokens: {readonly input: number; readonly cacheRead: number; readonly cacheWrite: number; readonly output: number; readonly reasoning: number; readonly total: number}; readonly usdNumerator: string; readonly inrNumerator: string | null}[]; readonly withheld: readonly {readonly id: string; readonly reason: string}[]; readonly coverage: {readonly text: string; readonly complete: boolean; readonly priced: number; readonly eligible: number}}} | null | undefined, slices: readonly {readonly sourceId: string; readonly date: string; readonly model: {readonly state: string; readonly value?: string}; readonly tokens: {readonly input: {readonly state: string; readonly value?: number}; readonly cacheRead: {readonly state: string; readonly value?: number}; readonly cacheWrite: {readonly state: string; readonly value?: number}; readonly output: {readonly state: string; readonly value?: number}; readonly reasoning: {readonly state: string; readonly value?: number}; readonly total: {readonly state: string; readonly value?: number}}}[]) {
  const lane = snapshot?.historicalValuation;
  const empty = {text: 'Historical valuation was not projected by the host.', complete: false, priced: 0, eligible: 0, usdNumerator: null, inrNumerator: null, withheld: [] as {id: string; reason: string}[]};
  if (!lane) return empty;
  const accepted = [];
  const withheld = [...lane.withheld];
  for (const evidence of lane.evidence) {
    const slice = slices.find(row => row.model.state === 'known' && row.model.value === evidence.model && row.sourceId === evidence.sourceId && row.date === evidence.date);
    const parts = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'total'] as const;
    const matches = !!slice && parts.every(key => slice.tokens[key].state === 'known' && slice.tokens[key].value === evidence.tokens[key]);
    if (matches) accepted.push(evidence);
    else withheld.push({id: evidence.observationId, reason: 'quote_substitution'});
  }
  return {
    text: lane.coverage.text + (withheld.length > lane.withheld.length ? '; dashboard rejected a substituted quote' : ''),
    complete: lane.coverage.complete && accepted.length === lane.evidence.length,
    priced: accepted.length,
    eligible: lane.coverage.eligible,
    usdNumerator: accepted.length ? accepted.reduce((sum, row) => sum + BigInt(row.usdNumerator), 0n).toString() : null,
    inrNumerator: accepted.length && accepted.every(row => row.inrNumerator) ? accepted.reduce((sum, row) => sum + BigInt(row.inrNumerator!), 0n).toString() : null,
    withheld,
  };
}

const FILTER_SENSITIVE_WORKSPACES: readonly WorkspaceId[] = ['overview', 'usage', 'performance', 'models', 'projects', 'cost'];

export const isWorkspaceFilterEmpty = (view: WorkspaceId, vm: NeonViewModel): boolean => {
  if (vm.activeFilterCount === 0 || vm.totals.observations > 0 || !FILTER_SENSITIVE_WORKSPACES.includes(view)) return false;
  if (view === 'usage') return vm.sessions.length === 0;
  if (view === 'performance' || view === 'models') {
    return vm.performance.totalEvents === 0 && !(view === 'models' && vm.hermesSessionEffort);
  }
  if (view === 'overview' && vm.hermesSessionEffort) return false;
  return true;
};

export const buildNeonViewModel = (input: NeonSourceData): NeonViewModel => {
  const { snapshot, settings, filters } = input;
  const rolling24h = snapshot?.metadata.rolling24h;
  const range = rolling24h ? { ...input.range, rolling24h } : input.range;
  const currency: DesktopCurrency = settings.currency ?? 'USD';
  const privacyRedaction = settings.privacyRedaction;
  const nowMs = snapshot ? Date.parse(snapshot.metadata.generatedAt) || Date.now() : Date.now();
  const currencyProvenance = resolveExchangeRate(settings, input.exchangeRate, nowMs);

  // Sync pricing registries cleanly (resetting external/manual maps so calls stay pure & deterministic)
  installExternalModelRates(input.modelPricing?.entries ?? []);
  const manualList: ManualModelRate[] = Object.entries(settings.manualModelPrices ?? {}).map(([model, entry]) => ({
    model,
    ...entry,
  }));
  installManualModelRates(manualList);
  const kiroEstimation = kiroCreditEstimationSettings(settings);
  const kiroCreditEstimateFor = (credits: Metric<number>, model: string | undefined): KiroCreditEstimateItem | undefined => {
    if (!kiroEstimation.enabled || credits.state !== 'known' || credits.value <= 0) return undefined;
    const { usd, rate } = estimateKiroCreditUsd(credits.value, model, kiroEstimation);
    return { usd, usdPerCredit: rate.usdPerCredit, basis: rate.basis, label: kiroCreditEstimateLabel(rate.basis, kiroEstimation) };
  };
  const pricingCatalog = listModelPricingCatalog();
  const pricingStaleCount = pricingCatalog.filter((entry) => isPricingDateStale(entry.pricingDate, nowMs)).length;

  const unnormalizedSlices: readonly ObservationSlice[] = snapshot
    ? snapshot.localUsage.observations ?? syntheticSlicesFromSummary(snapshot)
    : [];
  const rawSlices: readonly ObservationSlice[] = unnormalizedSlices.map(normalizeObservationSliceToExclusive);

  // Build dropdown options across unfiltered observations & configured accounts
  const providerOptMap = new Map<string, string>();
  const accountOptMap = new Map<string, FilterOption>();
  const agentOptSet = new Set<string>();
  const modelOptSet = new Set<string>();
  const projectOptMap = new Map<string, string>();

  for (const slice of rawSlices) {
    const pKey = normalizeProviderKey(
      slice.provider.state === 'known' ? slice.provider.value : undefined,
      slice.model.state === 'known' ? slice.model.value : undefined,
    );
    providerOptMap.set(pKey, providerDisplayName(pKey));
    if (slice.account.state === 'known') {
      const val = slice.account.value.trim();
      const key = accountFilterKeyForMetric(slice.account, 'local');
      if (!accountOptMap.has(key)) {
        const kind = inferAccountKind(val);
        accountOptMap.set(key, {
          value: key,
          label: formatAccountDisplayLabel(val, privacyRedaction, kind === 'personal' ? 'Local' : 'Profile'),
          kind,
        });
      }
    }
    agentOptSet.add(slice.agent);
    if (slice.model.state === 'known') modelOptSet.add(slice.model.value);
    if (slice.projectId) {
      const displayLabel = redactIdentifier(slice.projectLabel ?? slice.projectId, 'project', privacyRedaction);
      projectOptMap.set(slice.projectId, displayLabel);
    }
  }
  const rawPerfEvents = snapshot?.localUsage.performanceEvents ?? [];
  for (const pe of rawPerfEvents) {
    const pKey = normalizeProviderKey(pe.provider ?? undefined, pe.model ?? undefined);
    providerOptMap.set(pKey, providerDisplayName(pKey));
    agentOptSet.add(pe.agent);
    if (pe.model) modelOptSet.add(pe.model);
    if (pe.projectId && !projectOptMap.has(pe.projectId)) {
      const displayLabel = redactIdentifier(pe.projectId, 'project', privacyRedaction);
      projectOptMap.set(pe.projectId, displayLabel);
    }
  }
  for (const apiAcc of input.apiAccounts) {
    const key = `api:${apiAcc.profile.id}`;
    accountOptMap.set(key, {
      value: key,
      label: formatAccountDisplayLabel(apiAcc.profile.alias, privacyRedaction, `${apiAcc.profile.provider.toUpperCase()} API`),
      kind: 'api_profile',
    });
  }
  if (rawSlices.some((s) => s.account.state !== 'known')) {
    accountOptMap.set('__unattributed__', {
      value: '__unattributed__',
      label: 'Unattributed Account',
      kind: 'unattributed',
    });
  }
  if (rawSlices.some((s) => !s.projectId)) {
    projectOptMap.set('__unattributed__', 'Unattributed / No Project');
  }

  const filterOptions: NeonFilterOptions = {
    providers: [...providerOptMap.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([value, label]) => ({ value, label })),
    accounts: [...accountOptMap.values()].sort((a, b) => {
      if (a.value === '__unattributed__') return 1;
      if (b.value === '__unattributed__') return -1;
      return a.label.localeCompare(b.label);
    }),
    agents: [...agentOptSet].sort().map((value) => ({ value, label: value })),
    models: [...modelOptSet].sort().map((value) => ({ value, label: value })),
    projects: [...projectOptMap.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([value, label]) => ({ value, label })),
  };

  const activeFilterCount =
    (filters.provider !== 'all' ? 1 : 0) +
    (filters.account !== 'all' ? 1 : 0) +
    (filters.agent !== 'all' ? 1 : 0) +
    (filters.model !== 'all' ? 1 : 0) +
    (filters.project !== 'all' ? 1 : 0) +
    (filters.search.trim() !== '' ? 1 : 0);

  const hasSubFilter = activeFilterCount > 0;
  const filteredSlices = hasSubFilter
    ? rawSlices.filter((slice) => matchesFilters(slice, filters, input.apiAccounts, privacyRedaction))
    : rawSlices;
  const filteredPerfEvents = selectPerformanceEvents({ events: rawPerfEvents, range, filters, privacyRedaction,
    apiProfileFilterKeys: new Set(input.apiAccounts.map(a => `api:${a.profile.id}`)), projectLabels: projectOptMap,
    normalizeProviderKey, providerDisplayName, accountFilterKeyForMetric, redactIdentifier });
  const perfByModel = new Map<string, { events: number; streaming: number; latency: boolean }>();
  for (const event of filteredPerfEvents) {
    if (!event.model) continue;
    const coverage = perfByModel.get(event.model) ?? { events: 0, streaming: 0, latency: false };
    coverage.events++;
    if (event.measurementKind === 'streaming_generation') coverage.streaming++;
    coverage.latency ||= event.e2eLatencyMs !== null;
    perfByModel.set(event.model, coverage);
  }

  const isFilteredByModelOrProject = filters.model !== 'all' || filters.project !== 'all';

  let filterImpactNotice: string | null = null;
  if (hasSubFilter) {
    const scopeParts: string[] = [];
    if (filters.account !== 'all') {
      const selectedAccLabel = accountOptMap.get(filters.account)?.label ?? filters.account;
      scopeParts.push(
        `Account filter (${selectedAccLabel}) slices local observations, sessions & API-equivalent estimates directly; org billing & quotas only match rows carrying explicit account metadata.`,
      );
    }
    if (filters.provider !== 'all' && filters.account === 'all') {
      scopeParts.push(
        `Provider filter (${providerDisplayName(filters.provider)}) narrows local observations, sessions, org billing & provider sync cards.`,
      );
    }
    if (filters.agent !== 'all' || filters.model !== 'all' || filters.project !== 'all' || filters.search.trim() !== '') {
      scopeParts.push(
        'Agent/model/project/search filters apply to local observations, charts, and sessions; provider-level org invoices without per-project/agent tags remain in their own lane.',
      );
    }
    filterImpactNotice = scopeParts.join(' ');
  }

  // Reconcile headline totals consistently on normalized exclusive slices when observations match summary total
  const rawTotalSum = unnormalizedSlices.reduce(
    (s, row) => s + (row.tokens.total.state === 'known' ? row.tokens.total.value : 0),
    0,
  );
  const byAgentTotalSum = (snapshot?.localUsage.byAgent ?? []).reduce(
    (s, row) => s + (row.tokens.total.state === 'known' ? row.tokens.total.value : 0),
    0,
  );
  const observationsMatchSummary =
    snapshot === null ||
    snapshot.localUsage.byAgent.length === 0 ||
    rawTotalSum === byAgentTotalSum;

  const totals: AggregatedTokenTotals = !snapshot
    ? aggregateSlices([], true)
    : !hasSubFilter && !observationsMatchSummary
      ? totalsFromSummaryRows(snapshot.localUsage.byAgent)
      : aggregateSlices(filteredSlices, !isFilteredByModelOrProject);

  const composition = composeTokenParts({
    input: totals.input,
    output: totals.output,
    cacheRead: totals.cacheRead,
    total: totals.total,
  });

  // Daily series (always derived from normalized exclusive slices so charts never double-count cache/reasoning!)
  const dayKeys = dayKeysInRange(range);
  const byDaySliceMap = new Map<string, ObservationSlice[]>();
  for (const slice of filteredSlices) {
    if (slice.unallocatedByDay) continue;
    const arr = byDaySliceMap.get(slice.date) ?? [];
    arr.push(slice);
    byDaySliceMap.set(slice.date, arr);
  }
  const byDaySummaryMap = new Map((snapshot?.localUsage.byDay ?? []).map((row) => [row.key, row] as const));

  const dailySeries: DailySeriesRow[] = dayKeys.map((day) => {
    const shortDay = day.slice(5);
    const daySlices = byDaySliceMap.get(day);
    if (daySlices && daySlices.length > 0 && observationsMatchSummary) {
      const agg = aggregateSlices(daySlices, !isFilteredByModelOrProject);
      const inp = agg.input.state === 'known' ? agg.input.value : null;
      const out = agg.output.state === 'known' ? agg.output.value : null;
      return {
        day,
        shortDay,
        hasObservation: true,
        input: inp,
        cacheRead: agg.cacheRead.state === 'known' ? agg.cacheRead.value : null,
        cacheWrite: agg.cacheWrite.state === 'known' ? agg.cacheWrite.value : null,
        output: out,
        reasoning: agg.reasoning.state === 'known' ? agg.reasoning.value : null,
        total: agg.total.state === 'known' ? agg.total.value : null,
        uncachedInputPlusOutput: inp !== null && out !== null ? inp + out : agg.total.state === 'known' ? agg.total.value : null,
        estimatedCostUsd: agg.estimatedCostUsd.state === 'known' ? agg.estimatedCostUsd.value : null,
        actualCostUsd: agg.actualCostUsd.state === 'known' ? agg.actualCostUsd.value : null,
        cacheHitPct: agg.cacheHitRatio.state === 'known' ? Math.round(agg.cacheHitRatio.value * 1000) / 10 : null,
      };
    }
    if (!hasSubFilter && !observationsMatchSummary && byDaySummaryMap.has(day)) {
      const row = byDaySummaryMap.get(day)!;
      const inp = row.tokens.input.state === 'known' ? row.tokens.input.value : null;
      const out = row.tokens.output.state === 'known' ? row.tokens.output.value : null;
      const cacheR = row.tokens.cacheRead.state === 'known' ? row.tokens.cacheRead.value : null;
      const cacheW = row.tokens.cacheWrite.state === 'known' ? row.tokens.cacheWrite.value : null;
      const reason = row.tokens.reasoning.state === 'known' ? row.tokens.reasoning.value : null;
      const tot = row.tokens.total.state === 'known' ? row.tokens.total.value : null;
      const ratio = inp !== null && cacheR !== null && inp + cacheR > 0 ? Math.round((cacheR / (inp + cacheR)) * 1000) / 10 : null;
      return {
        day,
        shortDay,
        hasObservation: true,
        input: inp,
        cacheRead: cacheR,
        cacheWrite: cacheW,
        output: out,
        reasoning: reason,
        total: tot,
        uncachedInputPlusOutput: inp !== null && out !== null ? inp + out : tot,
        estimatedCostUsd: row.estimatedCostUsd.state === 'known' ? row.estimatedCostUsd.value : null,
        actualCostUsd: row.actualCostUsd.state === 'known' ? row.actualCostUsd.value : null,
        cacheHitPct: ratio,
      };
    }
    return {
      day,
      shortDay,
      hasObservation: false,
      input: null,
      cacheRead: null,
      cacheWrite: null,
      output: null,
      reasoning: null,
      total: null,
      uncachedInputPlusOutput: null,
      estimatedCostUsd: null,
      actualCostUsd: null,
      cacheHitPct: null,
    };
  });

  const knownGrandTotal = totals.total.state === 'known' && totals.total.value > 0 ? totals.total.value : null;

  // Group slices by model (explicitly preserving non-zero aggregate remainder rows for exact reconciliation)
  const byModelMap = new Map<string, ObservationSlice[]>();
  const remainderSlices: ObservationSlice[] = [];
  for (const slice of filteredSlices) {
    if (slice.model.state === 'known') {
      const arr = byModelMap.get(slice.model.value) ?? [];
      arr.push(slice);
      byModelMap.set(slice.model.value, arr);
    } else if (slice.tokens.total.state !== 'known' || slice.tokens.total.value > 0) {
      remainderSlices.push(slice);
    }
  }

  const modelSummaryRows: SummaryRow[] = [...byModelMap.entries()].map(([model, list]) =>
    buildSummaryRowFromSlices(model, model, list),
  );
  const apiEquivReport = estimateApiEquivalentCost(modelSummaryRows, { tokensAlreadyExclusive: true });
  const livePricingMap = new Map((input.modelPricing?.entries ?? []).map((m) => [m.model.toLowerCase(), m] as const));

  const models: ModelAnalyticsItem[] = [...byModelMap.entries()]
    .map(([model, list]): ModelAnalyticsItem => {
      const agg = aggregateSlices(list, false);
      const agents = [...new Set(list.map((s) => s.agent))].sort();
      const firstProvider = list.find((s) => s.provider.state === 'known')?.provider;
      const providerKey = normalizeProviderKey(
        firstProvider?.state === 'known' ? firstProvider.value : undefined,
        model,
      );
      const summaryRow = buildSummaryRowFromSlices(model, model, list);
      const kiroCreditEstimate = kiroCreditEstimateFor(agg.credits, model);
      const modelEst = estimateApiEquivalentModelCost(summaryRow, { tokensAlreadyExclusive: true });
      const catalogEntry = findCatalogEntry(model, pricingCatalog);
      const liveEntry = livePricingMap.get(model.toLowerCase());
      const totVal = agg.total.state === 'known' ? agg.total.value : null;

      let estimatedCacheSavingsUsd: number | null = null;
      if (agg.cacheRead.state === 'known' && agg.cacheRead.value > 0) {
        if (catalogEntry) {
          const diff = Math.max(0, catalogEntry.input.estimate - catalogEntry.cacheRead.estimate);
          estimatedCacheSavingsUsd = (agg.cacheRead.value / 1_000_000) * diff;
        } else if (liveEntry) {
          const inputMid = (liveEntry.input.min + liveEntry.input.max) / 2;
          const cacheMid = (liveEntry.cacheRead.min + liveEntry.cacheRead.max) / 2;
          estimatedCacheSavingsUsd = (agg.cacheRead.value / 1_000_000) * Math.max(0, inputMid - cacheMid);
        }
      }

      const inputRateNumeric = catalogEntry
        ? catalogEntry.input.estimate
        : liveEntry
          ? (liveEntry.input.min + liveEntry.input.max) / 2
          : undefined;
      const cachedInputRateNumeric = catalogEntry
        ? catalogEntry.cacheRead.estimate
        : liveEntry
          ? (liveEntry.cacheRead.min + liveEntry.cacheRead.max) / 2
          : undefined;
      const cacheWriteRateNumeric = catalogEntry?.cacheWrite
        ? catalogEntry.cacheWrite.estimate
        : liveEntry?.cacheWrite
          ? (liveEntry.cacheWrite.min + liveEntry.cacheWrite.max) / 2
          : undefined;
      const outputRateNumeric = catalogEntry
        ? catalogEntry.output.estimate
        : liveEntry
          ? (liveEntry.output.min + liveEntry.output.max) / 2
          : undefined;
      const reasoningRateNumeric = catalogEntry?.reasoning
        ? catalogEntry.reasoning.estimate
        : outputRateNumeric;

      const apiEquivVal = modelEst.estimatedUsd.state === 'known' ? modelEst.estimatedUsd.value : null;
      const minVal = modelEst.minimumUsd.state === 'known' ? modelEst.minimumUsd.value : null;
      const maxVal = modelEst.maximumUsd.state === 'known' ? modelEst.maximumUsd.value : null;
      const pricingKnown = modelEst.priced && apiEquivVal !== null;
      const pDate = modelEst.priced ? modelEst.pricingDate : catalogEntry?.pricingDate ?? liveEntry?.verifiedAt;
      const pricingAgeDays =
        pDate && Number.isFinite(Date.parse(pDate))
          ? Math.max(0, Math.floor((nowMs - Date.parse(pDate)) / 86_400_000))
          : null;
      const pricingIsStale = pDate ? isPricingDateStale(pDate, nowMs) : false;

      return {
        model,
        providerKey,
        providerLabel: providerDisplayName(providerKey),
        brandId: resolveProviderBrand({ modelKey: model }) ?? brandForProviderKey(providerKey),
        agents,
        tokens: agg,
        shareOfTokens: knownGrandTotal && totVal !== null ? totVal / knownGrandTotal : null,
        pricingKnown,
        ...(modelEst.registryKind
          ? { registryKind: modelEst.registryKind }
          : catalogEntry
            ? { registryKind: catalogEntry.registryKind }
            : {}),
        ...(pricingKnown
          ? {
              ...(modelEst.source ? { pricingSource: modelEst.source } : {}),
              pricingDate: modelEst.pricingDate,
              pricingAgeDays,
              pricingIsStale,
              estimateBasis: modelEst.estimateBasis,
            }
          : {
              ...(modelEst.source
                ? { pricingSource: modelEst.source }
                : liveEntry
                  ? { pricingSource: liveEntry.source }
                  : {}),
              ...(pDate ? { pricingDate: pDate, pricingAgeDays, pricingIsStale } : {}),
              ...(modelEst.unpricedReason ? { unpricedReason: modelEst.unpricedReason } : {}),
            }),
        ...(inputRateNumeric === undefined ? {} : { inputUsdPer1M: inputRateNumeric }),
        ...(cachedInputRateNumeric === undefined ? {} : { cachedInputUsdPer1M: cachedInputRateNumeric }),
        ...(cacheWriteRateNumeric === undefined ? {} : { cacheWriteUsdPer1M: cacheWriteRateNumeric }),
        ...(outputRateNumeric === undefined ? {} : { outputUsdPer1M: outputRateNumeric }),
        ...(reasoningRateNumeric === undefined ? {} : { reasoningUsdPer1M: reasoningRateNumeric }),
        apiEquivUsd: apiEquivVal,
        ...(minVal !== null && maxVal !== null ? { apiEquivRangeUsd: [minVal, maxVal] as const } : {}),
        estimatedCacheSavingsUsd,
        ...(kiroCreditEstimate ? { kiroCreditEstimate } : {}),
        performanceCoverage: (() => {
          const coverage = perfByModel.get(model);
          if (!coverage) return 'unavailable' as const;
          if (coverage.streaming === coverage.events) return 'available' as const;
          if (coverage.streaming > 0 || coverage.latency) return 'partial' as const;
          return 'unavailable' as const;
        })(),
      };
    })
    .sort((a, b) => {
      const av = a.tokens.total.state === 'known' ? a.tokens.total.value : -1;
      const bv = b.tokens.total.state === 'known' ? b.tokens.total.value : -1;
      return bv - av;
    });

  if (remainderSlices.length > 0) {
    const remAgg = aggregateSlices(remainderSlices, true);
    const remTotal = remAgg.total.state === 'known' ? remAgg.total.value : null;
    const remainderKiroEstimate = kiroCreditEstimateFor(remAgg.credits, undefined);
    models.push({
      model: '__aggregate_remainder__',
      displayLabel: 'Aggregate Remainder (Unattributed Model)',
      isAggregateRemainder: true,
      providerKey: 'unknown',
      providerLabel: 'Unattributed Provider',
      agents: [...new Set(remainderSlices.map((s) => s.agent))].sort(),
      tokens: remAgg,
      shareOfTokens: knownGrandTotal && remTotal !== null ? remTotal / knownGrandTotal : null,
      pricingKnown: false,
      unpricedReason: 'unknown_model',
      apiEquivUsd: null,
      estimatedCacheSavingsUsd: null,
      performanceCoverage: 'unavailable',
      ...(remainderKiroEstimate ? { kiroCreditEstimate: remainderKiroEstimate } : {}),
    });
  }

  // Group slices by provider
  const byProviderMap = new Map<string, ObservationSlice[]>();
  for (const slice of filteredSlices) {
    const pKey = normalizeProviderKey(
      slice.provider.state === 'known' ? slice.provider.value : undefined,
      slice.model.state === 'known' ? slice.model.value : undefined,
    );
    const arr = byProviderMap.get(pKey) ?? [];
    arr.push(slice);
    byProviderMap.set(pKey, arr);
  }
  const providers: ProviderSummaryItem[] = [...byProviderMap.entries()]
    .map(([key, list]): ProviderSummaryItem => {
      const agg = aggregateSlices(list, !isFilteredByModelOrProject);
      const modelSet = new Set(list.flatMap((s) => (s.model.state === 'known' ? [s.model.value] : [])));
      const agentSet = new Set(list.map((s) => s.agent));
      const matchingModels = models.filter((m) => !m.isAggregateRemainder && m.providerKey === key);
      const unpricedModels = matchingModels.filter((m) => !m.pricingKnown).map((m) => m.model);
      const knownEquivs = matchingModels.filter((m) => m.apiEquivUsd !== null).map((m) => m.apiEquivUsd!);
      const totVal = agg.total.state === 'known' ? agg.total.value : null;
      return {
        key,
        label: providerDisplayName(key),
        brandId: brandForProviderKey(key),
        tokens: agg,
        shareOfTokens: knownGrandTotal && totVal !== null ? totVal / knownGrandTotal : null,
        apiEquivUsd: knownEquivs.length > 0 ? knownEquivs.reduce((s, v) => s + v, 0) : null,
        apiEquivPartial: unpricedModels.length > 0 && knownEquivs.length > 0,
        unpricedModels,
        modelCount: modelSet.size,
        agentCount: agentSet.size,
      };
    })
    .sort((a, b) => {
      const av = a.tokens.total.state === 'known' ? a.tokens.total.value : -1;
      const bv = b.tokens.total.state === 'known' ? b.tokens.total.value : -1;
      return bv - av;
    });

  // Group slices by project (explicitly separating Unattributed)
  const byProjectMap = new Map<string, { label: string; attributed: boolean; slices: ObservationSlice[] }>();
  for (const slice of filteredSlices) {
    const id = slice.projectId ?? '__unattributed__';
    const attributed = Boolean(slice.projectId);
    const label = attributed
      ? redactIdentifier(slice.projectLabel ?? slice.projectId!, 'project', privacyRedaction)
      : 'Unattributed / Global Sessions';
    const entry = byProjectMap.get(id) ?? { label, attributed, slices: [] };
    entry.slices.push(slice);
    byProjectMap.set(id, entry);
  }
  const projects: ProjectAnalyticsItem[] = [...byProjectMap.entries()]
    .map(([projectId, entry]): ProjectAnalyticsItem => {
      const agg = aggregateSlices(entry.slices, projectId === '__unattributed__' && !isFilteredByModelOrProject);
      const modelRows = [...new Set(entry.slices.flatMap((s) => (s.model.state === 'known' ? [s.model.value] : [])))].sort();
      const projModels = modelRows.map((m) =>
        buildSummaryRowFromSlices(
          m,
          m,
          entry.slices.filter((s) => s.model.state === 'known' && s.model.value === m),
        ),
      );
      const projEquiv = estimateApiEquivalentCost(projModels, { tokensAlreadyExclusive: true });
      const totVal = agg.total.state === 'known' ? agg.total.value : null;
      return {
        projectId,
        label: entry.label,
        attributed: entry.attributed,
        agents: [...new Set(entry.slices.map((s) => s.agent))].sort(),
        providers: [
          ...new Set(
            entry.slices.map((s) =>
              providerDisplayName(
                normalizeProviderKey(
                  s.provider.state === 'known' ? s.provider.value : undefined,
                  s.model.state === 'known' ? s.model.value : undefined,
                ),
              ),
            ),
          ),
        ].sort(),
        models: modelRows,
        tokens: agg,
        shareOfTokens: knownGrandTotal && totVal !== null ? totVal / knownGrandTotal : null,
        apiEquivUsd: projEquiv.estimatedUsd.state === 'known' ? projEquiv.estimatedUsd.value : null,
        apiEquivPartial: projEquiv.unpricedModels.length > 0 && projEquiv.pricedModels > 0,
        unpricedModels: projEquiv.unpricedModels,
      };
    })
    .sort((a, b) => {
      const av = a.tokens.total.state === 'known' ? a.tokens.total.value : -1;
      const bv = b.tokens.total.state === 'known' ? b.tokens.total.value : -1;
      return bv - av;
    });

  // Group slices by coding agent
  const selectionMap = new Map((snapshot?.localUsage.selections ?? []).map((sel) => [sel.agent, sel] as const));
  const byAgentMap = new Map<string, ObservationSlice[]>();
  for (const slice of filteredSlices) {
    const arr = byAgentMap.get(slice.agent) ?? [];
    arr.push(slice);
    byAgentMap.set(slice.agent, arr);
  }
  const agents: AgentAnalyticsItem[] = [...byAgentMap.entries()]
    .map(([agent, list]): AgentAnalyticsItem => {
      const agg = aggregateSlices(list, !isFilteredByModelOrProject);
      const sel = selectionMap.get(agent);
      const modelList = [...new Set(list.flatMap((s) => (s.model.state === 'known' ? [s.model.value] : [])))].sort();
      const agentEst = estimateApiEquivalentCost(
        modelList.map((m) =>
          buildSummaryRowFromSlices(
            m,
            m,
            list.filter((s) => s.model.state === 'known' && s.model.value === m),
          ),
        ),
        { tokensAlreadyExclusive: true },
      );
      const totVal = agg.total.state === 'known' ? agg.total.value : null;
      return {
        agent,
        label: agent,
        selectedSource: sel?.selectedSourceId ?? list[0]?.sourceId ?? 'unknown',
        skippedSources: sel?.skippedSourceIds ?? [],
        providers: [
          ...new Set(
            list.map((s) =>
              providerDisplayName(
                normalizeProviderKey(
                  s.provider.state === 'known' ? s.provider.value : undefined,
                  s.model.state === 'known' ? s.model.value : undefined,
                ),
              ),
            ),
          ),
        ].sort(),
        models: modelList,
        tokens: agg,
        shareOfTokens: knownGrandTotal && totVal !== null ? totVal / knownGrandTotal : null,
        apiEquivUsd: agentEst.estimatedUsd.state === 'known' ? agentEst.estimatedUsd.value : null,
        apiEquivPartial: agentEst.unpricedModels.length > 0 && agentEst.pricedModels > 0,
        unpricedModels: agentEst.unpricedModels,
      };
    })
    .sort((a, b) => {
      const av = a.tokens.total.state === 'known' ? a.tokens.total.value : -1;
      const bv = b.tokens.total.state === 'known' ? b.tokens.total.value : -1;
      return bv - av;
    });

  // Sessions normalized & filtered consistently
  const rawSessions: readonly SessionDetailRow[] = snapshot?.localUsage.recentSessions ?? [];
  const sessions: SessionAnalyticsItem[] = rawSessions
    .filter((sess) => {
      const pKey = normalizeProviderKey(
        sess.provider.state === 'known' ? sess.provider.value : undefined,
        sess.models[0],
      );
      if (filters.provider !== 'all' && pKey !== filters.provider) return false;
      if (filters.account !== 'all' && !matchesAccountMetric(sess.account, filters.account, input.apiAccounts)) return false;
      if (filters.agent !== 'all' && sess.agent !== filters.agent) return false;
      if (filters.model !== 'all' && !sess.models.includes(filters.model)) return false;
      const projKey = sess.projectId ?? '__unattributed__';
      if (filters.project !== 'all' && projKey !== filters.project) return false;
      const search = filters.search.trim().toLowerCase();
      if (search !== '') {
        const hay = [
          sess.agent,
          pKey,
          ...sess.models,
          sess.projectId ? redactIdentifier(sess.projectLabel ?? sess.projectId, 'project', privacyRedaction) : 'unattributed',
          sess.account.state === 'known' ? redactIdentifier(sess.account.value, 'account', privacyRedaction) : 'unattributed',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    })
    .map((sess): SessionAnalyticsItem => {
      const pKey = normalizeProviderKey(
        sess.provider.state === 'known' ? sess.provider.value : undefined,
        sess.models[0],
      );
      const attributed = Boolean(sess.projectId);
      const projectLabel = attributed
        ? redactIdentifier(sess.projectLabel ?? sess.projectId!, 'project', privacyRedaction)
        : 'Unattributed';
      const rawAccountKey = accountFilterKeyForMetric(sess.account, 'local');
      const account =
        sess.account.state === 'known'
          ? redactIdentifier(sess.account.value, 'account', privacyRedaction)
          : 'Unattributed';
      const exclusiveSessionTokens = normalizeTokensToExclusive(sess.sourceId, sess.agent, sess.tokens).tokens;
      return {
        sessionKey: sess.sessionKey,
        sessionId: sess.sessionId,
        displaySessionId: redactIdentifier(sess.sessionId, 'session', privacyRedaction),
        agent: sess.agent,
        sourceId: sess.sourceId,
        providerKey: pKey,
        providerLabel: providerDisplayName(pKey),
        brandId: brandForProviderKey(pKey),
        models: sess.models,
        account,
        rawAccountKey,
        projectLabel,
        attributed,
        date: sess.date,
        startedAt: sess.startedAt,
        endedAt: sess.endedAt,
        durationMs: sess.durationMs,
        tokens: exclusiveSessionTokens,
        estimatedCostUsd: sess.estimatedCostUsd,
        actualCostUsd: sess.actualCostUsd,
        credits: sess.credits ?? notProvided<number>(),
      };
    });

  // Collectors Health (Workspace 10)
  const allRuns = snapshot?.collection.runs ?? [];
  const runsBySource = new Map<string, CollectRunView[]>();
  for (const run of allRuns) {
    const arr = runsBySource.get(run.sourceId) ?? [];
    arr.push(run);
    runsBySource.set(run.sourceId, arr);
  }
  const staleThresholdMs = Math.max(60, (settings.refreshIntervalMinutes ?? 15) * 3) * 60_000;

  const observedPerformance = ['antigravity-perf','codex-perf','hermes-perf','t3code-perf']
    .filter(id=>runsBySource.has(id))
    .map((id):CollectorCatalogEntry=>({id,name:id.replace('-perf',' performance'),lane:'local_history',
      target:id.replace('-perf',''),mechanism:'Local metadata',description:'Performance adapter observations and collection health',networkRequired:false}));
  const observedLiveHistory: CollectorCatalogEntry[] = runsBySource.has('codex-usage') ? [{
    id: 'codex-usage', name: 'Codex Local History', lane: 'local_history', target: 'Codex',
    mechanism: 'Local JSONL parser', description: 'Reads measured usage from current and archived Codex rollouts.', networkRequired: false,
  }] : [];
  const collectorItems: CollectorStatusItem[] = [...PRODUCTION_COLLECTORS_CATALOG,...observedLiveHistory,...observedPerformance].map((catalog): CollectorStatusItem => {
    const historyRuns = runsBySource.get(catalog.id) ?? [];
    const latest = historyRuns[0];
    if (!latest) {
      return {
        catalog,
        status: catalog.consumerStub ? 'unavailable' : catalog.networkRequired && settings.offline ? 'offline' : 'no_runs',
        records: 0,
        historyRuns: [],
        diagnostics: [],
      };
    }
    let status: CollectorStatusItem['status'];
    if (latest.status === 'error') status = 'error';
    else if (latest.status === 'partial') status = 'partial';
    else if (latest.status === 'unavailable') {
      const missingCode = catalog.id === 't3code-antigravity' ? 't3code_db_missing'
        : catalog.id === 't3code-grok-usage' ? 't3_grok_cache_absent' : undefined;
      const notes = latest.diagnostics ?? [];
      status = missingCode && latest.records === 0 && notes.length > 0 &&
        notes.every(d => d.level === 'info' && d.code === missingCode) ? 'inactive' : 'unavailable';
    }
    else if (latest.status === 'empty') status = 'empty';
    else if (latest.status === 'ok' || latest.status === 'cached') status = 'ok';
    else status = 'unavailable';

    if ((status === 'ok' || status === 'empty') && latest.finishedAt) {
      const finishedMs = Date.parse(latest.finishedAt);
      if (Number.isFinite(finishedMs) && nowMs - finishedMs > staleThresholdMs) {
        status = 'stale';
      }
    }
    return {
      catalog,
      status,
      rawStatus: latest.status,
      latestStartedAt: latest.startedAt,
      latestFinishedAt: latest.finishedAt,
      records: latest.records,
      historyRuns,
      diagnostics: latest.diagnostics ?? [],
    };
  });

  const collectors: CollectorHealthOverview = {
    total: collectorItems.length,
    healthyCount: collectorItems.filter((c) => c.status === 'ok' || c.status === 'empty').length,
    degradedCount: collectorItems.filter((c) => c.status === 'partial' || c.status === 'error' || c.status === 'stale').length,
    unavailableCount: collectorItems.filter((c) => c.status === 'unavailable' || c.status === 'no_runs' || c.status === 'offline' || c.status === 'inactive').length,
    items: collectorItems,
  };

  // Filter billing & provider usage by selected range, provider, and account cleanly
  const filterBillingLane = (kind: 'cost_report' | 'invoice') => {
    const matchingKind = (snapshot?.billing ?? []).filter((b) => {
      if (b.billingKind !== kind) return false;
      if (filters.provider !== 'all' && normalizeProviderKey(b.provider) !== filters.provider) return false;
      if (filters.account !== 'all' && !matchesAccountMetric(b.account, filters.account, input.apiAccounts)) return false;
      return true;
    });
    const visible: typeof matchingKind = [];
    const contained: typeof matchingKind = [];
    let outsideRangeCount=0,unknownPeriodCount=0,partialPeriodCount=0;
    for(const r of matchingKind){
      const status=billingPeriodStatus({
        ...(r.periodStart.state==='known'?{start:r.periodStart.value}:{}),
        ...(r.periodEnd.state==='known'?{end:r.periodEnd.value}:{})
      },range);
      if(status==='outside'){outsideRangeCount++;continue;}
      visible.push(r);
      if(status==='contained')contained.push(r);
      else if(status==='partial')partialPeriodCount++;
      else unknownPeriodCount++;
    }
    // A local model/project/agent filter cannot allocate provider invoice totals.
    const scopeRestricted=filters.model!=='all'||filters.project!=='all'||filters.agent!=='all';
    return {rows:visible,contained,scopeRestricted,outsideRangeCount,unknownPeriodCount,partialPeriodCount};
  };
  const costReportLane=filterBillingLane('cost_report');
  const invoiceLane=filterBillingLane('invoice');
  const costReportTotals=sumExactBillingByCurrency(costReportLane.scopeRestricted?[]:costReportLane.contained);
  const invoiceTotals=sumExactBillingByCurrency(invoiceLane.scopeRestricted?[]:invoiceLane.contained);
  const filteredProviderUsage = (snapshot?.providerUsage ?? []).filter((u) => {
    if (filters.provider !== 'all' && normalizeProviderKey(u.provider) !== filters.provider) return false;
    if (filters.account !== 'all' && !matchesAccountMetric(u.account, filters.account, input.apiAccounts)) return false;
    const period = { start: u.periodStart, end: u.periodEnd };
    return rolling24h ? billingPeriodStatus(period, range) === 'contained' : periodRangeStatus(period, range) !== 'outside';
  });

  // Provider Sync & Cards (Workspace 5)
  const syncOverview = snapshot
    ? buildProviderSyncOverview(snapshot, input.credentials, settings)
    : buildProviderSyncOverview({ collection: { runs: [] } }, input.credentials, settings);
  const legacyProviderCards = snapshot
    ? buildProviderCards(rolling24h ? { ...snapshot, providerUsage: filteredProviderUsage } : snapshot, range)
    : [];
  const cardById = new Map(legacyProviderCards.map((c) => [c.id, c] as const));
  const syncById = new Map(syncOverview.providers.map((s) => [s.id, s] as const));

  const providerCardIds = ['b-ai', 'xai', 'openai', 'anthropic', 'google', 'deepseek', 'zhipu'] as const;
  const providerCards: ProviderWorkspaceCard[] = providerCardIds
    .map((id): ProviderWorkspaceCard | null => {
      if (filters.provider !== 'all' && filters.provider !== id) return null;
      const integration = PROVIDER_INTEGRATIONS.find(
        (entry) => entry.id === id || (id === 'google' && entry.id === 'gemini-cli'),
      );
      const card = cardById.get(id);
      const syncHealth = syncById.get(id);
      const observedSummary = providers.find((p) => p.key === id);
      const apiAccounts = input.apiAccounts.filter((acc) => {
        if (acc.profile.provider !== id) return false;
        if (filters.account.startsWith('api:')) return filters.account === `api:${acc.profile.id}`;
        return true;
      });
      const balances = (snapshot?.providerState.balances ?? []).filter((b) => {
        if (normalizeProviderKey(b.provider.state === 'known' ? b.provider.value : b.sourceId) !== id) return false;
        if (filters.account !== 'all' && !matchesAccountMetric(b.account, filters.account, input.apiAccounts)) return false;
        return true;
      });
      const quotas = (snapshot?.providerState.quotas ?? []).filter((q) => {
        if (normalizeProviderKey(q.provider.state === 'known' ? q.provider.value : q.sourceId) !== id) return false;
        if (filters.account !== 'all' && !matchesAccountMetric(q.account, filters.account, input.apiAccounts)) return false;
        return true;
      });
      const orgUsageRows = filteredProviderUsage.filter((u) => normalizeProviderKey(u.provider) === id);
      const billingRows = [...costReportLane.rows, ...invoiceLane.rows].filter(
        (b) => normalizeProviderKey(b.provider) === id,
      );

      if (
        !integration &&
        !card &&
        !observedSummary &&
        apiAccounts.length === 0 &&
        balances.length === 0 &&
        orgUsageRows.length === 0 &&
        billingRows.length === 0
      ) {
        return null;
      }

      return {
        id,
        name: integration?.name ?? card?.name ?? providerDisplayName(id),
        brandId: brandForProviderKey(id),
        ...(integration ? { integration } : {}),
        ...(card ? { providerCard: card } : {}),
        ...(syncHealth ? { syncHealth } : {}),
        apiAccounts,
        ...(observedSummary ? { observedSummary } : {}),
        balances,
        quotas,
        orgUsageRows,
        billingRows,
      };
    })
    .filter((card): card is ProviderWorkspaceCard => card !== null);

  // Cost & Billing (Workspace 7)
  const ledgerReadings = input.subscriptionLedger?.readings ?? [];
  const periodFees = periodFeeAllocations(input.subscriptionLedger?.subscriptions ?? [],ledgerReadings,range,activeFilterCount>0);

  const coverageKnown=filteredSlices.every(s=>s.tokens.total.state==='known'&&Number.isSafeInteger(s.tokens.total.value)&&s.tokens.total.value>=0);
  const allUsageTokens=filteredSlices.reduce((sum,s)=>sum+(s.tokens.total.state==='known'?s.tokens.total.value:0),0);
  const pricedUsageTokens=models.filter(m=>!m.isAggregateRemainder&&m.pricingKnown).reduce((sum,m)=>sum+(m.tokens.total.state==='known'?m.tokens.total.value:0),0);
  const coverageShare=coverageKnown&&allUsageTokens>0&&pricedUsageTokens<=allUsageTokens?pricedUsageTokens/allUsageTokens:null;
  const unpricedUsage=[...apiEquivReport.unpricedModels,...(remainderSlices.length?['Unattributed model usage']:[])];
  const pricingComplete=apiEquivReport.complete&&coverageShare===1&&unpricedUsage.length===0;
  const cacheSavingsModels = models.filter((m) => !m.isAggregateRemainder && m.estimatedCacheSavingsUsd !== null);
  const estimatedCacheSavingsUsd =
    cacheSavingsModels.length > 0
      ? cacheSavingsModels.reduce((sum, m) => sum + (m.estimatedCacheSavingsUsd ?? 0), 0)
      : null;
  const pricedCacheReads = cacheSavingsModels.reduce((sum, model) => sum +
    (model.tokens.cacheRead.state === 'known' ? model.tokens.cacheRead.value : 0), 0);

  const creditEstimated = models.flatMap((m) =>
    m.kiroCreditEstimate && m.tokens.credits.state === 'known' ? [{ estimate: m.kiroCreditEstimate, credits: m.tokens.credits.value }] : [],
  );
  const creditEstimatedUsd = creditEstimated.reduce((sum, row) => sum + row.estimate.usd, 0);
  const calibratedCredits = creditEstimated.some((row) => row.estimate.basis === 'cache_calibrated');
  const flatRateText = `$${Number(kiroEstimation.usdPerCredit.toFixed(4))}/credit`;
  const kiroCreditEstimate: CostBillingViewModel['kiroCreditEstimate'] = creditEstimated.length === 0 ? null : {
    usd: creditEstimatedUsd,
    credits: creditEstimated.reduce((sum, row) => sum + row.credits, 0),
    label: kiroCreditEstimateLabel(calibratedCredits ? 'cache_calibrated' : 'usd_per_credit', kiroEstimation),
    note: calibratedCredits
      ? `Kiro records credits, not tokens. Claude Opus/Sonnet credits are scaled from ${flatRateText} by pinned API rates at ${Math.round(kiroEstimation.cacheHitRate * 100)}% cache hits and ${KIRO_CODING_INPUT_PER_OUTPUT}:1 input:output; other models use ${flatRateText}. Scenario estimate, not billing; token-measured totals are unchanged.`
      : `Kiro records credits, not tokens. Credits are valued at ${flatRateText}. Scenario estimate, not billing; token-measured totals are unchanged.`,
    combinedApiEquivalentUsd: (apiEquivReport.estimatedUsd.state === 'known' ? apiEquivReport.estimatedUsd.value : 0) + creditEstimatedUsd,
  };

  const costBilling: CostBillingViewModel = {
    costReports: {
      rows: costReportLane.rows,
      knownUsdTotal: costReportTotals.knownUsdTotal,
      currencyTotals: costReportTotals.currencyTotals,
      count: costReportLane.rows.length,
      outsideRangeCount: costReportLane.outsideRangeCount,
      unknownPeriodCount: costReportLane.unknownPeriodCount,
      partialPeriodCount: costReportLane.partialPeriodCount,
      containedCount: costReportLane.contained.length,
      scopeRestricted: costReportLane.scopeRestricted,
    },
    invoices: {
      rows: invoiceLane.rows,
      knownUsdTotal: invoiceTotals.knownUsdTotal,
      currencyTotals: invoiceTotals.currencyTotals,
      count: invoiceLane.rows.length,
      outsideRangeCount: invoiceLane.outsideRangeCount,
      unknownPeriodCount: invoiceLane.unknownPeriodCount,
      partialPeriodCount: invoiceLane.partialPeriodCount,
      containedCount: invoiceLane.contained.length,
      scopeRestricted: invoiceLane.scopeRestricted,
    },
    subscriptionSpend: periodFees,
    apiEquivalent: {
      estimateUsd: apiEquivReport.estimatedUsd.state === 'known' ? apiEquivReport.estimatedUsd.value : null,
      minimumUsd: apiEquivReport.minimumUsd.state === 'known' ? apiEquivReport.minimumUsd.value : null,
      maximumUsd: apiEquivReport.maximumUsd.state === 'known' ? apiEquivReport.maximumUsd.value : null,
      basis: apiEquivReport.estimateBasis,
      coverageShare, complete: pricingComplete,
      coverageText: models.length===0 ? 'No priced model usage in range' :
        apiEquivReport.pricedModels+' / '+models.filter(m=>!m.isAggregateRemainder).length+' models priced; '+
        (coverageShare===null?'token coverage unknown':Math.round(coverageShare*100)+'% of observed tokens priced')+'; current-reference estimate',
      pricedModelCount: apiEquivReport.pricedModels,
      unpricedModels: unpricedUsage,
      byModel: models,
    },
    kiroCreditEstimate,
    historicalValuation: displayedHistoricalValuation(snapshot, filteredSlices),
    estimatedCacheSavings: {
      usd: estimatedCacheSavingsUsd,
      cacheReadTokens: totals.cacheRead,
      note:
        estimatedCacheSavingsUsd !== null
          ? `Counterfactual vs uncached input rate · ${formatTokenNumber(pricedCacheReads)} priced cache-read tokens only`
          : totals.cacheRead.state === 'known' && totals.cacheRead.value > 0
            ? `${formatTokenNumber(totals.cacheRead.value)} cache-read tokens reported · No matching input/cache rates for attributed usage`
            : totals.cacheRead.state === 'known' ? 'No cache-read tokens reported in scope' : 'Cache-read token count unavailable',
    },
    localElectricity: {
      enabled: settings.includeLocalElectricity,
      available: false,
      note: settings.includeLocalElectricity
        ? 'Local hardware power-draw (watt/kWh) telemetry is not emitted by current collectors; kept explicitly unavailable rather than fabricated.'
        : 'Local inference electricity estimation is disabled in Settings.',
    },
  };

  // Performance (Workspace 3) — Normalized M3.2 Performance Telemetry
  const durations = sessions.map((s) => s.durationMs).filter((d): d is number => d !== null).sort((a, b) => a - b);
  const orgModelRequestsKnown = filteredProviderUsage
    .filter((r) => r.modelRequests.state === 'known')
    .map((r) => (r.modelRequests.state === 'known' ? r.modelRequests.value : 0));
  const orgModelRequests =
    orgModelRequestsKnown.length > 0 ? orgModelRequestsKnown.reduce((sum, v) => sum + v, 0) : null;

  const performance: PerformanceWorkspaceViewModel = buildPerformanceViewModel({
    events: filteredPerfEvents,
    range,
    timeZone: input.appInfo?.timeZone,
    privacyRedaction,
    observedSessionsCount: sessions.length,
    sessionDurationsSorted: durations,
    orgModelRequests,
    knownGrandTotal,
    normalizeProviderKey,
    providerDisplayName,
    accountFilterKeyForMetric,
    redactIdentifier,
  });

  // Subscriptions & Quotas (Workspace 8)
  const ledgerProfiles = input.subscriptionLedger?.subscriptions ?? [];
  const profiles: SubscriptionProfileItem[] = ledgerProfiles.map((profile): SubscriptionProfileItem => {
    const allReadings = ledgerReadings
      .filter((r) => r.subscriptionId === profile.id)
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
    const latestReading = allReadings[0];
    let utilizationPercent: number | null = null;
    if (latestReading) {
      if (latestReading.unit === 'percent') {
        utilizationPercent =
          latestReading.measure === 'used'
            ? Math.min(100, Math.max(0, latestReading.value))
            : Math.min(100, Math.max(0, 100 - latestReading.value));
      } else if (latestReading.limit !== undefined && latestReading.limit > 0) {
        const usedVal =
          latestReading.measure === 'used'
            ? latestReading.value
            : Math.max(0, latestReading.limit - latestReading.value);
        utilizationPercent = Math.min(100, Math.round((usedVal / latestReading.limit) * 1000) / 10);
      }
    }
    return {
      profile,
      displayAccount: redactIdentifier(profile.accountLabel, 'account', privacyRedaction),
      brandId: resolveProviderBrand({ providerName: profile.provider }),
      ...(latestReading ? { latestReading } : {}),
      allReadings,
      utilizationPercent,
      alertTriggered: utilizationPercent !== null && utilizationPercent >= settings.quotaAlertThreshold,
    };
  });

  // Accounts (Workspace 9): detected local CLI accounts + unattributed bucket when present
  const localAcctMap = new Map<string, { filterKey: string; rawAccount: string; kind: DetectedAccountItem['kind']; agents: Set<string>; tokens: number; observations: number }>();
  for (const slice of filteredSlices) {
    const filterKey = accountFilterKeyForMetric(slice.account, 'local');
    const rawAcc = slice.account.state === 'known' ? slice.account.value.trim() : '__unattributed__';
    const kind: DetectedAccountItem['kind'] =
      slice.account.state !== 'known' ? 'unattributed' : inferAccountKind(rawAcc);
    const entry = localAcctMap.get(filterKey) ?? {
      filterKey,
      rawAccount: rawAcc,
      kind,
      agents: new Set<string>(),
      tokens: 0,
      observations: 0,
    };
    entry.agents.add(slice.agent);
    entry.observations += 1;
    if (slice.tokens.total.state === 'known') entry.tokens += slice.tokens.total.value;
    localAcctMap.set(filterKey, entry);
  }
  const detectedCliAccounts: DetectedAccountItem[] = [...localAcctMap.entries()]
    .map(([filterKey, data]) => ({
      filterKey,
      account:
        filterKey === '__unattributed__'
          ? 'Unattributed Account'
          : redactIdentifier(data.rawAccount, 'account', privacyRedaction),
      kind: data.kind,
      agents: [...data.agents].sort(),
      tokens: data.tokens > 0 ? data.tokens : null,
      observations: data.observations,
    }))
    .sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1));

  const storedProvenance = filteredPerfEvents.flatMap(observationsFromStoredEvent);
  // A cohort carries only Hermes/model identity. Never distribute it over
  // provider, account, project or search dimensions it does not report.
  const cohort = snapshot && snapshot.metadata.range.from === range.from && snapshot.metadata.range.to === range.to &&
    (filters.agent === 'all' || filters.agent === 'hermes') && filters.provider === 'all' &&
    filters.account === 'all' && filters.project === 'all' && filters.search.trim() === ''
      ? snapshot.reasoningConfig : undefined;
  const fullEffort = hermesSessionEffort(cohort);
  const scopedCohort = fullEffort && filters.model !== 'all' ? cohort?.filter(row => row.model === filters.model) : cohort;
  const sessionEffort = filters.model === 'all' ? fullEffort : fullEffort && hermesSessionEffort(scopedCohort);
  const cohortProvenance = sessionEffort && snapshot ? projectSessionCohort(scopedCohort, snapshot.metadata.generatedAt) : [];
  const grokProvenance = filteredSlices.flatMap((slice) => {
    if (slice.sourceId !== 't3code-grok-usage' || slice.model.state !== 'known') return [];
    const observedAt = snapshot?.metadata.generatedAt;
    if (!observedAt) return [];
    return [{
      id: `grok:${slice.date}:${slice.model.value}`,
      provider: slice.provider.state === 'known' ? slice.provider.value : null,
      model: slice.model.value,
      recordedEffort: null,
      reasoningTokens: slice.tokens.reasoning.state === 'known' ? slice.tokens.reasoning.value : null,
      tokens: slice.tokens.total.state === 'known' ? slice.tokens.total.value : null,
      evidenceClass: 'model_usage',
      role: null,
      parserId: 't3code-grok-usage',
      parserVersion: '1.2.0',
      observedAt,
    }];
  });

  return {
    currency,
    currencyProvenance,
    privacyRedaction,
    hasSnapshot: snapshot !== null,
    isEmpty: rawSlices.length === 0 && (snapshot?.billing.length ?? 0) === 0 && (snapshot?.providerUsage.length ?? 0) === 0,
    range,
    filterOptions,
    activeFilterCount,
    filterImpactNotice,
    totals,
    composition,
    dailySeries,
    ...(activeFilterCount === 0 && snapshot?.localUsage.hermesCalendar ? { hermesCalendar: snapshot.localUsage.hermesCalendar } : {}),
    ...(snapshot?.localUsage.coverageIssues?.length ? { sourceCoverageIssues: snapshot.localUsage.coverageIssues } : {}),
    providers,
    models,
    projects,
    agents,
    sessions,
    collectors,
    providerCards,
    consumerFamilies: CONSUMER_SUBSCRIPTION_FAMILIES,
    costBilling,
    performance,
    modelIntelligence: rankModels(filteredSlices,Array.isArray(snapshot?.localUsage.observations),snapshot?.localUsage.coverageIssues?.length??0),
    hermesSessionEffort: sessionEffort,
    provenance: attributeProvenance([...(input.provenanceObservations ?? []), ...storedProvenance, ...cohortProvenance, ...grokProvenance], [...COLLECTOR_PARSER_PINS, ...(input.provenanceParsers ?? [])], input.provenancePriceCards ?? [], [], []),
    subscriptions: {
      profiles,
      providerQuotas: snapshot?.providerState.quotas ?? [],
      legacySnapshots: input.legacySubscriptions,
      alertThresholdPct: settings.quotaAlertThreshold,
    },
    accounts: {
      apiAccounts: input.apiAccounts,
      legacyCredentials: input.credentials,
      detectedCliAccounts,
      subscriptionAccountsCount: profiles.length + input.legacySubscriptions.length,
    },
    pricingCatalog,
    pricingStaleCount,
    syncOverview,
  };
};

export {
  exactAmountText,
  formatIsoDay,
  formatMoney,
  formatSystemStamp,
  fieldText,
  percentField,
  SUBSCRIPTION_WINDOW_LABELS,
  API_PROVIDER_FAMILIES,
};
