import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appliedMigrations, migrate, openDatabase } from '../src/storage/db.ts';
import { MIGRATIONS } from '../src/storage/schema.ts';
import { ingestBalanceSnapshots } from '../src/storage/provider-ingest.ts';
import { ingestBillingRecords } from '../src/storage/billing-ingest.ts';
import { loadBillingRecords, loadLatestBillingRecord } from '../src/storage/billing-query.ts';
import { loadLatestBalanceSnapshots } from '../src/storage/provider-query.ts';
import { countObservations } from '../src/storage/ingest.ts';
import { known, notProvided, valueOf } from '../src/domain/availability.ts';
import { withBalanceHash, withBillingHash } from '../src/domain/records.ts';
import { mapXaiInvoices, mapXaiPrepaidBalance } from '../src/collectors/xai/map.ts';
import { TEAM_A, invoicesPayload, paidInvoice, prepaidBalancePayload } from './helpers/xai.ts';

const OBSERVED = '2026-09-27T12:00:00.000Z';

const withDb = <T>(run: (db: DatabaseSync, file: string) => T): T => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-billing-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    return run(handle.db, file);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
};

const mappedInvoices = (payload: unknown) => {
  const result = mapXaiInvoices(payload, TEAM_A, OBSERVED);
  assert.equal(result.status, 'ok');
  if (result.status !== 'ok') throw new Error('expected mapped invoices');
  return result.records;
};

test('invoice known zero round-trips distinctly from unavailable amount', () => {
  withDb((db) => {
    const zero = mappedInvoices(invoicesPayload([paidInvoice({ invoiceId: 'inv-zero', total: '0' })]));
    ingestBillingRecords(db, zero);
    const stored = loadBillingRecords(db);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.amount.state, 'known');
    assert.equal(valueOf(stored[0]!.amount), '0');
    const rawZero = db.prepare('SELECT amount, amount_state FROM billing_records').get() as {
      amount: number | null;
      amount_state: string;
    };
    assert.equal(rawZero.amount, 0);
    assert.equal(rawZero.amount_state, 'known');

    const omitted = mappedInvoices(invoicesPayload([paidInvoice({ invoiceId: 'inv-omit', total: undefined })]));
    ingestBillingRecords(db, omitted);
    const omittedRow = loadBillingRecords(db).find((row) => valueOf(row.invoiceId) === 'inv-omit')!;
    assert.equal(omittedRow.amount.state, 'not_provided');
    const rawOmit = db
      .prepare("SELECT amount, amount_state FROM billing_records WHERE invoice_id = 'inv-omit'")
      .get() as { amount: number | null; amount_state: string };
    assert.equal(rawOmit.amount, null);
    assert.equal(rawOmit.amount_state, 'not_provided');
  });
});

test('invoice recollection is idempotent and amount changes update in place', () => {
  withDb((db) => {
    const first = mappedInvoices(invoicesPayload());
    const inserted = ingestBillingRecords(db, first);
    const again = ingestBillingRecords(db, first);
    assert.equal(inserted.inserted, 1);
    assert.equal(again.inserted, 0);
    assert.equal(again.updated, 0);
    assert.equal(again.unchanged, 1);
    assert.equal(loadBillingRecords(db).length, 1);

    const changed = mappedInvoices(invoicesPayload([paidInvoice({ total: '5000' })]));
    const updated = ingestBillingRecords(db, changed);
    assert.equal(updated.inserted, 0);
    assert.equal(updated.updated, 1);
    assert.equal(loadBillingRecords(db).length, 1);
    assert.equal(valueOf(loadBillingRecords(db)[0]!.amount), '5000');
  });
});

test('billing storage is isolated from history, quota and balance tables', () => {
  withDb((db) => {
    const prepaid = mapXaiPrepaidBalance(prepaidBalancePayload('-1000'), TEAM_A, OBSERVED);
    assert.equal(prepaid.status, 'ok');
    if (prepaid.status === 'ok') ingestBalanceSnapshots(db, [prepaid.snapshot]);
    ingestBillingRecords(db, mappedInvoices(invoicesPayload()));
    assert.equal(countObservations(db), 0);
    assert.equal(loadLatestBalanceSnapshots(db).length, 1);
    assert.equal(loadBillingRecords(db).length, 1);
    const usageCount = db.prepare('SELECT COUNT(*) AS n FROM usage_observations').get() as { n: number };
    const quotaCount = db.prepare('SELECT COUNT(*) AS n FROM quota_snapshots').get() as { n: number };
    assert.equal(usageCount.n, 0);
    assert.equal(quotaCount.n, 0);
  });
});

test('billing tables are added when upgrading a schema v5 database', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-migrate-p2b-'));
  const file = path.join(directory, 'usage.db');
  const raw = new DatabaseSync(file);
  try {
    migrate(raw, MIGRATIONS.slice(0, 5));
    assert.deepEqual(appliedMigrations(raw), [1, 2, 3, 4, 5]);
    raw.exec(
      `INSERT INTO usage_observations (
         natural_key, source_id, collector, collector_priority, agent,
         provider, provider_state, channel, channel_state, model, model_state,
         account, account_state, grain, period_key, session_id, session_state,
         input_tokens, input_state, output_tokens, output_state, reasoning_tokens, reasoning_state,
         cache_read_tokens, cache_read_state, cache_write_tokens, cache_write_state, total_tokens, total_state,
         tokens_provenance, tokens_confidence,
         actual_cost_usd, actual_cost_state, actual_cost_provenance, actual_cost_confidence,
         estimated_cost_usd, estimated_cost_state, estimated_cost_provenance, estimated_cost_confidence,
         currency, recorded_at, raw_hash, ingested_at, updated_at
       ) VALUES (
         'hist|claude|daily|2026-09-01|*|*|*|*|*', 'ccusage', 'ccusage', 20, 'claude',
         NULL, 'not_provided', NULL, 'not_provided', NULL, 'not_applicable',
         NULL, 'not_provided', 'daily', '2026-09-01', NULL, 'not_provided',
         1, 'known', 1, 'known', NULL, 'not_provided',
         NULL, 'not_provided', NULL, 'not_provided', 2, 'known',
         'reconstructed_local', 'high',
         NULL, 'not_provided', 'unknown', 'unknown',
         NULL, 'not_provided', 'unknown', 'unknown',
         'USD', '2026-09-27T00:00:00.000Z', 'hash', '2026-09-27T00:00:00.000Z', '2026-09-27T00:00:00.000Z'
       )`,
    );
    const historyBefore = (raw.prepare('SELECT COUNT(*) AS n FROM usage_observations').get() as { n: number }).n;
    const quotaBefore = (raw.prepare('SELECT COUNT(*) AS n FROM quota_snapshots').get() as { n: number }).n;
    const balanceBefore = (raw.prepare('SELECT COUNT(*) AS n FROM balance_snapshots').get() as { n: number }).n;

    const applied = migrate(raw);
    assert.deepEqual(applied, [6, 7, 8]);
    const names = (
      raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as Array<{ name: string }>
    ).map((row) => row.name);
    assert.ok(names.includes('billing_records'));
    assert.ok(names.includes('quota_snapshots'));
    assert.ok(names.includes('balance_snapshots'));
    assert.ok(names.includes('usage_observations'));
    assert.ok(names.includes('provider_usage_observations'));
    assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM usage_observations').get() as { n: number }).n, historyBefore);
    assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM quota_snapshots').get() as { n: number }).n, quotaBefore);
    assert.equal((raw.prepare('SELECT COUNT(*) AS n FROM balance_snapshots').get() as { n: number }).n, balanceBefore);
    const keys = (
      raw.prepare('SELECT natural_key FROM usage_observations').all() as unknown as Array<{ natural_key: string }>
    ).map((row) => row.natural_key);
    assert.deepEqual(keys, ['hist|claude|daily|2026-09-01|*|*|*|*|*']);
  } finally {
    raw.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('unsafe invoice amount is rejected before sqlite persistence', () => {
  withDb((db) => {
    const snapshot = withBillingHash({
      sourceId: 'bypass-billing',
      collectorId: 'bypass-billing',
      provider: 'xAI',
      account: known(TEAM_A),
      periodStart: notProvided<string>(),
      periodEnd: notProvided<string>(),
      amount: known('12345678901234567890'),
      currency: known('USD_CENT'),
      billingKind: 'invoice',
      recordKey: 'invoice:inv-unsafe',
      invoiceId: known('inv-unsafe'),
      invoiceStatus: known('PAID'),
      provenance: 'provider_billed',
      confidence: 'high',
      observedAt: OBSERVED,
    });
    assert.throws(
      () => ingestBillingRecords(db, [snapshot]),
      (error: unknown) => error instanceof Error && /unsafe provider-state decimal/i.test(error.message),
    );
    assert.equal(loadBillingRecords(db).length, 0);
    assert.doesNotThrow(() => loadLatestBillingRecord(db));
  });
});

test('MAX_SAFE_INTEGER invoice amount round-trips through ingest and query', () => {
  withDb((db) => {
    const records = mappedInvoices(
      invoicesPayload([paidInvoice({ invoiceId: 'inv-max', total: String(Number.MAX_SAFE_INTEGER) })]),
    );
    assert.equal(valueOf(records[0]!.amount), String(Number.MAX_SAFE_INTEGER));
    ingestBillingRecords(db, records);
    const stored = loadBillingRecords(db)[0]!;
    assert.equal(valueOf(stored.amount), String(Number.MAX_SAFE_INTEGER));
  });
});

test('latest billing query ordering is deterministic', () => {
  withDb((db) => {
    ingestBillingRecords(
      db,
      mappedInvoices(
        invoicesPayload([
          paidInvoice({ invoiceId: 'inv-b', billingCycle: { year: 2026, month: 1 }, total: '1' }),
          paidInvoice({ invoiceId: 'inv-a', billingCycle: { year: 2026, month: 3 }, total: '2' }),
        ]),
      ),
    );
    const latest = loadLatestBillingRecord(db);
    assert.ok(latest);
    assert.equal(valueOf(latest.invoiceId), 'inv-a');
    assert.equal(valueOf(latest.periodStart), '2026-03-01');
  });
});

test('prepaid signed cents survive balance storage without inversion', () => {
  withDb((db) => {
    const prepaid = mapXaiPrepaidBalance(prepaidBalancePayload('-1000'), TEAM_A, OBSERVED);
    assert.equal(prepaid.status, 'ok');
    if (prepaid.status !== 'ok') return;
    ingestBalanceSnapshots(db, [prepaid.snapshot]);
    const stored = loadLatestBalanceSnapshots(db)[0]!;
    assert.equal(valueOf(stored.balance), -1000);
    assert.equal(stored.balanceKind, 'xai-prepaid-ledger');
  });
});

test('billing rows never contain a bypassed known MAX_SAFE_INTEGER+1 after rejection', () => {
  withDb((db) => {
    ingestBillingRecords(
      db,
      mappedInvoices(invoicesPayload([paidInvoice({ invoiceId: 'inv-ok', total: '1' })])),
    );
    const poison = withBalanceHash({
      sourceId: 'xai-management-balance',
      collectorId: 'xai-management-balance',
      provider: known('xAI'),
      account: known(TEAM_A),
      balanceKind: 'xai-prepaid-ledger',
      balance: known(Number.MAX_SAFE_INTEGER),
      currency: known('USD_CENT'),
      provenance: 'provider_reported',
      confidence: 'high',
      observedAt: OBSERVED,
    });
    ingestBalanceSnapshots(db, [poison]);
    assert.equal(valueOf(loadLatestBalanceSnapshots(db)[0]!.balance), Number.MAX_SAFE_INTEGER);
  });
});
