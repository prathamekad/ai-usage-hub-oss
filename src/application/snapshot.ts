/**
 * Read DTO for the desktop dashboard. Lanes stay separate on purpose:
 * local usage, provider usage, provider state, billing, collection, metadata.
 * There is no combined token total and no invoice+cost-report total.
 */

import type { UsageSummary } from '../storage/query.ts';
import type { ProviderStateView } from '../storage/provider-query.ts';
import type { StoredBillingRecord } from '../storage/billing-rows.ts';
import type { StoredProviderUsageRecord } from '../storage/provider-usage-rows.ts';
import type { HistoricalValuationLane } from '../metrics/historical-valuation.ts';
import type { InstantWindow } from '../domain/period.ts';

export interface DashboardSnapshotQuery {
  readonly from?: string;
  readonly to?: string;
  readonly agents?: readonly string[];
  /** Legacy alias for the local calendar day. Mutually exclusive with day keys. */
  readonly rolling24h?: true;
}

export interface CollectDiagnosticView {
  readonly level: 'info' | 'warn' | 'error';
  readonly code: string;
  readonly message: string;
}

export interface CollectRunView {
  readonly sourceId: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly status: string;
  readonly records: number;
  readonly diagnostics?: readonly CollectDiagnosticView[];
}

export type RefreshStatus = 'idle' | 'running' | 'ok' | 'error';

export interface LastRefreshView {
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly status: RefreshStatus;
}

export interface CollectionLane {
  readonly runs: readonly CollectRunView[];
  readonly lastRefresh?: LastRefreshView;
}

export interface SnapshotMetadata {
  readonly generatedAt: string;
  readonly range: { readonly from?: string; readonly to?: string };
  readonly rolling24h?: InstantWindow;
  readonly defaultRangeApplied: boolean;
}

export interface DashboardSnapshot {
  readonly localUsage: UsageSummary;
  readonly providerUsage: readonly StoredProviderUsageRecord[];
  readonly providerState: ProviderStateView;
  readonly billing: readonly StoredBillingRecord[];
  readonly collection: CollectionLane;
  readonly metadata: SnapshotMetadata;
  /** Host-generated historical valuation. Absent only on a legacy fixture that predates the lane. */
  readonly historicalValuation?: HistoricalValuationLane;
  /** Recorded session configuration only; never request-level effort attribution. */
  readonly reasoningConfig?: readonly {readonly model:string; readonly effort:string; readonly sessions:number}[];
}

export const SNAPSHOT_LANES = [
  'localUsage',
  'providerUsage',
  'providerState',
  'billing',
  'collection',
  'metadata',
  'historicalValuation',
] as const;
