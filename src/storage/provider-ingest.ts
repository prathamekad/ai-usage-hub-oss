/**
 * Idempotent ingestion for quota and balance snapshots.
 *
 * These tables are independent of `usage_observations`. Re-ingesting the same
 * normalized provider observation is a no-op. Changed telemetry updates in
 * place. Snapshot-pruning from history collection is not applied here.
 */

import type { DatabaseSync } from 'node:sqlite';
import { balanceNaturalKey, quotaNaturalKey } from '../domain/records.ts';
import type { BalanceSnapshot, QuotaSnapshot } from '../domain/records.ts';
import {
  BALANCE_INSERT_COLUMNS,
  QUOTA_INSERT_COLUMNS,
  balanceToParams,
  quotaToParams,
} from './provider-rows.ts';
import type { SqlValue } from './rows.ts';

const INTEGRAL_PROVIDER_COLUMNS = new Set([
  'allowance',
  'consumed',
  'remaining',
  'reset_interval_seconds',
  'balance',
]);

/** Credit-unit quota amounts may be fractional (see `quotaAmountToColumns`); nothing else may. */
const CREDIT_QUOTA_AMOUNT_COLUMNS = new Set(['allowance', 'consumed', 'remaining']);

const assertSafeIntegralParams = (params: Record<string, SqlValue>): void => {
  const fractionalCredits = params['unit'] === 'credits';
  for (const [name, value] of Object.entries(params)) {
    if (!INTEGRAL_PROVIDER_COLUMNS.has(name) || value === null) continue;
    if (fractionalCredits && CREDIT_QUOTA_AMOUNT_COLUMNS.has(name) && typeof value === 'number'
      && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
      throw new Error(`Unsafe provider-state integer in ${name}`);
    }
  }
};

export interface ProviderIngestSummary {
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
}

const buildInsert = (table: string, columns: readonly string[]): string => {
  const placeholders = columns.map((column) => `$${column}`).join(', ');
  return `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`;
};

const updatableColumns = (columns: readonly string[]): readonly string[] =>
  columns.filter((column) => !['natural_key', 'source_id', 'ingested_at'].includes(column));

const buildUpdate = (table: string, columns: readonly string[]): string => {
  const assignments = columns.map((column) => `${column} = $${column}`).join(', ');
  return `UPDATE ${table} SET ${assignments} WHERE natural_key = $natural_key`;
};

const updateParamsFor = (params: Record<string, SqlValue>, columns: readonly string[]): Record<string, SqlValue> => {
  const selected: Record<string, SqlValue> = { natural_key: params['natural_key'] ?? null };
  for (const column of columns) {
    const value = params[column];
    if (value === undefined) {
      throw new Error(`Missing parameter ${column} for update statement`);
    }
    selected[column] = value;
  }
  return selected;
};

const ingest = (
  db: DatabaseSync,
  table: string,
  insertColumns: readonly string[],
  rows: readonly { key: string; hash: string; params: Record<string, SqlValue> }[],
): ProviderIngestSummary => {
  const updateColumns = updatableColumns(insertColumns);
  const insert = db.prepare(buildInsert(table, insertColumns));
  const update = db.prepare(buildUpdate(table, updateColumns));
  const findExisting = db.prepare(`SELECT id, raw_hash FROM ${table} WHERE natural_key = ?`);

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;

  db.exec('BEGIN');
  try {
    for (const row of rows) {
      for (const [name, value] of Object.entries(row.params)) {
        if (value === undefined) {
          throw new Error(`Undefined parameter ${name} for ${table} ${row.key}`);
        }
      }
      assertSafeIntegralParams(row.params);
      const existing = findExisting.get(row.key) as { id: number; raw_hash: string } | undefined;
      if (existing === undefined) {
        insert.run(row.params);
        inserted += 1;
      } else if (existing.raw_hash !== row.hash) {
        update.run(updateParamsFor(row.params, updateColumns));
        updated += 1;
      } else {
        unchanged += 1;
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { inserted, updated, unchanged };
};

export const ingestQuotaSnapshots = (db: DatabaseSync, snapshots: readonly QuotaSnapshot[]): ProviderIngestSummary => {
  const now = new Date().toISOString();
  return ingest(
    db,
    'quota_snapshots',
    QUOTA_INSERT_COLUMNS,
    snapshots.map((snapshot) => ({
      key: quotaNaturalKey(snapshot),
      hash: snapshot.rawHash,
      params: quotaToParams(snapshot, now),
    })),
  );
};

export const ingestBalanceSnapshots = (db: DatabaseSync, snapshots: readonly BalanceSnapshot[]): ProviderIngestSummary => {
  const now = new Date().toISOString();
  return ingest(
    db,
    'balance_snapshots',
    BALANCE_INSERT_COLUMNS,
    snapshots.map((snapshot) => ({
      key: balanceNaturalKey(snapshot),
      hash: snapshot.rawHash,
      params: balanceToParams(snapshot, now),
    })),
  );
};
