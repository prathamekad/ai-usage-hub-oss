/**
 * Dashboard snapshot loader.
 *
 * Each lane is read independently. Local summarize() never sees provider usage,
 * quota, balance or billing rows.
 */

import type { DatabaseSync } from 'node:sqlite';
import { summarize } from '../storage/query.ts';
import type { ObservationFilter } from '../storage/query.ts';
import { loadProviderState } from '../storage/provider-query.ts';
import { loadBillingRecords } from '../storage/billing-query.ts';
import { loadProviderUsageRecords } from '../storage/provider-usage-query.ts';
import { defaultDashboardRange, localCalendarDay } from './range.ts';
import { SNAPSHOT_LANES } from './snapshot.ts';
import type { CollectDiagnosticView, CollectRunView, CollectionLane, DashboardSnapshot, DashboardSnapshotQuery } from './snapshot.ts';
import type { HistoricalValuationLane } from '../metrics/historical-valuation.ts';
import { emptyHistoricalLane, readHistoricalValuation } from '../metrics/historical-valuation.ts';

export { SNAPSHOT_LANES };
export type { DashboardSnapshot, DashboardSnapshotQuery, CollectionLane };

export interface LoadDashboardOptions {
  readonly now?: () => Date;
  readonly timeZone?: string;
  readonly applyDefaultRange?: boolean;
  readonly lastRefresh?: CollectionLane['lastRefresh'];
}

const parseDiagnostics = (raw: string | null): readonly CollectDiagnosticView[] | undefined => {
  if (!raw || raw === '[]') return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    const entries: CollectDiagnosticView[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const obj = item as Record<string, unknown>;
      const level = obj['level'] === 'info' || obj['level'] === 'warn' || obj['level'] === 'error' ? obj['level'] : 'info';
      const code = typeof obj['code'] === 'string' ? obj['code'] : 'diagnostic';
      const message = typeof obj['message'] === 'string' ? obj['message'] : '';
      if (message) entries.push({ level, code, message });
    }
    return entries.length > 0 ? entries : undefined;
  } catch {
    return undefined;
  }
};

const loadCollectRuns = (db: DatabaseSync): readonly CollectRunView[] => {
  const rows = db
    .prepare(
      `SELECT source_id AS sourceId, started_at AS startedAt, finished_at AS finishedAt, status, records, diagnostics
       FROM collect_runs
       ORDER BY id DESC
       LIMIT 128`,
    )
    .all() as Array<{
    sourceId: string;
    startedAt: string;
    finishedAt: string | null;
    status: string;
    records: number;
    diagnostics: string | null;
  }>;
  return rows.map((row) => {
    const parsed = parseDiagnostics(row.diagnostics);
    return {
      sourceId: row.sourceId,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      status: row.status,
      records: row.records,
      ...(parsed === undefined ? {} : { diagnostics: parsed }),
    };
  });
};

export const loadDashboardSnapshot = (
  db: DatabaseSync,
  query: DashboardSnapshotQuery = {},
  options: LoadDashboardOptions = {},
): DashboardSnapshot => {
  const applyDefaultRange = options.applyDefaultRange !== false;
  const now = options.now?.() ?? new Date();
  if (query.rolling24h === true && (query.from !== undefined || query.to !== undefined)) {
    throw new Error('Choose rolling 24 hours or calendar dates, not both.');
  }
  // Legacy `{ rolling24h: true }` is today's local calendar day. It resets at
  // local midnight and uses the same day-key query as 7D/30D/90D.
  const today = query.rolling24h === true ? localCalendarDay(now, options.timeZone) : undefined;
  const defaultRange = defaultDashboardRange(now, options.timeZone);
  const from = today?.from ?? query.from ?? (applyDefaultRange ? defaultRange.from : undefined);
  const to = today?.to ?? query.to ?? (applyDefaultRange ? defaultRange.to : undefined);
  const filter: ObservationFilter = {
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(query.agents === undefined ? {} : { agents: query.agents }),
  };
  const localUsage = summarize(db, filter, () => now.toISOString(), options.timeZone);
  const registry = readHistoricalValuation(db);
  // Historical pins bind UTC day identities, not local-day groupings or
  // individual session intervals. Current-reference estimates remain separate.
  const historicalValuation: HistoricalValuationLane = registry
    ? registry.project((localUsage.observations ?? []).map(row => ({
        sourceId: row.sourceId,
        model: row.model.state === 'known' ? row.model.value : null,
        date: row.date,
        tokens: row.tokens,
      })), now.toISOString())
    : emptyHistoricalLane(now.toISOString());
  return {
    localUsage,
    providerUsage: loadProviderUsageRecords(db),
    providerState: loadProviderState(db),
    billing: loadBillingRecords(db),
    collection: {
      runs: loadCollectRuns(db),
      ...(options.lastRefresh === undefined ? {} : { lastRefresh: options.lastRefresh }),
    },
    metadata: {
      generatedAt: now.toISOString(),
      range: {
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
      },
      defaultRangeApplied: today === undefined && applyDefaultRange && query.from === undefined && query.to === undefined,
    },
    historicalValuation,
  };
};
