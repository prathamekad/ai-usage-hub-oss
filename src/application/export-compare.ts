/**
 * Anonymized compare export (`ai-usage-hub-compare/v1`).
 *
 * Builds a deterministic, shareable summary of local usage for community
 * benchmarking. The report is built only from aggregate counters and a small
 * vocabulary of identifiers (agent, provider, model, calendar dates):
 *  - no file paths, project names or ids, accounts, session ids, channels or
 *    timestamps finer than a day are ever selected into it; projects appear
 *    only as a distinct count;
 *  - agent, provider and model strings are reduced to a safe identifier
 *    alphabet; anything that looks like a path, an e-mail address, a secret
 *    or a fine-tuned model name (which embeds an organisation) is replaced;
 *  - `serializeCompareReport` re-checks the serialized JSON against PII
 *    patterns and the store's own high-entropy identifiers and refuses to
 *    return output that matches.
 *
 * Numbers follow the store's semantics: dedup between sources is applied
 * first (`selectPreferredObservations`), token sums add only recorded values
 * (`tokensComplete` says whether any counter was unknown), and a cost or
 * cache-hit ratio that cannot be measured is `null`, never 0. Kiro credits
 * (currency `CREDITS`) are reported in `credits` and never enter the USD fields.
 */

import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import type { Metric } from '../domain/availability.ts';
import { notProvided, sumMetrics } from '../domain/availability.ts';
import { CREDITS_CURRENCY } from '../domain/cost.ts';
import { formatDateKey, parseDateKey } from '../domain/grain.ts';
import { MS_PER_DAY } from '../domain/period.ts';
import { tokenCounts } from '../domain/tokens.ts';
import type { TokenCounts } from '../domain/tokens.ts';
import { resolveProvider } from '../attribution/provider.ts';
import { cacheMetrics } from '../metrics/cache.ts';
import { groupCost, loadObservations, selectPreferredObservations } from '../storage/query.ts';
import type { StoredObservation } from '../storage/rows.ts';

export const COMPARE_SCHEMA_VERSION = 'ai-usage-hub-compare/v1';

export interface CompareTokenTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  /** False when any counter in the group was recorded as unknown, so the sums are lower bounds. */
  readonly tokensComplete: boolean;
  /** cacheRead / (cacheRead + input); null unless every row records both. */
  readonly cacheHitRatio: number | null;
  readonly actualCostUsd: number | null;
  readonly estimatedCostUsd: number | null;
  /** Kiro credits, a separate unit; null when no credits were recorded or a total is unknown. */
  readonly credits: number | null;
}

export interface AgentCompareRow extends CompareTokenTotals {
  readonly agent: string;
  readonly activeDays: number;
}

export interface ModelCompareRow extends CompareTokenTotals {
  readonly provider: string;
  readonly model: string;
  readonly activeDays: number;
}

export interface DailyCompareRow extends CompareTokenTotals {
  readonly date: string;
  readonly agentCount: number;
}

export interface CompareRange {
  readonly from: string;
  readonly to: string;
  readonly days: number;
}

export interface AnonymizedCompareReport {
  readonly schemaVersion: typeof COMPARE_SCHEMA_VERSION;
  /** YYYY-MM-DD only. */
  readonly generatedDate: string;
  readonly range: CompareRange;
  readonly totals: CompareTokenTotals & { readonly activeDays: number; readonly distinctProjectCount: number };
  readonly byAgent: readonly AgentCompareRow[];
  readonly byModel: readonly ModelCompareRow[];
  readonly daily: readonly DailyCompareRow[];
}

export const MAX_COMPARE_DAYS = 3_660;

const dayNumber = (key: string, label: string): number => {
  const parts = parseDateKey(key);
  const epoch = parts === undefined ? Number.NaN : Date.UTC(parts.year, parts.month - 1, parts.day);
  if (!Number.isFinite(epoch) || formatDateKey(epoch, 'UTC') !== key) throw new Error(`${label} must be a calendar date (YYYY-MM-DD)`);
  return epoch / MS_PER_DAY;
};

const dayKey = (day: number): string => formatDateKey(day * MS_PER_DAY, 'UTC');

/**
 * Inclusive day range. `from`/`to` win over `days`; a missing end defaults to
 * `today`, a missing start to `days` (default 30) days ending at `to`.
 */
export const resolveCompareRange = (
  input: { readonly days?: number; readonly from?: string; readonly to?: string },
  today: string,
): CompareRange => {
  const days = input.days ?? 30;
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_COMPARE_DAYS) {
    throw new Error(`--days must be a whole number between 1 and ${MAX_COMPARE_DAYS}`);
  }
  const to = dayNumber(input.to ?? today, '--to');
  const from = input.from === undefined ? to - days + 1 : dayNumber(input.from, '--from');
  if (from > to) throw new Error('--from must not be after --to');
  if (to - from + 1 > MAX_COMPARE_DAYS) throw new Error(`the range must not exceed ${MAX_COMPARE_DAYS} days`);
  return { from: dayKey(from), to: dayKey(to), days: to - from + 1 };
};

const PII_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['email', /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/i],
  ['windows_path', /\b[A-Za-z]:(?:\\|\/)/],
  ['unix_home_path', /(?:^|[^A-Za-z0-9])\/(?:home|Users|root)\//],
  ['home_shorthand', /~[\\/]/],
  ['secret_key', /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['github_token', /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ['aws_access_key_id', /\bAKIA[0-9A-Z]{16}\b/],
];

const SAFE_IDENTIFIER = /^[a-z0-9][a-z0-9._:+/-]{0,95}$/;
const PERSONAL_SEGMENT = /(?:^|\/)(?:home|users|root|documents|desktop|downloads)(?:\/|$)/;

/** Lower-cased identifier, or a fixed placeholder when it could carry personal data. */
export const anonymizedIdentifier = (value: string | undefined, fallback = 'unknown'): string => {
  const candidate = value?.trim().toLowerCase();
  if (!candidate) return fallback;
  // Fine-tuned model ids embed the owning organisation (ft:<base>:<org>:...).
  if (candidate.startsWith('ft:')) return 'fine-tuned';
  const unsafe =
    !SAFE_IDENTIFIER.test(candidate) ||
    candidate.startsWith('/') ||
    candidate.includes('//') ||
    PERSONAL_SEGMENT.test(candidate) ||
    PII_PATTERNS.some(([, pattern]) => pattern.test(candidate));
  return unsafe ? 'other' : candidate;
};

/** Store identifiers that must never appear in an export (project and session ids). */
export const loadSensitiveIdentifiers = (db: DatabaseSync): string[] => {
  const rows = db
    .prepare(`SELECT project_id AS value FROM usage_observations WHERE project_id IS NOT NULL
              UNION SELECT session_id FROM usage_observations WHERE session_id IS NOT NULL`)
    .all();
  return rows.flatMap((row) => (typeof row['value'] === 'string' ? [row['value']] : []));
};

/** Only distinctive values are matched as substrings, so short common words cannot block an export. */
const distinctive = (value: string): boolean => value.length >= 12 && /\d/.test(value);

export const findPii = (serialized: string, sensitive: readonly string[] = []): string[] => [
  ...PII_PATTERNS.filter(([, pattern]) => pattern.test(serialized)).map(([name]) => name),
  ...(sensitive.some((value) => distinctive(value) && serialized.includes(value)) ? ['store_identifier'] : []),
];

export const serializeCompareReport = (report: AnonymizedCompareReport, sensitive: readonly string[] = []): string => {
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  const findings = findPii(serialized, sensitive);
  if (findings.length > 0) throw new Error(`refusing to export: output matched ${findings.join(', ')}`);
  return serialized;
};

const round = (value: number, digits: number): number => Number(value.toFixed(digits));

const knownOrNull = (metric: Metric<number>, digits: number): number | null =>
  metric.state === 'known' ? round(metric.value, digits) : null;

const TOKEN_KEYS = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'total'] as const;

const recordedSum = (rows: readonly StoredObservation[], key: keyof TokenCounts): number =>
  rows.reduce((sum, row) => {
    const metric = row.tokens[key];
    return metric.state === 'known' ? sum + metric.value : sum;
  }, 0);

const hasActivity = (row: StoredObservation): boolean =>
  TOKEN_KEYS.some((key) => {
    const metric = row.tokens[key];
    return metric.state === 'known' && metric.value > 0;
  }) ||
  [row.actualCost, row.estimatedCost].some((cost) => cost?.amount.state === 'known' && cost.amount.value > 0);

const activeDays = (rows: readonly StoredObservation[]): number =>
  new Set(rows.filter(hasActivity).map((row) => row.periodKey)).size;

/**
 * Cost per (agent, day) first, using the store's prefer-aggregate rule, then
 * summed across days: a day with only per-model costs still counts, and a
 * day's aggregate never adds to its own model rows.
 */
const costFor = (rows: readonly StoredObservation[], kind: 'actual' | 'estimated', currency = 'USD'): Metric<number> => {
  const perDay = [...groupBy(rows, (row) => JSON.stringify([row.agent, row.periodKey])).values()]
    .map((group) => groupCost(group, kind, false, currency))
    .filter((metric) => metric.state !== 'not_provided');
  return perDay.length === 0 ? notProvided<number>() : sumMetrics(perDay);
};

const totalsFor = (rows: readonly StoredObservation[]): CompareTokenTotals => {
  const cacheHit = cacheMetrics(tokenCounts({
    input: sumMetrics(rows.map((row) => row.tokens.input)),
    cacheRead: sumMetrics(rows.map((row) => row.tokens.cacheRead)),
  })).cacheReadShare;
  return {
    inputTokens: recordedSum(rows, 'input'),
    outputTokens: recordedSum(rows, 'output'),
    cacheReadTokens: recordedSum(rows, 'cacheRead'),
    cacheWriteTokens: recordedSum(rows, 'cacheWrite'),
    totalTokens: recordedSum(rows, 'total'),
    tokensComplete: rows.every((row) => TOKEN_KEYS.every((key) => row.tokens[key].state !== 'unknown')),
    cacheHitRatio: knownOrNull(cacheHit, 4),
    actualCostUsd: knownOrNull(costFor(rows, 'actual'), 6),
    estimatedCostUsd: knownOrNull(costFor(rows, 'estimated'), 6),
    credits: knownOrNull(costFor(rows, 'actual', CREDITS_CURRENCY), 6),
  };
};

const groupBy = (rows: readonly StoredObservation[], keyOf: (row: StoredObservation) => string): Map<string, StoredObservation[]> => {
  const groups = new Map<string, StoredObservation[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [row]);
    else group.push(row);
  }
  return groups;
};

// Code-unit order, so the output does not depend on the host locale.
const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

// Credit-only rows (Kiro records no tokens) tie on tokens, so credits break the tie before the name.
const byUsage = <T extends { readonly totalTokens: number; readonly credits: number | null }>(key: (row: T) => string) => (left: T, right: T): number =>
  right.totalTokens - left.totalTokens || (right.credits ?? 0) - (left.credits ?? 0) || compareText(key(left), key(right));

const agentOf = (row: StoredObservation): string => anonymizedIdentifier(row.agent, 'other');

const modelKey = (row: StoredObservation): string => {
  const model = row.model.state === 'known' ? row.model.value : undefined;
  const provider = resolveProvider({ reported: row.provider, agent: row.agent, model }).provider;
  return JSON.stringify([
    anonymizedIdentifier(provider.state === 'known' ? provider.value : undefined),
    anonymizedIdentifier(model),
  ]);
};

export interface CompareReportOptions {
  readonly range: CompareRange;
  readonly timeZone?: string;
  readonly now?: Date;
}

export const buildCompareReport = (db: DatabaseSync, options: CompareReportOptions): AnonymizedCompareReport => {
  const { range } = options;
  // A date filter loads daily observations only, so session rows never double the day totals.
  const rows = selectPreferredObservations(loadObservations(db, { from: range.from, to: range.to })).selected;

  const byAgent = [...groupBy(rows, agentOf)]
    .map(([agent, group]): AgentCompareRow => ({ agent, ...totalsFor(group), activeDays: activeDays(group) }))
    .sort(byUsage((row) => row.agent));
  // Aggregate rows (model not applicable) hold only row-level remainders and costs; they stay out of the model table.
  const byModel = [...groupBy(rows.filter((row) => row.model.state !== 'not_applicable'), modelKey)]
    .map(([key, group]): ModelCompareRow => {
      const [provider, model] = JSON.parse(key) as [string, string];
      return { provider, model, ...totalsFor(group), activeDays: activeDays(group) };
    })
    .sort(byUsage((row) => `${row.provider}/${row.model}`));
  const daily = [...groupBy(rows, (row) => row.periodKey)]
    .map(([date, group]): DailyCompareRow => ({ date, ...totalsFor(group), agentCount: new Set(group.map(agentOf)).size }))
    .sort((left, right) => compareText(left.date, right.date));

  return {
    schemaVersion: COMPARE_SCHEMA_VERSION,
    generatedDate: formatDateKey((options.now ?? new Date()).getTime(), options.timeZone),
    range,
    totals: {
      ...totalsFor(rows),
      activeDays: activeDays(rows),
      distinctProjectCount: new Set(rows.flatMap((row) => (row.project === null ? [] : [row.project.projectId]))).size,
    },
    byAgent,
    byModel,
    daily,
  };
};

/** Opens an existing usage store without migrating or writing to it. */
export const openUsageStoreReadOnly = (file: string): DatabaseSync => {
  if (!existsSync(file)) throw new Error('no usage database found at the configured path');
  return new DatabaseSync(file, { readOnly: true });
};
