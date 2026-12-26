/**
 * Synthetic D2 dashboard fixtures. Hand-written rows, no captured provider data.
 *
 * The builders exist so read-model tests can vary exactly one lane at a time and
 * prove that the other lanes do not leak into it.
 */

import { known, notProvided } from '../../src/domain/availability.ts';
import type { Metric } from '../../src/domain/availability.ts';
import type { BalanceSnapshot, QuotaSnapshot } from '../../src/domain/records.ts';
import type { TokenCounts } from '../../src/domain/tokens.ts';
import type { CacheMetrics } from '../../src/metrics/cache.ts';
import type { SummaryRow, UsageSummary } from '../../src/storage/query.ts';
import type { StoredProviderUsageRecord } from '../../src/storage/provider-usage-rows.ts';
import type { StoredBillingRecord } from '../../src/storage/billing-rows.ts';
import type { StoredBalanceSnapshot, StoredQuotaSnapshot } from '../../src/storage/provider-rows.ts';
import type { CollectRunView, DashboardSnapshot } from '../../src/application/snapshot.ts';

export const tokens = (over: Partial<TokenCounts> = {}): TokenCounts => ({
  input: notProvided<number>(),
  output: notProvided<number>(),
  reasoning: notProvided<number>(),
  cacheRead: notProvided<number>(),
  cacheWrite: notProvided<number>(),
  total: notProvided<number>(),
  ...over,
});

export const cacheMetrics = (over: Partial<CacheMetrics> = {}): CacheMetrics => ({
  freshInput: notProvided<number>(),
  cacheReadShare: notProvided<number>(),
  effectiveUncachedInput: notProvided<number>(),
  cacheWriteToReadRatio: notProvided<number>(),
  ...over,
});

export const summaryRow = (over: Partial<SummaryRow> & { readonly key: string }): SummaryRow => ({
  label: over.key,
  agents: [over.key],
  tokens: tokens(),
  estimatedCostUsd: notProvided<number>(),
  actualCostUsd: notProvided<number>(),
  credits: notProvided<number>(),
  observations: 1,
  ...over,
});

export const usageSummary = (over: Partial<UsageSummary> = {}): UsageSummary => ({
  generatedAt: '2026-09-28T09:00:00.000Z',
  filter: {},
  byAgent: [],
  byModel: [],
  byDay: [],
  byProject: [],
  bySession: [],
  cache: cacheMetrics(),
  selections: [],
  skippedObservations: 0,
  ...over,
});

const storedDefaults = (sourceId: string, collectorId: string) => ({
  sourceId,
  collectorId,
  ingestedAt: '2026-09-28T09:00:00.000Z',
  updatedAt: '2026-09-28T09:00:00.000Z',
  id: 1,
});

export const providerUsageRecord = (over: Partial<StoredProviderUsageRecord> & { readonly naturalKey: string }): StoredProviderUsageRecord => ({
  ...{
    ...storedDefaults('openai-org-usage', 'openai-org-usage'),
    provider: 'OpenAI',
    account: notProvided<string>(),
    usageKind: 'model_tokens' as const,
    periodStart: '2026-09-20T00:00:00.000Z',
    periodEnd: '2026-09-21T00:00:00.000Z',
    model: known('gpt-5-codex'),
    serviceTier: known('standard'),
    tokens: tokens({ input: known(100), output: known(20), total: known(120) }),
    providerInputTotal: known(150),
    modelRequests: known(3),
    webSearchRequests: notProvided<number>(),
    provenance: 'provider_reported' as const,
    confidence: 'high' as const,
    observedAt: '2026-09-28T09:00:00.000Z',
    rawHash: 'hash-provider-usage',
  },
  ...over,
  id: over.id ?? 1,
  naturalKey: over.naturalKey,
});

export const billingRecord = (over: Partial<StoredBillingRecord> & { readonly naturalKey: string }): StoredBillingRecord => ({
  ...{
    ...storedDefaults('openai-org-costs', 'openai-org-costs'),
    provider: 'OpenAI',
    account: notProvided<string>(),
    periodStart: known('2026-09-25'),
    periodEnd: known('2026-09-25'),
    amount: known('12.34'),
    currency: known('USD'),
    billingKind: 'cost_report' as const,
    recordKey: `cost:${over.naturalKey}`,
    invoiceId: notProvided<string>(),
    invoiceStatus: notProvided<string>(),
    provenance: 'provider_reported' as const,
    confidence: 'high' as const,
    observedAt: '2026-09-28T09:00:00.000Z',
    rawHash: 'hash-billing',
  },
  ...over,
  id: over.id ?? 1,
  naturalKey: over.naturalKey,
});

export const quotaSnapshot = (over: Partial<StoredQuotaSnapshot> = {}): StoredQuotaSnapshot => ({
  sourceId: 'bai-quota',
  collectorId: 'bai-quota',
  provider: known('B.AI'),
  account: known('user_123'),
  windowKind: 'member-quota',
  unit: 'credits',
  limitMode: known('limited'),
  role: notProvided<string>(),
  allowance: known(1000),
  consumed: known(250),
  remaining: known(750),
  windowStart: known('2026-09-01'),
  windowEnd: known('2026-09-30'),
  resetAt: known('2026-10-01T00:00:00.000Z'),
  resetIntervalSeconds: notProvided<number>(),
  provenance: 'provider_reported',
  confidence: 'high',
  observedAt: '2026-09-28T09:00:00.000Z',
  rawHash: 'hash-quota',
  id: 1,
  naturalKey: 'quota-1',
  ingestedAt: '2026-09-28T09:00:00.000Z',
  updatedAt: '2026-09-28T09:00:00.000Z',
  ...over,
});

export const balanceSnapshot = (over: Partial<StoredBalanceSnapshot> = {}): StoredBalanceSnapshot => ({
  sourceId: 'bai-balance',
  collectorId: 'bai-balance',
  provider: known('B.AI'),
  account: known('user_123'),
  balanceKind: 'personal-credit',
  balance: known(1_250_000),
  currency: known('BAI_CREDIT'),
  provenance: 'provider_reported',
  confidence: 'high',
  observedAt: '2026-09-28T09:00:00.000Z',
  rawHash: 'hash-balance',
  id: 1,
  naturalKey: 'balance-1',
  ingestedAt: '2026-09-28T09:00:00.000Z',
  updatedAt: '2026-09-28T09:00:00.000Z',
  ...over,
});

export const collectRun = (over: Partial<CollectRunView> & { readonly sourceId: string }): CollectRunView => ({
  startedAt: '2026-09-28T08:59:00.000Z',
  finishedAt: '2026-09-28T09:00:00.000Z',
  status: 'ok',
  records: 1,
  ...over,
});

export const dashboardSnapshot = (over: Partial<DashboardSnapshot> = {}): DashboardSnapshot => ({
  localUsage: usageSummary(),
  providerUsage: [],
  providerState: { quotas: [], balances: [] },
  billing: [],
  collection: { runs: [] },
  metadata: {
    generatedAt: '2026-09-28T09:00:00.000Z',
    range: { from: '2026-09-22', to: '2026-09-28' },
    defaultRangeApplied: false,
  },
  ...over,
});

export const knownNumber = (value: number): Metric<number> => known(value);
export const unavailableNumber = (): Metric<number> => notProvided<number>();
export type { Metric };
