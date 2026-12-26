/**
 * Shared normalization for native local history collectors.
 *
 * Each collector parses its tool's own log format into `LocalUsageEvent`s (one
 * per recorded model request) and this module turns them into `UsageRecord`s
 * at two grains, mirroring the Hermes collector:
 *  - `daily`: events grouped by local calendar day, model, project, provider and channel;
 *  - `session`: events grouped by the tool's session id with the same attribution.
 *
 * Token components are summed with checked integer arithmetic. A component the
 * source does not record stays `not_provided`; the total is derived only from
 * recorded components. Costs are kept only when the tool recorded them: a
 * bucket where some events carry a cost and others do not gets an `unknown`
 * amount instead of a smaller-but-confident sum.
 */

import { known, mergeAvailability, notProvided, unknown } from '../domain/availability.ts';
import type { Metric } from '../domain/availability.ts';
import { money, sumCosts } from '../domain/cost.ts';
import type { CostKind, CostValue } from '../domain/cost.ts';
import { formatDateKey, formatEpochMillis } from '../domain/grain.ts';
import type { Grain } from '../domain/grain.ts';
import { hashTelemetryFields } from '../domain/ids.ts';
import { addNonNegativeSafeIntegers, isNonNegativeSafeInteger } from '../domain/integers.ts';
import type { Confidence, Provenance } from '../domain/provenance.ts';
import type { ProjectIdentity, UsageRecord } from '../domain/records.ts';
import { tokenCounts, withSafeComputedTotal } from '../domain/tokens.ts';
import type { TokenCounts } from '../domain/tokens.ts';
import { normalizeReportedProvider } from '../attribution/provider.ts';
import { applyAlias, projectIdentity } from '../attribution/project.ts';
import { collectResult } from './types.ts';
import type { CollectResult, Diagnostic } from './types.ts';

export interface LocalUsageEvent {
  readonly agent: string;
  readonly timestampMs: number;
  /** The tool's session id; events without one contribute to daily records only. */
  readonly sessionId: string | undefined;
  readonly model: Metric<string>;
  readonly provider: Metric<string>;
  readonly channel: Metric<string>;
  readonly project: ProjectIdentity | null;
  /** Per-request components; any `total` is ignored and re-derived per bucket. */
  readonly tokens: TokenCounts;
  readonly estimatedCost: CostValue | null;
  /** A charge the tool recorded itself, in its own unit (e.g. Kiro credits); omitted by most tools. */
  readonly actualCost?: CostValue | null;
}

export interface LocalUsageSource {
  readonly collectorId: string;
  readonly collectorPriority: number;
  readonly provenance: Provenance;
  readonly confidence: Confidence;
}

export interface LocalUsageOptions {
  readonly timeZone?: string;
  /** Overrides `recordedAt` for deterministic tests. */
  readonly recordedAt?: string;
}

// Parsing helpers for untrusted JSON values.

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export const readString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

export const readCount = (value: unknown): number | undefined => (isNonNegativeSafeInteger(value) ? value : undefined);

/** A non-negative finite amount, e.g. a recorded USD cost. */
export const readAmount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** Epoch milliseconds from an RFC 3339 string or an epoch-millisecond number. */
export const readTimestampMs = (value: unknown): number | undefined => {
  const parsed = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

export const modelMetric = (value: unknown): Metric<string> => {
  const model = readString(value);
  return model === undefined ? unknown<string>() : known(model);
};

/** Provider/channel split for a provider label the source recorded itself. */
export const reportedProvider = (value: unknown): { provider: Metric<string>; channel: Metric<string> } => {
  const normalized = normalizeReportedProvider(readString(value));
  return {
    provider: normalized.provider === undefined ? unknown<string>() : known(normalized.provider),
    channel: normalized.channel === undefined ? notProvided<string>() : known(normalized.channel),
  };
};

export const localProject = (
  options: { gitRepoRoot?: string | undefined; workingDirectory?: string | undefined },
  home: string,
  aliases?: Readonly<Record<string, string>>,
): ProjectIdentity | null => {
  const identity = projectIdentity({ gitRepoRoot: options.gitRepoRoot ?? null, workingDirectory: options.workingDirectory ?? null, home });
  if (identity === null || aliases === undefined) return identity;
  return applyAlias(identity, aliases);
};

/** Tools write 0 both for "free" and for "no price known"; neither is a measured charge. */
export const recordedCost = (amount: number | undefined, note: string): CostValue | null => {
  if (amount === undefined) return null;
  if (amount === 0) return money('estimated', unknown<number>(), 'estimated', 'low', { note: `${note}_zero` });
  return money('estimated', known(amount), 'estimated', 'medium', { note });
};

/** False for placeholder requests that recorded only zeros (aborted or synthetic turns). */
export const hasUsage = (tokens: TokenCounts, cost: CostValue | null): boolean =>
  [tokens.input, tokens.output, tokens.reasoning, tokens.cacheRead, tokens.cacheWrite].some(
    (metric) => metric.state === 'unknown' || (metric.state === 'known' && metric.value > 0),
  ) || (cost?.amount.state === 'known' && cost.amount.value > 0);

const addMetric = (left: Metric<number>, right: Metric<number>): Metric<number> => {
  if (left.state !== 'known' || right.state !== 'known') {
    return { state: mergeAvailability([left.state, right.state]) } as Metric<number>;
  }
  const sum = addNonNegativeSafeIntegers(left.value, right.value);
  return sum.ok ? known(sum.value) : unknown<number>();
};

const addTokens = (left: TokenCounts, right: TokenCounts): TokenCounts =>
  tokenCounts({
    input: addMetric(left.input, right.input),
    output: addMetric(left.output, right.output),
    reasoning: addMetric(left.reasoning, right.reasoning),
    cacheRead: addMetric(left.cacheRead, right.cacheRead),
    cacheWrite: addMetric(left.cacheWrite, right.cacheWrite),
  });

const withoutTotal = (tokens: TokenCounts): TokenCounts => ({ ...tokens, total: notProvided<number>() });

const mergeCosts = (kind: CostKind, costs: readonly (CostValue | null)[]): CostValue | null => {
  const present = costs.filter((cost): cost is CostValue => cost !== null);
  if (present.length === 0) return null;
  const currency = present[0]!.currency;
  if (present.length < costs.length) {
    return money(kind, unknown<number>(), present[0]!.provenance, 'low', { currency, note: 'cost_partially_recorded' });
  }
  if (present.some((cost) => cost.currency !== currency)) {
    return money(kind, unknown<number>(), present[0]!.provenance, 'low', { currency, note: 'mixed_currencies' });
  }
  if (present.length === 1) return present[0]!;
  const summed = sumCosts(kind, currency, present);
  // A note every addend shares (e.g. `kiro_credits`) still describes the sum.
  const note = present[0]!.note;
  return summed.note === undefined && note !== undefined && present.every((cost) => cost.note === note)
    ? { ...summed, note }
    : summed;
};

interface Bucket {
  readonly grain: Grain;
  readonly periodKey: string;
  readonly first: LocalUsageEvent;
  tokens: TokenCounts;
  readonly costs: (CostValue | null)[];
  readonly actualCosts: (CostValue | null)[];
  startMs: number;
  endMs: number;
}

const metricKey = (metric: Metric<string>): string => (metric.state === 'known' ? metric.value : '*');

const bucketKey = (grain: Grain, periodKey: string, event: LocalUsageEvent): string =>
  JSON.stringify([
    grain,
    periodKey,
    event.agent,
    metricKey(event.model),
    event.project?.projectId ?? '*',
    metricKey(event.provider),
    metricKey(event.channel),
  ]);

const toRecord = (source: LocalUsageSource, bucket: Bucket, recordedAt: string): UsageRecord => {
  const session = bucket.grain === 'session';
  const sourceTimestamps = session
    ? { startedAt: formatEpochMillis(bucket.startMs), endedAt: formatEpochMillis(bucket.endMs) }
    : {};
  const record: Omit<UsageRecord, 'rawHash'> = {
    sourceId: source.collectorId,
    collectorId: source.collectorId,
    collectorPriority: source.collectorPriority,
    agent: bucket.first.agent,
    provider: bucket.first.provider,
    channel: bucket.first.channel,
    model: bucket.first.model,
    account: notProvided<string>(),
    grain: bucket.grain,
    periodKey: bucket.periodKey,
    sessionId: session ? known(bucket.periodKey) : notProvided<string>(),
    project: bucket.first.project,
    tokens: withSafeComputedTotal(bucket.tokens),
    actualCost: mergeCosts('actual', bucket.actualCosts),
    estimatedCost: mergeCosts('estimated', bucket.costs),
    provenance: source.provenance,
    confidence: source.confidence,
    timestamps: { ...sourceTimestamps, recordedAt },
  };
  // Collection time is not source telemetry, so it stays out of change detection.
  return { ...record, rawHash: hashTelemetryFields({ ...record, timestamps: sourceTimestamps }) };
};

export const buildLocalUsageRecords = (
  source: LocalUsageSource,
  events: readonly LocalUsageEvent[],
  options: LocalUsageOptions = {},
): UsageRecord[] => {
  const recordedAt = options.recordedAt ?? new Date().toISOString();
  const buckets = new Map<string, Bucket>();

  const add = (grain: Grain, periodKey: string, event: LocalUsageEvent): void => {
    const key = bucketKey(grain, periodKey, event);
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, {
        grain,
        periodKey,
        first: event,
        tokens: withoutTotal(event.tokens),
        costs: [event.estimatedCost],
        actualCosts: [event.actualCost ?? null],
        startMs: event.timestampMs,
        endMs: event.timestampMs,
      });
      return;
    }
    bucket.tokens = addTokens(bucket.tokens, event.tokens);
    bucket.costs.push(event.estimatedCost);
    bucket.actualCosts.push(event.actualCost ?? null);
    bucket.startMs = Math.min(bucket.startMs, event.timestampMs);
    bucket.endMs = Math.max(bucket.endMs, event.timestampMs);
  };

  for (const event of events) {
    add('daily', formatDateKey(event.timestampMs, options.timeZone), event);
    if (event.sessionId !== undefined) add('session', event.sessionId, event);
  }

  return [...buckets.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, bucket]) => toRecord(source, bucket, recordedAt));
};

/**
 * Status for a local scan: any input that could not be read makes the result
 * `partial` (so stored rows are never pruned) or `error` when nothing usable
 * was produced.
 */
export const localCollectResult = (
  records: readonly UsageRecord[],
  diagnostics: readonly Diagnostic[],
  incompleteInputs: number,
): CollectResult<UsageRecord> => {
  if (incompleteInputs > 0) return collectResult(records.length > 0 ? 'partial' : 'error', records, diagnostics);
  return collectResult(records.length > 0 ? 'ok' : 'empty', records, diagnostics);
};
