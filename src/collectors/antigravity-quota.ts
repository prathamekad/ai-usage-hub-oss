/** Opt-in local bridge for the documented Antigravity CLI statusLine quota payload.
 * Never invokes the CLI, reads credentials, or makes provider requests. */
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { known, notProvided } from '../domain/availability.ts';
import { hashQuotaSnapshot } from '../domain/records.ts';
import type { QuotaSnapshot } from '../domain/records.ts';
import { collectResult, diagnostic } from './types.ts';
import type { QuotaCollector } from './types.ts';

const SOURCE = 'antigravity-quota-statusline';
const ACCOUNT = /^agy-[a-f0-9]{24}$/;
const BUCKET = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const TIER = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,47}$/;
const ALLOWED_TOP_KEYS = new Set(['version', 'account', 'receivedAt', 'providerObservedAt', 'tier', 'skippedBuckets', 'buckets']);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const instant = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) &&
  Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString() === v;

export function parseAntigravityQuota(raw: unknown, account: string, now = Date.now()): QuotaSnapshot[] {
  if (
    !ACCOUNT.test(account) ||
    !object(raw) ||
    Object.keys(raw).some((k) => !ALLOWED_TOP_KEYS.has(k)) ||
    raw.version !== 1 ||
    raw.account !== account ||
    !instant(raw.receivedAt) ||
    Date.parse(raw.receivedAt) > now + 60_000 ||
    (raw.providerObservedAt !== undefined && (!instant(raw.providerObservedAt) || Date.parse(raw.providerObservedAt) > now + 60_000)) ||
    (raw.tier !== undefined && (typeof raw.tier !== 'string' || !TIER.test(raw.tier))) ||
    (raw.skippedBuckets !== undefined && (typeof raw.skippedBuckets !== 'number' || !Number.isInteger(raw.skippedBuckets) || raw.skippedBuckets < 0)) ||
    !object(raw.buckets) ||
    Object.keys(raw.buckets).length > 100
  ) {
    throw Error('Invalid quota bridge snapshot');
  }
  const hasProviderStamp = typeof raw.providerObservedAt === 'string';
  const observedAt = hasProviderStamp ? (raw.providerObservedAt as string) : raw.receivedAt;
  const tierMetric = typeof raw.tier === 'string' ? known(raw.tier) : notProvided<string>();
  const records: QuotaSnapshot[] = [];
  for (const [bucket, v] of Object.entries(raw.buckets)) {
    if (!BUCKET.test(bucket) || !object(v) || Object.keys(v).some((k) => !['remainingFraction', 'resetAt'].includes(k))) {
      throw Error('Invalid quota bucket');
    }
    if (
      typeof v.remainingFraction !== 'number' ||
      !Number.isFinite(v.remainingFraction) ||
      v.remainingFraction < 0 ||
      v.remainingFraction > 1 ||
      (v.resetAt !== undefined && !instant(v.resetAt))
    ) {
      throw Error('Invalid quota measurement');
    }
    // Preserve 0.1% fractional precision (permille) within the integer quota schema.
    const remaining = Math.round(v.remainingFraction * 1000);
    const snapshot: Omit<QuotaSnapshot, 'rawHash'> = {
      sourceId: SOURCE,
      collectorId: SOURCE,
      provider: known('google'),
      account: known(account),
      windowKind: bucket,
      unit: 'percent',
      limitMode: known('limited'),
      role: tierMetric,
      allowance: known(1000),
      consumed: known(1000 - remaining),
      remaining: known(remaining),
      windowStart: notProvided<string>(),
      windowEnd: notProvided<string>(),
      resetAt: v.resetAt === undefined ? notProvided<string>() : known(v.resetAt),
      resetIntervalSeconds: notProvided<number>(),
      provenance: hasProviderStamp ? 'exact_local' : 'reconstructed_local',
      confidence: hasProviderStamp ? 'high' : 'medium',
      observedAt,
    };
    records.push({ ...snapshot, rawHash: hashQuotaSnapshot(snapshot) });
  }
  return records;
}

export class AntigravityQuotaCollector implements QuotaCollector {
  readonly kind = 'quota' as const;
  readonly id = SOURCE;
  readonly version = '1.1.0';
  readonly description = 'Opt-in Antigravity CLI statusline snapshots; no authenticated polling.';
  private readonly directory: string;
  constructor(directory: string) {
    this.directory = directory;
  }
  async collect() {
    let names: string[];
    try {
      names = readdirSync(this.directory).filter((n) => /^agy-[a-f0-9]{24}\.json$/.test(n));
    } catch {
      return collectResult<QuotaSnapshot>('unavailable', [], [
        diagnostic(
          'info',
          'agy_quota_not_connected',
          'No Antigravity CLI quota bridge configured. Use manual readings or the documented statusline bridge.',
        ),
      ]);
    }
    if (names.length > 100) {
      return collectResult<QuotaSnapshot>('error', [], [diagnostic('warn', 'agy_quota_invalid', 'Quota bridge file limit exceeded.')]);
    }
    const rows: QuotaSnapshot[] = [];
    let invalid = 0;
    for (const name of names) {
      try {
        const file = join(this.directory, name);
        const info = lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) throw Error('Invalid file');
        rows.push(...parseAntigravityQuota(JSON.parse(readFileSync(file, 'utf8')), name.slice(0, -5)));
      } catch {
        invalid++;
      }
    }
    if (invalid && rows.length === 0) {
      return collectResult<QuotaSnapshot>('error', [], [
        diagnostic('warn', 'agy_quota_invalid', 'Invalid quota snapshot; previous values retained.'),
      ]);
    }
    if (invalid && rows.length > 0) {
      return collectResult<QuotaSnapshot>('partial', rows, [
        diagnostic('warn', 'agy_quota_partial_invalid', `${invalid} quota receipt file(s) failed validation; ${rows.length} valid bucket(s) retained.`),
      ]);
    }
    return collectResult<QuotaSnapshot>(rows.length ? 'ok' : 'unavailable', rows, [
      diagnostic(
        'info',
        'agy_quota_local',
        rows.length
          ? 'Read local CLI quota receipts; provider refresh time is not independently verified unless providerObservedAt is reported.'
          : 'No supported fraction quota buckets received.',
      ),
    ]);
  }
}
