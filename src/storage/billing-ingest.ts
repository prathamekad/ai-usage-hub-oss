/**
 * Idempotent ingestion for billing records.
 *
 * Dedicated table, independent of usage_observations, quota_snapshots and
 * balance_snapshots. Re-ingesting the same invoice is a no-op. A changed
 * amount or status updates in place. History snapshot-pruning is not applied.
 */

import type { DatabaseSync } from 'node:sqlite';
import { billingNaturalKey } from '../domain/records.ts';
import type { BillingRecord } from '../domain/records.ts';
import { BILLING_INSERT_COLUMNS, billingToParams } from './billing-rows.ts';
import type { SqlValue } from './rows.ts';

export interface BillingIngestSummary {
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

export const ingestBillingRecords = (db: DatabaseSync, records: readonly BillingRecord[]): BillingIngestSummary => {
  const now = new Date().toISOString();
  const updateColumns = updatableColumns(BILLING_INSERT_COLUMNS);
  const insert = db.prepare(buildInsert('billing_records', BILLING_INSERT_COLUMNS));
  const update = db.prepare(buildUpdate('billing_records', updateColumns));
  const findExisting = db.prepare('SELECT id, raw_hash FROM billing_records WHERE natural_key = ?');

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;

  db.exec('BEGIN');
  try {
    for (const record of records) {
      const params = billingToParams(record, now);
      for (const [name, value] of Object.entries(params)) {
        if (value === undefined) {
          throw new Error(`Undefined parameter ${name} for billing_records ${billingNaturalKey(record)}`);
        }
      }
      const key = billingNaturalKey(record);
      const existing = findExisting.get(key) as { id: number; raw_hash: string } | undefined;
      if (existing === undefined) {
        insert.run(params);
        inserted += 1;
      } else if (existing.raw_hash !== record.rawHash) {
        update.run(updateParamsFor(params, updateColumns));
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
