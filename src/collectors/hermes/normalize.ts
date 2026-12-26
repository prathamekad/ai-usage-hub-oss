/**
 * Hermes state-database rows -> normalized usage records.
 *
 * Mapping rules (documented because they define what the numbers mean):
 *
 *  - Token counters are `exact_local`: Hermes records them itself. A NULL
 *    counter is `unknown` (the column exists, no value), never zero.
 *  - `total` is the arithmetic sum of the known counters (Hermes records no
 *    total itself); gaps in any counter keep the total `unknown`.
 *  - Costs: a non-NULL `actual_cost_usd` is preserved as an exact locally
 *    recorded actual charge. `estimated_cost_usd` remains a separate local
 *    estimate and is never copied into actual. Trust follows `cost_status`:
 *      * `estimated`  -> known amount (including a proven 0), confidence medium
 *      * `included`   -> known amount (including 0), note `included_in_subscription`
 *      * `unknown`/`none`/absent + amount 0 or NULL -> amount `unknown`,
 *        note `cost_status=unknown`. A numeric 0 with unknown status is not free.
 *  - Provider: `billing_provider` as recorded, normalized (`xai-oauth` -> `xai`);
 *    values that are really billing channels (`b-ai`, `custom`) go to `channel`
 *    and leave `provider` unknown.
 *  - Project: derived from `git_repo_root`, else the session `cwd`. Raw paths
 *    are never persisted, only the hashed identity and a display label.
 *  - Account: the Hermes profile name (`default` on a single-profile install).
 *
 * Two grains are produced per session, mirroring ccusage's Hermes adapter:
 *  - `session`: one record per session and model;
 *  - `daily`: sessions grouped by the local calendar day of `started_at`.
 */

import { known, mergeAvailability, notProvided, unknown } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import { money, sumCosts } from '../../domain/cost.ts';
import type { CostValue } from '../../domain/cost.ts';
import { formatDateKey, formatEpochMillis } from '../../domain/grain.ts';
import { hashTelemetryFields } from '../../domain/ids.ts';
import { COLLECTOR_PRIORITY, naturalKey } from '../../domain/records.ts';
import type { ProjectIdentity, UsageRecord } from '../../domain/records.ts';
import { tokenCounts, withComputedTotal } from '../../domain/tokens.ts';
import type { TokenCounts } from '../../domain/tokens.ts';
import { normalizeReportedProvider } from '../../attribution/provider.ts';
import { applyAlias, projectIdentity } from '../../attribution/project.ts';
import type { HermesSessionRow } from './reader.ts';

export const HERMES_SOURCE_ID = 'hermes-statedb';
export const HERMES_COLLECTOR_ID = 'hermes-statedb';

export interface HermesNormalizeOptions {
  readonly timeZone?: string;
  readonly home?: string;
  readonly projectAliases?: Readonly<Record<string, string>>;
  /** Overrides `recordedAt` for deterministic tests. */
  readonly recordedAt?: string;
}

const metricFromNullable = (value: number | null | undefined): Metric<number> => {
  if (value === null || value === undefined) return unknown<number>();
  return known(value);
};

const tokenMetricFromRow = (
  row: HermesSessionRow,
  column: HermesSessionRow['missingColumns'][number],
  value: number | null | undefined,
): Metric<number> => row.missingColumns.includes(column) ? notProvided<number>() : metricFromNullable(value);

const tokensFromRow = (row: HermesSessionRow): TokenCounts =>
  withComputedTotal(
    tokenCounts({
      input: tokenMetricFromRow(row, 'input_tokens', row.inputTokens),
      output: tokenMetricFromRow(row, 'output_tokens', row.outputTokens),
      reasoning: tokenMetricFromRow(row, 'reasoning_tokens', row.reasoningTokens),
      cacheRead: tokenMetricFromRow(row, 'cache_read_tokens', row.cacheReadTokens),
      cacheWrite: tokenMetricFromRow(row, 'cache_write_tokens', row.cacheWriteTokens),
    }),
  );

const actualCostFromRow = (row: HermesSessionRow): CostValue | null =>
  row.actualCostUsd === null
    ? null
    : money('actual', known(row.actualCostUsd), 'exact_local', 'high', { note: 'hermes_actual_cost_usd' });

const estimatedCostFromRow = (row: HermesSessionRow): CostValue | null => {
  if (row.missingColumns.includes('estimated_cost_usd')) return null;
  const status = (row.costStatus ?? '').trim().toLowerCase();
  const amount = row.estimatedCostUsd;

  if (status === 'estimated') {
    return money('estimated', amount === null ? unknown<number>() : known(amount), 'estimated', 'medium', {
      note: 'cost_status=estimated',
    });
  }
  if (status === 'included') {
    return money('estimated', amount === null ? unknown<number>() : known(amount), 'estimated', 'high', {
      note: 'included_in_subscription',
    });
  }

  // unknown / none / absent / other: a 0 or NULL is not a measured free estimate.
  if (amount === null || amount === 0) {
    return money('estimated', unknown<number>(), 'estimated', 'low', { note: 'cost_status=unknown' });
  }
  return money('estimated', known(amount), 'estimated', 'low', { note: `cost_status=${status || 'unknown'}` });
};

interface ProviderMetrics {
  readonly provider: Metric<string>;
  readonly channel: Metric<string>;
}

const providerMetrics = (row: HermesSessionRow): ProviderMetrics => {
  const normalized = normalizeReportedProvider(row.billingProvider);
  return {
    provider: normalized.provider === undefined ? unknown<string>() : known(normalized.provider),
    channel: normalized.channel === undefined ? notProvided<string>() : known(normalized.channel),
  };
};

const accountMetric = (row: HermesSessionRow): Metric<string> =>
  row.profileName && row.profileName.trim().length > 0 ? known(row.profileName.trim()) : notProvided<string>();

const mergeTextMetric = (left: Metric<string>, right: Metric<string>): Metric<string> => {
  if (left.state === 'known' && right.state === 'known') {
    return left.value === right.value ? left : unknown<string>();
  }
  return { state: mergeAvailability([left.state, right.state]) } as Metric<string>;
};

const projectForRow = (row: HermesSessionRow, options: HermesNormalizeOptions) => {
  const identity = projectIdentity({
    gitRepoRoot: row.gitRepoRoot,
    workingDirectory: row.workingDirectory,
    ...(options.home === undefined ? {} : { home: options.home }),
  });
  if (!identity) return null;
  return options.projectAliases ? applyAlias(identity, options.projectAliases) : identity;
};

const sharedFields = (row: HermesSessionRow, options: HermesNormalizeOptions) => {
  const { provider, channel } = providerMetrics(row);
  return {
    sourceId: HERMES_SOURCE_ID,
    collectorId: HERMES_COLLECTOR_ID,
    collectorPriority: COLLECTOR_PRIORITY[HERMES_COLLECTOR_ID],
    agent: 'hermes' as const,
    provider,
    channel,
    account: accountMetric(row),
    sessions: row,
    project: projectForRow(row, options),
    provenance: 'exact_local' as const,
    confidence: 'high' as const,
    estimatedCost: estimatedCostFromRow(row),
    actualCost: actualCostFromRow(row),
    startedAt: formatEpochMillis(row.startedAtEpochSeconds * 1000),
    ...(row.endedAtEpochSeconds === null ? {} : { endedAt: formatEpochMillis(row.endedAtEpochSeconds * 1000) }),
  };
};

const buildRecord = (
  base: ReturnType<typeof sharedFields>,
  grains: { grain: 'session' | 'daily'; periodKey: string },
  model: Metric<string>,
  tokens: TokenCounts,
  sessionId: Metric<string>,
  recordedAt: string,
): UsageRecord => {
  const record: UsageRecord = {
    sourceId: base.sourceId,
    collectorId: base.collectorId,
    collectorPriority: base.collectorPriority,
    agent: base.agent,
    provider: base.provider,
    channel: base.channel,
    model,
    account: base.account,
    grain: grains.grain,
    periodKey: grains.periodKey,
    sessionId,
    project: base.project,
    tokens,
    actualCost: base.actualCost,
    estimatedCost: base.estimatedCost,
    provenance: base.provenance,
    confidence: base.confidence,
    timestamps: {
      startedAt: base.startedAt,
      ...(base.endedAt === undefined ? {} : { endedAt: base.endedAt }),
      recordedAt,
    },
    rawHash: '',
  };
  return {
    ...record,
    // The raw hash covers every normalized field whose change must rewrite the
    // stored row: attribution identity (provider/channel/account/project),
    // model, tokens, both cost kinds with provenance, the session/period
    // identity, and the source timestamps. `recordedAt` is deliberately
    // excluded: it is collection time, not source telemetry, and hashing it
    // would make every run look like a change. Raw source payloads are never
    // hashed.
    rawHash: hashTelemetryFields({
      agent: record.agent,
      grain: record.grain,
      periodKey: record.periodKey,
      model: record.model,
      tokens: record.tokens,
      actualCost: record.actualCost,
      estimatedCost: record.estimatedCost,
      project: record.project,
      provider: record.provider,
      channel: record.channel,
      account: record.account,
      session: record.sessionId,
      startedAt: record.timestamps.startedAt,
      endedAt: record.timestamps.endedAt,
    }),
  };
};

export const normalizeHermesSessions = (
  rows: readonly HermesSessionRow[],
  options: HermesNormalizeOptions = {},
): UsageRecord[] => {
  const recordedAt = options.recordedAt ?? new Date().toISOString();
  const records: UsageRecord[] = [];
  const seenSessions = new Set<string>();
  const dailyBuckets = new Map<
    string,
    {
      dateKey: string;
      model: string;
      tokens: TokenCounts;
      estimated: CostValue[];
      actual: CostValue[];
      base: ReturnType<typeof sharedFields>;
    }
  >();

  for (const row of rows) {
    // The same session can be visible through more than one state database;
    // first occurrence wins (ccusage's Hermes adapter behaves the same way).
    if (seenSessions.has(row.sessionId)) continue;
    seenSessions.add(row.sessionId);

    const base = sharedFields(row, options);
    const tokens = tokensFromRow(row);
    const model: Metric<string> = known(row.model);
    const sessionId: Metric<string> = known(row.sessionId);

    records.push(
      buildRecord(base, { grain: 'session', periodKey: row.sessionId }, model, tokens, sessionId, recordedAt),
    );

    const dateKey = formatDateKey(row.startedAtEpochSeconds * 1000, options.timeZone);
    const projectKey = base.project?.projectId ?? '*';
    const accountKey = base.account.state === 'known' ? base.account.value : '*';
    const providerKey = base.provider.state === 'known' ? base.provider.value : '*';
    const channelKey = base.channel.state === 'known' ? base.channel.value : '*';
    const bucketKey = `${dateKey}|${row.model}|${projectKey}|${accountKey}|${providerKey}|${channelKey}`;
    const bucket = dailyBuckets.get(bucketKey);
    if (bucket) {
      bucket.tokens = addTokens(bucket.tokens, tokens);
      bucket.base = {
        ...bucket.base,
        provider: mergeTextMetric(bucket.base.provider, base.provider),
        channel: mergeTextMetric(bucket.base.channel, base.channel),
        account: mergeTextMetric(bucket.base.account, base.account),
      };
      if (base.estimatedCost) bucket.estimated.push(base.estimatedCost);
      if (base.actualCost) bucket.actual.push(base.actualCost);
    } else {
      dailyBuckets.set(bucketKey, {
        dateKey,
        model: row.model,
        tokens,
        estimated: base.estimatedCost ? [base.estimatedCost] : [],
        actual: base.actualCost ? [base.actualCost] : [],
        base,
      });
    }
  }

  for (const bucket of dailyBuckets.values()) {
    const estimatedCost =
      bucket.estimated.length === 0
        ? null
        : bucket.estimated.length === 1
          ? bucket.estimated[0]!
          : sumCosts('estimated', 'USD', bucket.estimated);
    const actualCost =
      bucket.actual.length === 0
        ? null
        : bucket.actual.length === 1
          ? bucket.actual[0]!
          : sumCosts('actual', 'USD', bucket.actual);
    records.push(
      buildRecord(
        { ...bucket.base, estimatedCost, actualCost },
        { grain: 'daily', periodKey: bucket.dateKey },
        known(bucket.model),
        bucket.tokens,
        notProvided<string>(),
        recordedAt,
      ),
    );
  }

  return records;
};

const addTokens = (left: TokenCounts, right: TokenCounts): TokenCounts =>
  withComputedTotal(
    tokenCounts({
      input: addMetric(left.input, right.input),
      output: addMetric(left.output, right.output),
      reasoning: addMetric(left.reasoning, right.reasoning),
      cacheRead: addMetric(left.cacheRead, right.cacheRead),
      cacheWrite: addMetric(left.cacheWrite, right.cacheWrite),
    }),
  );

const addMetric = (left: Metric<number>, right: Metric<number>): Metric<number> => {
  if (left.state === 'known' && right.state === 'known') return known(left.value + right.value);
  return { state: mergeAvailability([left.state, right.state]) } as Metric<number>;
};
