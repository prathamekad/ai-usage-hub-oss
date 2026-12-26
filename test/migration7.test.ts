import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appliedMigrations, migrate, openDatabase } from '../src/storage/db.ts';
import { MIGRATIONS } from '../src/storage/schema.ts';
import { ingestBillingRecords } from '../src/storage/billing-ingest.ts';
import { loadBillingRecords } from '../src/storage/billing-query.ts';
import { known, notProvided } from '../src/domain/availability.ts';
import { invoiceRecordKey, withBillingHash } from '../src/domain/records.ts';
import { mapXaiInvoices } from '../src/collectors/xai/map.ts';
import { TEAM_A, invoicesPayload, paidInvoice } from './helpers/xai.ts';

const OBSERVED = '2026-09-27T12:00:00.000Z';

/** Build a schema-v6 database containing xAI invoice rows with legacy INTEGER amounts. */
const v6DatabaseWithInvoices = (): { db: DatabaseSync; directory: string; file: string } => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-migrate7-'));
  const file = path.join(directory, 'usage.db');
  const db = new DatabaseSync(file);
  migrate(db, MIGRATIONS.slice(0, 6));
  const insert = db.prepare(
    `INSERT INTO billing_records (
       natural_key, source_id, collector, provider, account, account_state,
       period_start, period_start_state, period_end, period_end_state,
       amount, amount_state, currency, currency_state,
       invoice_id, invoice_id_state, invoice_status, invoice_status_state,
       provenance, confidence, observed_at, raw_hash, ingested_at, updated_at
     ) VALUES (
       $natural_key, $source_id, $collector, $provider, $account, $account_state,
       $period_start, $period_start_state, $period_end, $period_end_state,
       $amount, $amount_state, $currency, $currency_state,
       $invoice_id, $invoice_id_state, $invoice_status, $invoice_status_state,
       $provenance, $confidence, $observed_at, $raw_hash, 'now', 'now'
     )`,
  );
  const invoice = (invoiceId: string, amount: number | null, status: string) => {
    insert.run({
      natural_key: `xai-management-billing|xAI|${TEAM_A}|${invoiceId}`,
      source_id: 'xai-management-billing',
      collector: 'xai-management-billing',
      provider: 'xAI',
      account: TEAM_A,
      account_state: 'known',
      period_start: '2026-02-01',
      period_start_state: 'known',
      period_end: '2026-02-28',
      period_end_state: 'known',
      amount,
      amount_state: amount === null ? 'not_provided' : 'known',
      currency: 'USD_CENT',
      currency_state: 'known',
      invoice_id: invoiceId,
      invoice_id_state: 'known',
      invoice_status: status,
      invoice_status_state: 'known',
      provenance: status === 'PAID' ? 'provider_billed' : 'provider_reported',
      confidence: 'high',
      observed_at: OBSERVED,
      raw_hash: `hash-${invoiceId}`,
    });
  };
  invoice('inv-zero', 0, 'PAID');
  invoice('inv-negative', -1000, 'PAID');
  invoice('inv-max', 9007199254740991, 'PAID');
  invoice('inv-pending', 500, 'PENDING');
  invoice('inv-no-amount', null, 'PAID');
  return { db, directory, file };
};

const closeAndClean = (db: DatabaseSync, directory: string): void => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
};

test('migration 7 upgrades a v6 database with lossless xAI backfill', () => {
  const { db, directory } = v6DatabaseWithInvoices();
  try {
    assert.deepEqual(appliedMigrations(db), [1, 2, 3, 4, 5, 6]);
    const applied = migrate(db);
    assert.deepEqual(applied, [7, 8]);

    const rows = db.prepare('SELECT * FROM billing_records ORDER BY invoice_id').all() as unknown as Array<
      Record<string, unknown>
    >;
    assert.equal(rows.length, 5);
    const byId = new Map(rows.map((row) => [row['invoice_id'], row]));
    assert.equal(byId.get('inv-zero')?.['amount_text'], '0');
    assert.equal(byId.get('inv-negative')?.['amount_text'], '-1000');
    assert.equal(byId.get('inv-max')?.['amount_text'], '9007199254740991');
    assert.equal(byId.get('inv-pending')?.['amount_text'], '500');
    assert.equal(byId.get('inv-no-amount')?.['amount_text'], null);

    // Legacy INTEGER column is preserved untouched.
    assert.equal(byId.get('inv-zero')?.['amount'], 0);
    assert.equal(byId.get('inv-max')?.['amount'], 9007199254740991);

    // Identity, states and provenance survive.
    assert.equal(byId.get('inv-zero')?.['billing_kind'], 'invoice');
    assert.equal(byId.get('inv-zero')?.['record_key'], 'invoice:inv-zero');
    assert.equal(byId.get('inv-pending')?.['invoice_status'], 'PENDING');
    assert.equal(byId.get('inv-pending')?.['provenance'], 'provider_reported');
    assert.equal(byId.get('inv-zero')?.['provenance'], 'provider_billed');
    assert.equal(byId.get('inv-no-amount')?.['amount_state'], 'not_provided');
    assert.equal(byId.get('inv-zero')?.['account'], TEAM_A);
    assert.equal(byId.get('inv-zero')?.['currency'], 'USD_CENT');

    // Natural keys are rewritten to the generalized identity.
    const keys = rows.map((row) => row['natural_key']);
    for (const key of keys) {
      assert.equal(String(key).endsWith('|invoice|'), false, `key ${String(key)} should end with record_key`);
    }
    assert.ok(keys.includes(`xai-management-billing|xAI|${TEAM_A}|invoice|invoice:inv-zero`));
  } finally {
    closeAndClean(db, directory);
  }
});

test('migration 7 is a no-op when re-run', () => {
  const { db, directory } = v6DatabaseWithInvoices();
  try {
    migrate(db);
    const firstPass = db.prepare('SELECT amount_text, natural_key FROM billing_records ORDER BY invoice_id').all();
    const applied = migrate(db);
    assert.deepEqual(applied, []);
    const secondPass = db.prepare('SELECT amount_text, natural_key FROM billing_records ORDER BY invoice_id').all();
    assert.deepEqual(secondPass, firstPass);
  } finally {
    closeAndClean(db, directory);
  }
});

test('a fresh database applies migrations 1-8 in order', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-migrate7-fresh-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    assert.deepEqual(appliedMigrations(handle.db), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(MIGRATIONS[MIGRATIONS.length - 1]!.version, 8);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('migrated xAI rows stay idempotent with newly collected invoices', () => {
  const { db, directory } = v6DatabaseWithInvoices();
  try {
    migrate(db);
    const collected = mapXaiInvoices(invoicesPayload([paidInvoice({ invoiceId: 'inv-zero', total: '0' })]), TEAM_A, OBSERVED);
    assert.equal(collected.status, 'ok');
    if (collected.status !== 'ok') return;
    const summary = ingestBillingRecords(db, collected.records);
    assert.equal(summary.inserted, 0, 'the migrated row must be recognized, not duplicated');
    assert.equal(summary.updated, 1, 'the legacy raw_hash differs, so the row updates in place');
    assert.equal(loadBillingRecords(db).filter((row) => row.billingKind === 'invoice').length, 5);
    // Re-collecting again is now a full no-op.
    const again = ingestBillingRecords(db, collected.records);
    assert.equal(again.inserted, 0);
    assert.equal(again.updated, 0);
    assert.equal(again.unchanged, 1);
  } finally {
    closeAndClean(db, directory);
  }
});

test('invoice and cost_report identities never collide', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-identity-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    const base = {
      sourceId: 'x',
      collectorId: 'x',
      provider: 'P',
      account: known('acct'),
      periodStart: known('2026-09-01'),
      periodEnd: known('2026-09-02'),
      amount: known('5'),
      currency: known('USD_CENT'),
      invoiceId: notProvided<string>(),
      invoiceStatus: notProvided<string>(),
      provenance: 'provider_reported' as const,
      confidence: 'high' as const,
      observedAt: OBSERVED,
    };
    const invoice = withBillingHash({ ...base, billingKind: 'invoice' as const, recordKey: invoiceRecordKey('same-key') });
    const cost = withBillingHash({ ...base, billingKind: 'cost_report' as const, recordKey: 'cost:2026-09-01:2026-09-02' });
    const invoiceSummary = ingestBillingRecords(handle.db, [invoice]);
    const costSummary = ingestBillingRecords(handle.db, [cost]);
    assert.equal(invoiceSummary.inserted, 1);
    assert.equal(costSummary.inserted, 1, 'cost_report with the same account must not collide with invoice identity');
    assert.equal(loadBillingRecords(handle.db).length, 2);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('OpenAI and Anthropic cost buckets on the same day never collide', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-identity-x-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    const base = {
      collectorId: 'x',
      account: notProvided<string>(),
      periodStart: known('2026-09-01'),
      periodEnd: known('2026-09-02'),
      amount: known('5'),
      currency: known('USD'),
      invoiceId: notProvided<string>(),
      invoiceStatus: notProvided<string>(),
      provenance: 'provider_reported' as const,
      confidence: 'high' as const,
      observedAt: OBSERVED,
      billingKind: 'cost_report' as const,
      recordKey: 'cost:2026-09-01:2026-09-02',
    };
    const openai = withBillingHash({ ...base, sourceId: 'openai-org-costs', provider: 'OpenAI' });
    const anthropic = withBillingHash({ ...base, sourceId: 'anthropic-org-cost-report', provider: 'Anthropic', currency: known('USD_CENT') });
    const first = ingestBillingRecords(handle.db, [openai]);
    const second = ingestBillingRecords(handle.db, [anthropic]);
    assert.equal(first.inserted, 1);
    assert.equal(second.inserted, 1);
    assert.equal(loadBillingRecords(handle.db).length, 2);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
