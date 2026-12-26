import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityQuotaCollector, parseAntigravityQuota } from '../src/collectors/antigravity-quota.ts';
import {
  computeQuotaForecast,
  formatCooldownDuration,
  latestQuotaReadings,
  quotaResetLabel,
} from '../src/desktop/shared/quota-display.ts';
import type { SubscriptionReading } from '../src/desktop/shared/subscription-ledger-types.ts';

const account = 'agy-1234567890abcdef12345678';
const accountB = 'agy-abcdef1234567890abcdef12';
const now = Date.parse('2026-11-28T10:00:00.000Z');
const input = {
  version: 1,
  account,
  receivedAt: new Date(now).toISOString(),
  buckets: {
    'gemini-weekly': { remainingFraction: 0.254, resetAt: '2026-11-29T10:00:00.000Z' },
    'gemini-session': { remainingFraction: 0 },
  },
};

test('documented quota fractions preserve 0.1% precision and stay separate per bucket and account', () => {
  const rows = parseAntigravityQuota(input, account, now);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0]?.allowance, { state: 'known', value: 1000 });
  assert.deepEqual(rows[0]?.remaining, { state: 'known', value: 254 });
  assert.deepEqual(rows[0]?.consumed, { state: 'known', value: 746 });
  assert.deepEqual(rows[1]?.remaining, { state: 'known', value: 0 });
  assert.equal(rows[0]?.provenance, 'reconstructed_local');
  assert.notEqual(rows[0]?.rawHash, rows[1]?.rawHash);
});

test('providerObservedAt is preferred over receivedAt when present and upgrades provenance', () => {
  const rows = parseAntigravityQuota(
    { ...input, providerObservedAt: '2026-11-28T09:55:00.000Z', tier: 'Google AI Pro' },
    account,
    now,
  );
  assert.equal(rows[0]?.observedAt, '2026-11-28T09:55:00.000Z');
  assert.equal(rows[0]?.provenance, 'exact_local');
  assert.deepEqual(rows[0]?.role, { state: 'known', value: 'Google AI Pro' });
});

test('invalid data, future receipts and mismatched accounts fail closed', () => {
  assert.throws(() => parseAntigravityQuota({ ...input, account: 'other' }, account, now));
  assert.throws(() => parseAntigravityQuota({ ...input, receivedAt: '2026-11-29T10:00:00.000Z' }, account, now));
  assert.throws(() => parseAntigravityQuota({ ...input, buckets: { weekly: { remainingFraction: 1.1 } } }, account, now));
});

test('collector isolates corrupt account file from valid account receipts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiuh-agy-quota-'));
  try {
    writeFileSync(
      join(dir, `${account}.json`),
      JSON.stringify({
        version: 1,
        account,
        receivedAt: new Date(Date.now() - 1000).toISOString(),
        buckets: { 'gemini-weekly': { remainingFraction: 0.75 } },
      }),
    );
    writeFileSync(join(dir, `${accountB}.json`), '{"broken":true}');
    const collector = new AntigravityQuotaCollector(dir);
    const res = await collector.collect();
    assert.equal(res.status, 'partial');
    assert.equal(res.data.length, 1);
    assert.deepEqual(res.data[0]?.account, { state: 'known', value: account });
    assert.ok(res.diagnostics.some((d) => d.code === 'agy_quota_partial_invalid'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual quota windows survive newer fee readings and reset expiry is explicit', () => {
  const base = {
    id: 'a',
    subscriptionId: 's',
    metricLabel: 'Neon',
    windowLabel: 'Weekly',
    measure: 'remaining',
    unit: 'percent',
    value: 15,
    observedAt: '2026-11-28T09:00:00.000Z',
    evidence: 'manually_recorded',
  } as SubscriptionReading;
  const latest = latestQuotaReadings([
    base,
    { ...base, id: 'b', windowLabel: '5h', value: 60 },
    { ...base, id: 'c', unit: 'INR', value: 199 },
    { ...base, id: 'd', value: 20, observedAt: '2026-11-28T09:30:00.000Z' },
  ]);
  assert.equal(latest.length, 2);
  assert.equal(latest[0]?.value, 20);
  assert.match(quotaResetLabel('2026-11-28T09:00:00.000Z', now), /refresh required/);
});

test('computeQuotaForecast requires >=2 compatible same-cycle samples and never mixes windows', () => {
  const base = {
    subscriptionId: 's',
    metricLabel: 'Gemini Pro',
    windowLabel: '5h',
    measure: 'used',
    unit: 'percent',
    resetAt: '2026-11-28T15:00:00.000Z',
    evidence: 'manually_recorded',
  } as const;
  const r1: SubscriptionReading = { ...base, id: '1', value: 20, observedAt: '2026-11-28T08:00:00.000Z' };
  const r2: SubscriptionReading = { ...base, id: '2', value: 50, observedAt: '2026-11-28T09:30:00.000Z' };
  const weekly: SubscriptionReading = { ...base, id: '3', windowLabel: 'Weekly', value: 90, observedAt: '2026-11-28T09:45:00.000Z' };
  assert.equal(computeQuotaForecast([r1], r1, now), null);
  const f = computeQuotaForecast([r1, r2, weekly], r2, now);
  assert.ok(f);
  assert.equal(f.velocityPerHour, 20);
  assert.equal(f.sampleCount, 2);
  assert.equal(f.estimatedExhaustionAt, '2026-11-28T12:00:00.000Z');
  assert.equal(formatCooldownDuration(1830), '30m 30s');
});
