/**
 * Orchestrates incremental local performance telemetry collection across
 * verified sources without breaking legacy collector slots or collect_runs.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { CollectorContext } from '../types.ts';
import { ensurePerformanceTables } from '../../storage/perf-store.ts';
import { syncAntigravityPerformance } from './antigravity-perf.ts';
import type { AdapterSyncReport } from './antigravity-perf.ts';
import { syncCodexPerformance } from './codex-perf.ts';
import { syncHermesPerformance } from './hermes-perf.ts';
import { syncT3CodePerformance } from './t3code-perf.ts';

export interface PerformanceSyncOptions {
  readonly context?: CollectorContext;
  readonly antigravityConversationsDir?: string;
  readonly codexSessionsDir?: string;
  readonly hermesDbPath?: string;
  readonly t3StateDbPath?: string;
  readonly forceRescan?: boolean;
}

export interface PerformanceSourceOutcome {
  readonly sourceId: AdapterSyncReport['sourceId'];
  readonly status: 'ok' | 'empty' | 'unavailable' | 'cached' | 'partial' | 'error';
  readonly failedInputs: number;
}
export interface PerformanceSyncSummary {
  readonly outcomes: readonly PerformanceSourceOutcome[];
  readonly reports: readonly AdapterSyncReport[];
  readonly totalInserted: number;
  readonly totalUpdated: number;
  readonly elapsedMs: number;
}

export const runPerformanceSync = (
  db: DatabaseSync,
  options: PerformanceSyncOptions = {},
): PerformanceSyncSummary => {
  const started = performance.now();
  ensurePerformanceTables(db);
  const ctx = options.context;

  const base = {
    ...(ctx?.home === undefined ? {} : { home: ctx.home }),
    ...(ctx?.timeZone === undefined ? {} : { timeZone: ctx.timeZone }),
    ...(options.forceRescan === undefined ? {} : { forceRescan: options.forceRescan }),
  };

  const reports: AdapterSyncReport[] = [];
  const outcomes: PerformanceSourceOutcome[] = [];
  const safeRun = (sourceId: AdapterSyncReport['sourceId'], fn: () => AdapterSyncReport): void => {
    try {
      const report = fn();
      reports.push(report);
      const failedInputs = report.failedInputs ?? 0;
      const status = failedInputs > 0
        ? (report.filesScanned > failedInputs || report.filesSkipped > 0 ? 'partial' : 'error')
        : report.filesScanned > 0 ? (report.eventsParsed > 0 ? 'ok' : 'empty')
        : report.filesSkipped > 0 ? 'cached' : 'unavailable';
      outcomes.push({sourceId,status,failedInputs});
    } catch {
      // Never leak exceptions, filesystem paths or source contents.
      outcomes.push({sourceId,status:'error',failedInputs:1});
    }
  };

  safeRun('antigravity-perf', () =>
    syncAntigravityPerformance(db, {
      ...base,
      ...(options.antigravityConversationsDir === undefined ? {} : { conversationsDir: options.antigravityConversationsDir }),
    }),
  );
  safeRun('codex-perf', () =>
    syncCodexPerformance(db, {
      ...base,
      ...(options.codexSessionsDir === undefined ? {} : { sessionsDir: options.codexSessionsDir }),
    }),
  );
  safeRun('hermes-perf', () =>
    syncHermesPerformance(db, {
      ...base,
      ...(options.hermesDbPath === undefined ? {} : { hermesDbPath: options.hermesDbPath }),
    }),
  );
  safeRun('t3code-perf', () =>
    syncT3CodePerformance(db, {
      ...base,
      ...(options.t3StateDbPath === undefined ? {} : { stateDbPath: options.t3StateDbPath }),
    }),
  );

  return {
    reports,
    outcomes,
    totalInserted: reports.reduce((s, r) => s + r.inserted, 0),
    totalUpdated: reports.reduce((s, r) => s + r.updated, 0),
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
};
