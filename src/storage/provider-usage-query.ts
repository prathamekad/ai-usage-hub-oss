/**
 * Provider-usage queries.
 *
 * These paths never join or sum against usage_observations, quota_snapshots,
 * balance_snapshots or billing_records. Local summarize() is unaware of this
 * table. Known zero remains distinct from unavailable.
 */

import type { DatabaseSync } from 'node:sqlite';
import { rowToProviderUsageRecord } from './provider-usage-rows.ts';
import type { StoredProviderUsageRecord } from './provider-usage-rows.ts';

/**
 * All stored provider-usage observations, oldest period first then provider,
 * model, service tier, and id. Ordering is deterministic for CLI/JSON.
 */
export const loadProviderUsageRecords = (db: DatabaseSync): StoredProviderUsageRecord[] => {
  const rows = db
    .prepare(
      `SELECT * FROM provider_usage_observations
       ORDER BY period_start ASC, provider ASC, COALESCE(model, '') ASC, COALESCE(service_tier, '') ASC, id ASC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;
  return rows.map(rowToProviderUsageRecord);
};

export const countProviderUsageRecords = (db: DatabaseSync): number => {
  const row = db.prepare('SELECT COUNT(*) AS n FROM provider_usage_observations').get() as { n: number };
  return Number(row.n);
};
