/**
 * The normalized telemetry domain model.
 *
 * `UsageRecord` is the single shape every history collector must produce. It is
 * deliberately not a "generic number": it carries tokens, costs, attribution,
 * provenance and availability, and it can never carry prompt text, source code,
 * tool output or credentials.
 *
 * The other collector classes produce structurally different records
 * (`QuotaSnapshot`, `BalanceSnapshot`, `BillingRecord`, `ProviderUsageRecord`)
 * that share nothing but the provenance vocabulary. There is intentionally no
 * common "usage" supertype that could let a subscription allowance, an account
 * balance, a bill, or provider organization usage be summed together with local
 * agent history.
 */

import type { Metric } from './availability.ts';
import { known } from './availability.ts';
import type { Confidence, Provenance } from './provenance.ts';
import type { CostValue } from './cost.ts';
import type { TokenCounts } from './tokens.ts';
import type { Grain } from './grain.ts';
import { hashTelemetryFields } from './ids.ts';

export interface ProjectIdentity {
  /**
   * Stable, non-reversible project identifier (hash of the canonicalized path).
   * Raw paths are never persisted; the label is what humans see.
   */
  readonly projectId: string;
  /** Friendly label (path basename or user alias). Safe to persist and display. */
  readonly label: string;
  /** How the identity was derived, so the UI can explain itself. */
  readonly basis: 'git_repo_root' | 'working_directory' | 'project_label' | 'user_alias';
}

export interface RecordTimestamps {
  /** RFC 3339, when the source provides it. */
  readonly startedAt?: string;
  readonly endedAt?: string;
  /** RFC 3339, when this observation was produced/collected. */
  readonly recordedAt: string;
}

export interface UsageRecord {
  /** Collector source identity, e.g. `ccusage@20.0.24` or `hermes-statedb`. */
  readonly sourceId: string;
  /** Stable collector id, e.g. `ccusage` / `hermes-statedb`. */
  readonly collectorId: string;
  /** Dedup precedence: lower wins when two sources cover the same agent+grain. */
  readonly collectorPriority: number;

  /** CLI/agent that produced the usage, e.g. `claude`, `codex`, `opencode`, `hermes`. */
  readonly agent: string;
  /** Model provider as explicitly reported by the source; `unknown` when not stated. */
  readonly provider: Metric<string>;
  /** Billing channel / proxy reported by the source (e.g. `b-ai`); `not_provided` when absent. */
  readonly channel: Metric<string>;
  /** Model name; `not_applicable` on rows aggregated across models. */
  readonly model: Metric<string>;
  /** Account alias; `not_provided` when the source exposes no account identity. */
  readonly account: Metric<string>;

  readonly grain: Grain;
  /** Date key / month key / week key / session id depending on `grain`. */
  readonly periodKey: string;
  readonly sessionId: Metric<string>;
  readonly project: ProjectIdentity | null;

  readonly tokens: TokenCounts;
  /** Money actually charged, when the source records it. */
  readonly actualCost: CostValue | null;
  /** API-equivalent price or locally recorded estimate. */
  readonly estimatedCost: CostValue | null;

  /** Provenance and confidence of the token counters. */
  readonly provenance: Provenance;
  readonly confidence: Confidence;

  readonly timestamps: RecordTimestamps;
  /** SHA-256 over the normalized telemetry fields - change detection without raw payloads. */
  readonly rawHash: string;
}

/**
 * Natural key for idempotent ingestion. Two runs that observe the same thing
 * produce the same key; a source can never duplicate its own rows.
 *
 * The key is intentionally NOT a hash of the whole record: cost/token values may
 * legitimately change between runs (log files append, pricing metadata changes),
 * and those updates must land on the same row.
 */
export const naturalKey = (
  record: Pick<UsageRecord, 'sourceId' | 'agent' | 'grain' | 'periodKey' | 'model'> &
    {
      readonly project?: UsageRecord['project'];
      readonly account?: UsageRecord['account'];
      readonly provider?: UsageRecord['provider'];
      readonly channel?: UsageRecord['channel'];
    },
): string => {
  const modelKey = record.model.state === 'known' ? record.model.value : '*';
  // This collector's session period already identifies the conversation, day and model.
  // Enriching its recorded workspace must update, not duplicate, a legacy session row.
  const projectKey = record.sourceId === 'antigravity-native' && record.grain === 'session'
    ? '*' : record.project?.projectId ?? '*';
  const accountKey = record.account?.state === 'known' ? record.account.value : '*';
  const providerKey = record.provider?.state === 'known' ? record.provider.value : '*';
  const channelKey = record.channel?.state === 'known' ? record.channel.value : '*';
  return [record.sourceId, record.agent, record.grain, record.periodKey, modelKey, projectKey, accountKey, providerKey, channelKey].join('|');
};

/** Collectors that can produce history rows. Lower `priority` wins dedup. */
export const COLLECTOR_PRIORITY = {
  'hermes-statedb': 10,
  ccusage: 20,
  // Native local readers. Claude Code logs are also parsed by ccusage, which keeps precedence;
  // the native reader is the fallback when ccusage is absent. The others have no ccusage overlap
  // (or, for OpenCode, read the tool's own records rather than a re-parse).
  'claude-code-local': 25,
  'cursor-local': 15,
  'kiro-local': 15,
  'opencode-local': 15,
  'cline-local': 15,
} as const;

// ---------------------------------------------------------------------------
// Distinct non-history collector classes. Kept structurally separate on
// purpose: quota/allowance, credits/balance and provider billing reconciliation
// are different concepts from measured usage and must never be summed with it.
// ---------------------------------------------------------------------------

/** Settlement / allowance unit. Provider Credits are first-class and never mapped to USD at ingestion. */
export type QuotaUnit = 'tokens' | 'requests' | 'usd' | 'percent' | 'credits' | 'unknown';

/** Provider-reported limit mode. Unlimited must not be inferred from a numeric zero. */
export type QuotaLimitMode = 'limited' | 'unlimited';

/** Subscription / plan allowance window (class 2). Never inferred from token volume. */
export interface QuotaSnapshot {
  readonly sourceId: string;
  readonly collectorId: string;
  readonly provider: Metric<string>;
  readonly account: Metric<string>;
  /** Window kind as named by the provider, e.g. `member-quota`, `5h-session`, `weekly`. */
  readonly windowKind: string;
  readonly unit: QuotaUnit;
  /**
   * Provider-reported limit mode. `unlimited` makes allowance/remaining
   * `not_applicable`; a known-zero allowance stays `limited`.
   */
  readonly limitMode: Metric<string>;
  /** Team/member role when the provider reports one; otherwise not_provided. */
  readonly role: Metric<string>;
  readonly allowance: Metric<number>;
  readonly consumed: Metric<number>;
  readonly remaining: Metric<number>;
  readonly windowStart: Metric<string>;
  readonly windowEnd: Metric<string>;
  readonly resetAt: Metric<string>;
  readonly resetIntervalSeconds: Metric<number>;
  readonly provenance: Provenance;
  readonly confidence: Confidence;
  readonly observedAt: string;
  /** SHA-256 over normalized quota fields — never the raw provider payload. */
  readonly rawHash: string;
}

/** Provider credit / balance observation (class 3). */
export interface BalanceSnapshot {
  readonly sourceId: string;
  readonly collectorId: string;
  readonly provider: Metric<string>;
  readonly account: Metric<string>;
  /** e.g. `personal-credit`, `team-credit`, `prepaid`. */
  readonly balanceKind: string;
  readonly balance: Metric<number>;
  /** Provider-native settlement unit, e.g. `BAI_CREDIT`. Never converted at storage. */
  readonly currency: Metric<string>;
  readonly provenance: Provenance;
  readonly confidence: Confidence;
  readonly observedAt: string;
  /** SHA-256 over normalized balance fields — never the raw provider payload. */
  readonly rawHash: string;
}

const metricKey = (metric: Metric<string>): string => (metric.state === 'known' ? metric.value : '*');

/**
 * Natural key for quota snapshots. Identity is source/provider/account/window,
 * not observation time and not token-history identity.
 */
export const quotaNaturalKey = (
  snapshot: Pick<QuotaSnapshot, 'sourceId' | 'provider' | 'account' | 'windowKind'>,
): string => [snapshot.sourceId, metricKey(snapshot.provider), metricKey(snapshot.account), snapshot.windowKind].join('|');

/**
 * Natural key for balance snapshots. Identity is source/provider/account/kind.
 */
export const balanceNaturalKey = (
  snapshot: Pick<BalanceSnapshot, 'sourceId' | 'provider' | 'account' | 'balanceKind'>,
): string => [snapshot.sourceId, metricKey(snapshot.provider), metricKey(snapshot.account), snapshot.balanceKind].join('|');

export const hashQuotaSnapshot = (snapshot: Omit<QuotaSnapshot, 'rawHash'>): string =>
  hashTelemetryFields({
    sourceId: snapshot.sourceId,
    collectorId: snapshot.collectorId,
    provider: snapshot.provider,
    account: snapshot.account,
    windowKind: snapshot.windowKind,
    unit: snapshot.unit,
    limitMode: snapshot.limitMode,
    role: snapshot.role,
    allowance: snapshot.allowance,
    consumed: snapshot.consumed,
    remaining: snapshot.remaining,
    windowStart: snapshot.windowStart,
    windowEnd: snapshot.windowEnd,
    resetAt: snapshot.resetAt,
    resetIntervalSeconds: snapshot.resetIntervalSeconds,
    provenance: snapshot.provenance,
    confidence: snapshot.confidence,
    observedAt: snapshot.observedAt,
  });

export const hashBalanceSnapshot = (snapshot: Omit<BalanceSnapshot, 'rawHash'>): string =>
  hashTelemetryFields({
    sourceId: snapshot.sourceId,
    collectorId: snapshot.collectorId,
    provider: snapshot.provider,
    account: snapshot.account,
    balanceKind: snapshot.balanceKind,
    balance: snapshot.balance,
    currency: snapshot.currency,
    provenance: snapshot.provenance,
    confidence: snapshot.confidence,
    observedAt: snapshot.observedAt,
  });

export const withQuotaHash = (snapshot: Omit<QuotaSnapshot, 'rawHash'>): QuotaSnapshot => ({
  ...snapshot,
  rawHash: hashQuotaSnapshot(snapshot),
});

export const withBalanceHash = (snapshot: Omit<BalanceSnapshot, 'rawHash'>): BalanceSnapshot => ({
  ...snapshot,
  rawHash: hashBalanceSnapshot(snapshot),
});

export const knownLimitMode = (mode: QuotaLimitMode): Metric<string> => known(mode);

/** Provider billing / invoice reconciliation row (class 4). */
export type BillingKind = 'invoice' | 'cost_report';

export interface BillingRecord {
  readonly sourceId: string;
  readonly collectorId: string;
  readonly provider: string;
  readonly account: Metric<string>;
  readonly periodStart: Metric<string>;
  readonly periodEnd: Metric<string>;
  /**
   * Exact canonical decimal text (see domain/decimal.ts), never a float.
   * Non-`known` states carry no value.
   */
  readonly amount: Metric<string>;
  readonly currency: Metric<string>;
  /**
   * Billing identity kind. `invoice` rows are provider invoices;
   * `cost_report` rows are period aggregates from cost-report endpoints.
   */
  readonly billingKind: BillingKind;
  /**
   * Stable provider-derived identity within the billing kind, e.g.
   * `invoice:<invoiceId>` for invoices and
   * `cost:<periodStart>:<periodEnd>` for cost-report buckets.
   */
  readonly recordKey: string;
  readonly invoiceId: Metric<string>;
  readonly invoiceStatus: Metric<string>;
  readonly provenance: Provenance;
  readonly confidence: Confidence;
  readonly observedAt: string;
  /** SHA-256 over normalized billing fields — never the raw provider payload. */
  readonly rawHash: string;
}

/**
 * Natural key for billing records:
 * source/provider/account/billingKind/recordKey so recollection is idempotent.
 * `billingKind` keeps invoices and cost reports from ever colliding, and the
 * provider/source keeps OpenAI and Anthropic daily buckets apart.
 */
export const billingNaturalKey = (
  record: Pick<BillingRecord, 'sourceId' | 'provider' | 'account' | 'billingKind' | 'recordKey'>,
): string =>
  [
    record.sourceId,
    record.provider,
    metricKey(record.account),
    record.billingKind,
    record.recordKey,
  ].join('|');

export const invoiceRecordKey = (invoiceId: string): string => `invoice:${invoiceId}`;

export const costReportRecordKey = (periodStart: string, periodEnd: string): string => `cost:${periodStart}:${periodEnd}`;

export const hashBillingRecord = (record: Omit<BillingRecord, 'rawHash'>): string =>
  hashTelemetryFields({
    sourceId: record.sourceId,
    collectorId: record.collectorId,
    provider: record.provider,
    account: record.account,
    periodStart: record.periodStart,
    periodEnd: record.periodEnd,
    amount: record.amount,
    currency: record.currency,
    billingKind: record.billingKind,
    recordKey: record.recordKey,
    invoiceId: record.invoiceId,
    invoiceStatus: record.invoiceStatus,
    provenance: record.provenance,
    confidence: record.confidence,
  });

export const withBillingHash = (record: Omit<BillingRecord, 'rawHash'>): BillingRecord => ({
  ...record,
  rawHash: hashBillingRecord(record),
});

// ---------------------------------------------------------------------------
// Provider organization usage (class 5). Independent of local history, quota,
// balance and billing. Never additive to Hermes/ccusage totals and never given
// an invented agent identity.
// ---------------------------------------------------------------------------

export type ProviderUsageKind = 'model_tokens';

export interface ProviderUsageRecord {
  readonly sourceId: string;
  readonly collectorId: string;
  readonly provider: string;
  readonly account: Metric<string>;
  readonly usageKind: ProviderUsageKind;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly model: Metric<string>;
  readonly serviceTier: Metric<string>;
  readonly tokens: TokenCounts;
  readonly providerInputTotal: Metric<number>;
  readonly modelRequests: Metric<number>;
  readonly webSearchRequests: Metric<number>;
  readonly provenance: 'provider_reported';
  readonly confidence: 'high';
  readonly observedAt: string;
  /** SHA-256 over normalized usage fields — never observedAt or raw payloads. */
  readonly rawHash: string;
}

/**
 * Natural identity: source|provider|account|usageKind|periodStart|periodEnd|model|serviceTier.
 * Observation time is not identity.
 */
export const providerUsageNaturalKey = (
  record: Pick<
    ProviderUsageRecord,
    'sourceId' | 'provider' | 'account' | 'usageKind' | 'periodStart' | 'periodEnd' | 'model' | 'serviceTier'
  >,
): string =>
  [
    record.sourceId,
    record.provider,
    metricKey(record.account),
    record.usageKind,
    record.periodStart,
    record.periodEnd,
    metricKey(record.model),
    metricKey(record.serviceTier),
  ].join('|');

export const hashProviderUsageRecord = (record: Omit<ProviderUsageRecord, 'rawHash'>): string =>
  hashTelemetryFields({
    sourceId: record.sourceId,
    collectorId: record.collectorId,
    provider: record.provider,
    account: record.account,
    usageKind: record.usageKind,
    periodStart: record.periodStart,
    periodEnd: record.periodEnd,
    model: record.model,
    serviceTier: record.serviceTier,
    tokens: record.tokens,
    providerInputTotal: record.providerInputTotal,
    modelRequests: record.modelRequests,
    webSearchRequests: record.webSearchRequests,
    provenance: record.provenance,
    confidence: record.confidence,
  });

export const withProviderUsageHash = (record: Omit<ProviderUsageRecord, 'rawHash'>): ProviderUsageRecord => ({
  ...record,
  rawHash: hashProviderUsageRecord(record),
});
