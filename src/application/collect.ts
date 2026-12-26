/**
 * Collection orchestration shared by CLI and desktop.
 *
 * This is the only production collection implementation. It ingests each
 * collector class into its own store and never formats console output.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { CollectorRegistry } from '../collectors/registry.ts';
import type {
  BalanceCollector,
  BillingCollector,
  CollectResult,
  CollectorContext,
  Diagnostic,
  HistoryCollector,
  ProviderUsageCollector,
  QuotaCollector,
} from '../collectors/types.ts';
import { ingestRecords, recordCollectRun, snapshotPruneOptions, upsertSource } from '../storage/ingest.ts';
import type { IngestSummary } from '../storage/ingest.ts';
import { ingestQuotaSnapshots, ingestBalanceSnapshots } from '../storage/provider-ingest.ts';
import { ingestBillingRecords } from '../storage/billing-ingest.ts';
import { ingestProviderUsageRecords } from '../storage/provider-usage-ingest.ts';
import { summarize } from '../storage/query.ts';
import type { UsageSummary } from '../storage/query.ts';
import { loadProviderState } from '../storage/provider-query.ts';
import type { ProviderStateView } from '../storage/provider-query.ts';
import { loadBillingRecords } from '../storage/billing-query.ts';
import type { StoredBillingRecord } from '../storage/billing-rows.ts';
import { loadProviderUsageRecords } from '../storage/provider-usage-query.ts';
import type { StoredProviderUsageRecord } from '../storage/provider-usage-rows.ts';
import { runPerformanceSync } from '../collectors/perf/sync.ts';

const PERF_ENABLED_HISTORY_SOURCES = new Set([
  'ccusage',
  'hermes-statedb',
  't3code-antigravity',
  't3code-grok-usage',
  'antigravity-native',
]);

export interface CollectorRunReport {
  readonly collector: string;
  readonly status: string;
  readonly records: number;
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly deleted: number;
}

export interface CollectorDiagnostics {
  readonly collector: string;
  readonly entries: readonly Diagnostic[];
}

export interface CollectionResult {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly report: readonly CollectorRunReport[];
  readonly diagnostics: readonly CollectorDiagnostics[];
  readonly summary: UsageSummary;
  readonly providerState: ProviderStateView;
  readonly billing: readonly StoredBillingRecord[];
  readonly providerUsage: readonly StoredProviderUsageRecord[];
}

export interface RunCollectionOptions {
  readonly db: DatabaseSync;
  readonly registry: CollectorRegistry;
  readonly context: CollectorContext;
  readonly now?: () => Date;
  readonly performanceFixtures?: {
    readonly antigravityConversationsDir?: string;
    readonly codexSessionsDir?: string;
    readonly hermesDbPath?: string;
    readonly t3StateDbPath?: string;
  };
}

const emptyIngest = (): IngestSummary => ({ inserted: 0, updated: 0, unchanged: 0, deleted: 0, byAgent: {} });

type Clock = () => Date;

/** Run-level start shared by every collector row written by one collection run. */
interface RunStart {
  readonly at: Date;
  readonly iso: string;
}

const beginRun = (clock: Clock): RunStart => {
  const at = clock();
  return { at, iso: at.toISOString() };
};

/**
 * Completion stamp for one collector, read from the clock when that collector is
 * recorded. A collector can never finish before the shared run start, so a clock
 * that moves backwards still yields `finishedAt >= startedAt`.
 */
const completionStamp = (start: RunStart, clock: Clock): string => {
  const completed = clock();
  return completed.getTime() < start.at.getTime() ? start.iso : completed.toISOString();
};

const toReport = (
  collector: string,
  status: string,
  records: number,
  ingest: { inserted: number; updated: number; unchanged: number; deleted?: number },
): CollectorRunReport => ({
  collector,
  status,
  records,
  inserted: ingest.inserted,
  updated: ingest.updated,
  unchanged: ingest.unchanged,
  deleted: ingest.deleted ?? 0,
});

const runHistory = async (
  db: DatabaseSync,
  collector: HistoryCollector,
  context: CollectorContext,
  start: RunStart,
  clock: Clock,
): Promise<{ report: CollectorRunReport; diagnostics: CollectorDiagnostics }> => {
  const result = await collector.collect(context);
  upsertSource(db, {
    id: collector.id,
    kind: 'local_history',
    collectorVersion: collector.version,
    ...(collector.upstreamVersion === undefined ? {} : { upstreamVersion: collector.upstreamVersion }),
    detail: collector.description,
  });
  // Codex can replace an unknown-model bucket with several measured model keys.
  // A partial scan cannot prune the old bucket, so publish only a complete replay.
  const deferCodex = collector.id === 'codex-usage' && result.status === 'partial';
  const ingest =
    result.data.length > 0 && !deferCodex
      ? ingestRecords(db, result.data, {
          preserveLargerTotals: result.status === 'partial',
          pruneMissing: snapshotPruneOptions(result.status, result.data),
        })
      : emptyIngest();
  const entries: Diagnostic[] = [...result.diagnostics];
  if (ingest.rejectedRegressions) entries.push({
    level: 'warn', code: 'usage_regression_preserved',
    message: String(ingest.rejectedRegressions) + ' incoming observations would regress known token components; prior records retained.',
  });
  recordCollectRun(db, {
    sourceId: collector.id,
    startedAt: start.iso,
    finishedAt: completionStamp(start, clock),
    status: result.status,
    records: result.data.length,
    diagnostics: entries,
  });
  return {
    report: toReport(collector.id, result.status, result.data.length, ingest),
    diagnostics: { collector: collector.id, entries },
  };
};

const runQuota = async (
  db: DatabaseSync,
  collector: QuotaCollector,
  context: CollectorContext,
  start: RunStart,
  clock: Clock,
): Promise<{ report: CollectorRunReport; diagnostics: CollectorDiagnostics }> => {
  const result = await collector.collect(context);
  upsertSource(db, {
    id: collector.id,
    kind: 'quota',
    collectorVersion: collector.version,
    detail: collector.description,
  });
  const ingest = result.data.length > 0 ? ingestQuotaSnapshots(db, result.data) : { inserted: 0, updated: 0, unchanged: 0 };
  recordCollectRun(db, {
    sourceId: collector.id,
    startedAt: start.iso,
    finishedAt: completionStamp(start, clock),
    status: result.status,
    records: result.data.length,
    diagnostics: result.diagnostics,
  });
  return {
    report: toReport(collector.id, result.status, result.data.length, ingest),
    diagnostics: { collector: collector.id, entries: result.diagnostics },
  };
};

const runBalance = async (
  db: DatabaseSync,
  collector: BalanceCollector,
  context: CollectorContext,
  start: RunStart,
  clock: Clock,
): Promise<{ report: CollectorRunReport; diagnostics: CollectorDiagnostics }> => {
  const result = await collector.collect(context);
  upsertSource(db, {
    id: collector.id,
    kind: 'balance',
    collectorVersion: collector.version,
    detail: collector.description,
  });
  const ingest = result.data.length > 0 ? ingestBalanceSnapshots(db, result.data) : { inserted: 0, updated: 0, unchanged: 0 };
  recordCollectRun(db, {
    sourceId: collector.id,
    startedAt: start.iso,
    finishedAt: completionStamp(start, clock),
    status: result.status,
    records: result.data.length,
    diagnostics: result.diagnostics,
  });
  return {
    report: toReport(collector.id, result.status, result.data.length, ingest),
    diagnostics: { collector: collector.id, entries: result.diagnostics },
  };
};

const runBilling = async (
  db: DatabaseSync,
  collector: BillingCollector,
  context: CollectorContext,
  start: RunStart,
  clock: Clock,
): Promise<{ report: CollectorRunReport; diagnostics: CollectorDiagnostics }> => {
  const result = await collector.collect(context);
  upsertSource(db, {
    id: collector.id,
    kind: 'billing',
    collectorVersion: collector.version,
    detail: collector.description,
  });
  const ingest = result.data.length > 0 ? ingestBillingRecords(db, result.data) : { inserted: 0, updated: 0, unchanged: 0 };
  recordCollectRun(db, {
    sourceId: collector.id,
    startedAt: start.iso,
    finishedAt: completionStamp(start, clock),
    status: result.status,
    records: result.data.length,
    diagnostics: result.diagnostics,
  });
  return {
    report: toReport(collector.id, result.status, result.data.length, ingest),
    diagnostics: { collector: collector.id, entries: result.diagnostics },
  };
};

const runProviderUsage = async (
  db: DatabaseSync,
  collector: ProviderUsageCollector,
  context: CollectorContext,
  start: RunStart,
  clock: Clock,
): Promise<{ report: CollectorRunReport; diagnostics: CollectorDiagnostics }> => {
  const result = await collector.collect(context);
  upsertSource(db, {
    id: collector.id,
    kind: 'provider_usage',
    collectorVersion: collector.version,
    detail: collector.description,
  });
  const ingest = result.data.length > 0 ? ingestProviderUsageRecords(db, result.data) : { inserted: 0, updated: 0, unchanged: 0 };
  recordCollectRun(db, {
    sourceId: collector.id,
    startedAt: start.iso,
    finishedAt: completionStamp(start, clock),
    status: result.status,
    records: result.data.length,
    diagnostics: result.diagnostics,
  });
  return {
    report: toReport(collector.id, result.status, result.data.length, ingest),
    diagnostics: { collector: collector.id, entries: result.diagnostics },
  };
};

export const runCollection = async (options: RunCollectionOptions): Promise<CollectionResult> => {
  const clock: Clock = options.now ?? (() => new Date());
  const start = beginRun(clock);
  const report: CollectorRunReport[] = [];
  const diagnostics: CollectorDiagnostics[] = [];
  const historyContext: CollectorContext = {
    ...(options.context.timeZone === undefined ? {} : { timeZone: options.context.timeZone }),
    ...(options.context.projectAliases === undefined ? {} : { projectAliases: options.context.projectAliases }),
    ...(options.context.runCommand === undefined ? {} : { runCommand: options.context.runCommand }),
    ...(options.context.home === undefined ? {} : { home: options.context.home }),
  };

  for (const collector of options.registry.history()) {
    const outcome = await runHistory(options.db, collector, historyContext, start, clock);
    report.push(outcome.report);
    diagnostics.push(outcome.diagnostics);
  }
  if (
    options.registry.history().some((collector) => PERF_ENABLED_HISTORY_SOURCES.has(collector.id)) ||
    historyContext.home !== undefined
  ) {
    const perf = runPerformanceSync(options.db, {
      context: historyContext,
      ...(options.performanceFixtures?.antigravityConversationsDir === undefined ? {} : { antigravityConversationsDir: options.performanceFixtures.antigravityConversationsDir }),
      ...(options.performanceFixtures?.codexSessionsDir === undefined ? {} : { codexSessionsDir: options.performanceFixtures.codexSessionsDir }),
      ...(options.performanceFixtures?.hermesDbPath === undefined ? {} : { hermesDbPath: options.performanceFixtures.hermesDbPath }),
      ...(options.performanceFixtures?.t3StateDbPath === undefined ? {} : { t3StateDbPath: options.performanceFixtures.t3StateDbPath }),
    });
    // An absent home must not turn an implicit operator-home scan into a registered
    // collector report. Explicit home is the AC-010 admission boundary.
    if (historyContext.home !== undefined) {
    for (const outcome of perf.outcomes) {
      // Preserve compatibility for never-observed absent optional adapters.
      // Once observed, record every subsequent outcome, including recovery.
      const knownSource = options.db.prepare('SELECT 1 FROM collect_runs WHERE source_id=? LIMIT 1').get(outcome.sourceId);
      if (outcome.status === 'unavailable' && !knownSource) continue;
      const measured = perf.reports.find(r => r.sourceId === outcome.sourceId);
      const entries: Diagnostic[] = outcome.status === 'error' || outcome.status === 'partial' ? [{
        level: outcome.status === 'error' ? 'error' : 'warn',
        code: 'perf_source_incomplete',
        message: 'Performance source incomplete; ' + outcome.failedInputs + ' failed input(s) or adapter failures. Previous observations may remain available.',
      }] : [];
      upsertSource(options.db, {id:outcome.sourceId,kind:'local_history',detail:'Local performance telemetry'});
      recordCollectRun(options.db, {sourceId:outcome.sourceId,startedAt:start.iso,finishedAt:completionStamp(start,clock),
        status:outcome.status,records:measured?.eventsParsed ?? 0,diagnostics:entries});
      report.push(toReport(outcome.sourceId,outcome.status,measured?.eventsParsed ?? 0,measured ?? emptyIngest()));
      diagnostics.push({collector:outcome.sourceId,entries});
    }
    } else {
      for (const outcome of perf.outcomes) {
        if (outcome.status !== 'error' && outcome.status !== 'partial') continue;
        diagnostics.push({collector: outcome.sourceId, entries: [{
          level: outcome.status === 'error' ? 'error' : 'warn',
          code: 'perf_source_incomplete',
          message: 'Performance source incomplete; ' + outcome.failedInputs + ' failed input(s) or adapter failures. Previous observations may remain available.',
        }]});
      }
    }
  }
  for (const collector of options.registry.quota()) {
    const outcome = await runQuota(options.db, collector, options.context, start, clock);
    report.push(outcome.report);
    diagnostics.push(outcome.diagnostics);
  }
  for (const collector of options.registry.balance()) {
    const outcome = await runBalance(options.db, collector, options.context, start, clock);
    report.push(outcome.report);
    diagnostics.push(outcome.diagnostics);
  }
  for (const collector of options.registry.billing()) {
    const outcome = await runBilling(options.db, collector, options.context, start, clock);
    report.push(outcome.report);
    diagnostics.push(outcome.diagnostics);
  }
  for (const collector of options.registry.providerUsage()) {
    const outcome = await runProviderUsage(options.db, collector, options.context, start, clock);
    report.push(outcome.report);
    diagnostics.push(outcome.diagnostics);
  }

  const finishedAt = completionStamp(start, clock);
  return {
    startedAt: start.iso,
    finishedAt,
    report,
    diagnostics,
    summary: summarize(options.db),
    providerState: loadProviderState(options.db),
    billing: loadBillingRecords(options.db),
    providerUsage: loadProviderUsageRecords(options.db),
  };
};

/** Kept so callers can name CollectResult without importing collectors in UI layers. */
export type { CollectResult };
