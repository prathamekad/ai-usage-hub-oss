/**
 * Billing queries.
 *
 * These paths never join or sum against usage_observations, quota_snapshots
 * or balance_snapshots. Known zero remains distinct from unavailable.
 */

import type { DatabaseSync } from 'node:sqlite';
import { rowToBillingRecord } from './billing-rows.ts';
import type { StoredBillingRecord } from './billing-rows.ts';

/**
 * All stored billing records, newest observation first, then invoice id, then id.
 * Ordering is deterministic so "latest invoice" helpers can slice stably.
 */
export const loadBillingRecords = (db: DatabaseSync): StoredBillingRecord[] => {
  const rows = db
    .prepare(
      `SELECT * FROM billing_records
       ORDER BY COALESCE(period_start, '') DESC, COALESCE(invoice_id, '') DESC, id DESC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;
  return rows.map(rowToBillingRecord);
};

export const loadLatestBillingRecord = (db: DatabaseSync): StoredBillingRecord | undefined => loadBillingRecords(db)[0];
