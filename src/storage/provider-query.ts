/**
 * Latest quota and balance queries.
 *
 * These paths never join or sum against `usage_observations`. Storage keeps
 * one row per identity, which is the latest observation for that identity.
 */

import type { DatabaseSync } from 'node:sqlite';
import { rowToBalanceSnapshot, rowToQuotaSnapshot } from './provider-rows.ts';
import type { StoredBalanceSnapshot, StoredQuotaSnapshot } from './provider-rows.ts';

export const loadLatestQuotaSnapshots = (db: DatabaseSync): StoredQuotaSnapshot[] => {
  const rows = db
    .prepare('SELECT * FROM quota_snapshots ORDER BY observed_at DESC, id DESC')
    .all() as unknown as Array<Record<string, unknown>>;
  return rows.map(rowToQuotaSnapshot);
};

export const loadLatestBalanceSnapshots = (db: DatabaseSync): StoredBalanceSnapshot[] => {
  const rows = db
    .prepare('SELECT * FROM balance_snapshots ORDER BY observed_at DESC, id DESC')
    .all() as unknown as Array<Record<string, unknown>>;
  return rows.map(rowToBalanceSnapshot);
};

export interface ProviderStateView {
  readonly quotas: readonly StoredQuotaSnapshot[];
  readonly balances: readonly StoredBalanceSnapshot[];
}

export const loadProviderState = (db: DatabaseSync): ProviderStateView => ({
  quotas: loadLatestQuotaSnapshots(db),
  balances: loadLatestBalanceSnapshots(db),
});
