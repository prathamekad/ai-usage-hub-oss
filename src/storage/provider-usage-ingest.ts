/**
 * Idempotent ingestion for provider organization usage.
 *
 * Dedicated table, independent of usage_observations, quota_snapshots,
 * balance_snapshots and billing_records. Same provider/day/model/tier:
 * first observation inserts, corrected counters update the same row, identical
 * recollection (including observedAt-only change) is unchanged. Batch ingest
 * is transactional.
 */

import type { DatabaseSync } from 'node:sqlite';
import { isNonNegativeSafeInteger } from '../domain/integers.ts';
import { providerUsageNaturalKey } from '../domain/records.ts';
import type { ProviderUsageRecord } from '../domain/records.ts';
import { PROVIDER_USAGE_INSERT_COLUMNS, providerUsageToParams } from './provider-usage-rows.ts';
import type { SqlValue } from './rows.ts';

export interface ProviderUsageIngestSummary {
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
}

const INTEGRAL_COLUMNS = new Set([
  'input_tokens',
  'output_tokens',
  'reasoning_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'total_tokens',
  'provider_input_total_tokens',
  'model_requests',
  'web_search_requests',
]);

const assertSafeIntegralParams = (params: Record<string, SqlValue>): void => {
  for (const [name, value] of Object.entries(params)) {
    if (!INTEGRAL_COLUMNS.has(name) || value === null) continue;
    if (typeof value !== 'number' || !isNonNegativeSafeInteger(value)) {
      throw new Error(`Unsafe provider-usage integer in ${name}`);
    }
  }
};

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

export const ingestProviderUsageRecords = (
  db: DatabaseSync,
  records: readonly ProviderUsageRecord[],
): ProviderUsageIngestSummary => {
  const now = new Date().toISOString();
  const updateColumns = updatableColumns(PROVIDER_USAGE_INSERT_COLUMNS);
  const insert = db.prepare(buildInsert('provider_usage_observations', PROVIDER_USAGE_INSERT_COLUMNS));
  const update = db.prepare(buildUpdate('provider_usage_observations', updateColumns));
  const findExisting = db.prepare('SELECT id, raw_hash FROM provider_usage_observations WHERE natural_key = ?');

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;

  db.exec('BEGIN');
  try {
    for (const record of records) {
      const params = providerUsageToParams(record, now);
      for (const [name, value] of Object.entries(params)) {
        if (value === undefined) {
          throw new Error(`Undefined parameter ${name} for provider_usage_observations ${providerUsageNaturalKey(record)}`);
        }
      }
      assertSafeIntegralParams(params);
      const key = providerUsageNaturalKey(record);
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
