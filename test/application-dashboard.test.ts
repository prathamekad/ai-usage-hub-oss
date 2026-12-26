import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/storage/db.ts';
import { ingestRecords } from '../src/storage/ingest.ts';
import { ingestProviderUsageRecords } from '../src/storage/provider-usage-ingest.ts';
import { ingestBillingRecords } from '../src/storage/billing-ingest.ts';
import { ingestQuotaSnapshots, ingestBalanceSnapshots } from '../src/storage/provider-ingest.ts';
import { summarize } from '../src/storage/query.ts';
import { parseReport } from '../src/collectors/ccusage/parse.ts';
import { normalizeReport } from '../src/collectors/ccusage/normalize.ts';
import { readFixtureJson } from './helpers/fixtures.ts';
import { known, notProvided } from '../src/domain/availability.ts';
import { withProviderUsageHash, withBillingHash, withQuotaHash, withBalanceHash } from '../src/domain/records.ts';
import type { BalanceSnapshot, BillingRecord, ProviderUsageRecord, QuotaSnapshot } from '../src/domain/records.ts';
import { tokenCounts } from '../src/domain/tokens.ts';
import { loadDashboardSnapshot, SNAPSHOT_LANES } from '../src/application/dashboard.ts';
import { defaultDashboardRange } from '../src/application/range.ts';

const withDb = <T>(run: (file: string) => T): T => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-dash-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    return run(file);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
};

const localRecords = () =>
  normalizeReport(parseReport(readFixtureJson('ccusage/unified-daily.json')), {
    agent: 'claude',
    recordedAt: '2026-09-26T00:00:00.000Z',
  }).records;

const usageRecord = (): ProviderUsageRecord =>
  withProviderUsageHash({
    sourceId: 'openai-org-usage',
    collectorId: 'openai-org-usage',
    provider: 'OpenAI',
    account: notProvided<string>(),
    usageKind: 'model_tokens',
    periodStart: '2026-09-20T00:00:00.000Z',
    periodEnd: '2026-09-21T00:00:00.000Z',
    model: known('gpt-4.1'),
    serviceTier: known('default'),
    tokens: tokenCounts({
      input: known(10),
      output: known(4),
      cacheRead: known(2),
      cacheWrite: known(1),
      reasoning: notProvided<number>(),
      total: known(17),
    }),
    providerInputTotal: known(12),
    modelRequests: known(3),
    webSearchRequests: notProvided<number>(),
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt: '2026-09-27T00:00:00.000Z',
  });

const billingRecord = (kind: BillingRecord['billingKind'], recordKey: string): BillingRecord =>
  withBillingHash({
    sourceId: kind === 'invoice' ? 'xai-management-billing' : 'openai-org-costs',
    collectorId: kind === 'invoice' ? 'xai-management-billing' : 'openai-org-costs',
    provider: kind === 'invoice' ? 'xAI' : 'OpenAI',
    account: notProvided<string>(),
    periodStart: known('2026-09-01T00:00:00.000Z'),
    periodEnd: known('2026-09-30T00:00:00.000Z'),
    amount: known('12.5'),
    currency: known('USD'),
    billingKind: kind,
    recordKey,
    invoiceId: kind === 'invoice' ? known('inv-1') : { state: 'not_applicable' },
    invoiceStatus: kind === 'invoice' ? known('paid') : { state: 'not_applicable' },
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt: '2026-09-27T00:00:00.000Z',
  });

const quotaSnapshot = (): QuotaSnapshot =>
  withQuotaHash({
    sourceId: 'bai-quota',
    collectorId: 'bai-quota',
    provider: known('B.AI'),
    account: notProvided<string>(),
    windowKind: 'calendar_month',
    unit: 'credits',
    limitMode: known('limited'),
    role: notProvided<string>(),
    allowance: known(100),
    consumed: known(20),
    remaining: known(80),
    windowStart: notProvided<string>(),
    windowEnd: notProvided<string>(),
    resetAt: notProvided<string>(),
    resetIntervalSeconds: notProvided<number>(),
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt: '2026-09-27T00:00:00.000Z',
  });

const balanceSnapshot = (): BalanceSnapshot =>
  withBalanceHash({
    sourceId: 'bai-balance',
    collectorId: 'bai-balance',
    provider: known('B.AI'),
    account: notProvided<string>(),
    balanceKind: 'prepaid_credits',
    balance: known(80),
    currency: known('credits'),
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt: '2026-09-27T00:00:00.000Z',
  });

test('DashboardSnapshot keeps five data concepts isolated', () => {
  withDb((file) => {
    const handle = openDatabase({ file });
    try {
      ingestRecords(handle.db, localRecords());
      ingestProviderUsageRecords(handle.db, [usageRecord()]);
      ingestBillingRecords(handle.db, [billingRecord('invoice', 'inv-1'), billingRecord('cost_report', 'cost-1')]);
      ingestQuotaSnapshots(handle.db, [quotaSnapshot()]);
      ingestBalanceSnapshots(handle.db, [balanceSnapshot()]);
      const snapshot = loadDashboardSnapshot(handle.db, {}, { now: () => new Date('2026-09-27T12:00:00.000Z') });
      assert.deepEqual(SNAPSHOT_LANES, [
        'localUsage',
        'providerUsage',
        'providerState',
        'billing',
        'collection',
        'metadata',
        'historicalValuation',
      ]);
      assert.deepEqual(Object.keys(snapshot).sort(), [...SNAPSHOT_LANES].sort());
      assert.equal('combinedTotal' in snapshot, false);
      assert.equal('universalTotal' in snapshot, false);
      assert.equal('coveragePercent' in snapshot, false);
      const blob = JSON.stringify(snapshot);
      assert.equal(blob.includes('openai-org-usage') && JSON.stringify(snapshot.localUsage).includes('openai-org-usage'), false);
      assert.equal(JSON.stringify(snapshot.localUsage).includes('openai-org-usage'), false);
      assert.equal(JSON.stringify(snapshot.localUsage).includes('xai-management-billing'), false);
      assert.equal(snapshot.providerUsage.length, 1);
      assert.equal(snapshot.providerState.quotas.length, 1);
      assert.equal(snapshot.providerState.balances.length, 1);
      assert.equal(snapshot.billing.length, 2);
      const invoices = snapshot.billing.filter((row) => row.billingKind === 'invoice');
      const reports = snapshot.billing.filter((row) => row.billingKind === 'cost_report');
      assert.equal(invoices.length, 1);
      assert.equal(reports.length, 1);
      assert.equal('invoiceCostTotal' in snapshot.billing, false);
    } finally {
      handle.close();
    }
  });
});

test('provider usage and billing cannot change local summarize()', () => {
  withDb((file) => {
    const handle = openDatabase({ file });
    try {
      ingestRecords(handle.db, localRecords());
      const before = summarize(handle.db);
      ingestProviderUsageRecords(handle.db, [usageRecord()]);
      ingestBillingRecords(handle.db, [billingRecord('invoice', 'inv-1')]);
      const snapshot = loadDashboardSnapshot(handle.db, { from: '2000-01-01', to: '2099-12-31' }, { applyDefaultRange: false });
      assert.deepEqual(snapshot.localUsage.byAgent, before.byAgent);
      assert.deepEqual(snapshot.localUsage.byDay, before.byDay);
      assert.equal(snapshot.localUsage.skippedObservations, before.skippedObservations);
      assert.equal(JSON.stringify(snapshot.localUsage).includes('openai-org-usage'), false);
    } finally {
      handle.close();
    }
  });
});

test('default dashboard range is the last seven local days', () => {
  const range = defaultDashboardRange(new Date('2026-09-27T15:00:00.000Z'), 'UTC');
  assert.equal(range.from, '2026-09-21');
  assert.equal(range.to, '2026-09-27');
  withDb((file) => {
    const handle = openDatabase({ file });
    try {
      const snapshotRange = loadDashboardSnapshot(
        handle.db,
        {},
        { now: () => new Date('2026-09-27T15:00:00.000Z'), timeZone: 'UTC' },
      ).metadata.range;
      assert.deepEqual(snapshotRange, range);
    } finally {
      handle.close();
    }
  });
});
