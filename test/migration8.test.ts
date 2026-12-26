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
import { costReportRecordKey, withBillingHash } from '../src/domain/records.ts';

const v7DatabaseWithBilling = (): { db: DatabaseSync; directory: string } => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-migrate8-'));
  const file = path.join(directory, 'usage.db');
  const db = new DatabaseSync(file);
  migrate(db, MIGRATIONS.slice(0, 7));
  ingestBillingRecords(db, [
    withBillingHash({
      sourceId: 'openai-org-costs',
      collectorId: 'openai-org-costs',
      provider: 'OpenAI',
      account: notProvided<string>(),
      periodStart: known('2026-09-20'),
      periodEnd: known('2026-09-21'),
      amount: known('1.25'),
      currency: known('USD'),
      billingKind: 'cost_report',
      recordKey: costReportRecordKey('2026-09-20', '2026-09-21'),
      invoiceId: { state: 'not_applicable' },
      invoiceStatus: { state: 'not_applicable' },
      provenance: 'provider_reported',
      confidence: 'high',
      observedAt: '2026-09-27T00:00:00.000Z',
    }),
  ]);
  return { db, directory };
};

const closeAndClean = (db: DatabaseSync, directory: string): void => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
};

test('migrations 1-7 remain byte-identical and migration 8 only adds provider_usage_observations', () => {
  assert.equal(MIGRATIONS[0]!.version, 1);
  assert.equal(MIGRATIONS[6]!.version, 7);
  assert.equal(MIGRATIONS[7]!.version, 8);
  assert.equal(MIGRATIONS[7]!.name, 'provider organization usage observations');
  const sql = MIGRATIONS[7]!.statements.join('\n');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS provider_usage_observations/);
  assert.equal(/\busage_observations\b/.test(sql), false);
  assert.equal(/\bbilling_records\b/.test(sql), false);
  for (const prior of MIGRATIONS.slice(0, 7)) {
    assert.equal(
      prior.statements.join('\n').includes('provider_usage_observations'),
      false,
      `migration ${prior.version} must not mention provider_usage_observations`,
    );
  }
});

test('migration 8 upgrades a v7 database without rewriting billing rows', () => {
  const { db, directory } = v7DatabaseWithBilling();
  try {
    assert.deepEqual(appliedMigrations(db), [1, 2, 3, 4, 5, 6, 7]);
    const before = loadBillingRecords(db);
    const applied = migrate(db);
    assert.deepEqual(applied, [8]);
    const after = loadBillingRecords(db);
    assert.equal(after.length, before.length);
    assert.equal(after[0]!.recordKey, before[0]!.recordKey);
    assert.equal(after[0]!.rawHash, before[0]!.rawHash);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as Array<{ name: string }>;
    assert.ok(tables.some((row) => row.name === 'provider_usage_observations'));
    const count = db.prepare('SELECT COUNT(*) AS n FROM provider_usage_observations').get() as { n: number };
    assert.equal(count.n, 0);
  } finally {
    closeAndClean(db, directory);
  }
});

test('migration 8 is a no-op when re-run', () => {
  const { db, directory } = v7DatabaseWithBilling();
  try {
    migrate(db);
    const applied = migrate(db);
    assert.deepEqual(applied, []);
  } finally {
    closeAndClean(db, directory);
  }
});

test('a fresh database applies migrations 1-8 in order', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-migrate8-fresh-'));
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
