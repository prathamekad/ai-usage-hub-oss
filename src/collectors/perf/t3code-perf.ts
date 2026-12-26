/**
 * Incremental T3 Code statev2.sqlite turn latency adapter (read-only).
 *
 * Reads ONLY turn boundaries (`turn_id`, `thread_id`, `state`, `started_at`,
 * `completed_at`, model if present) when `~/.t3/userdata/statev2.sqlite` is
 * present. Leaves TTFT and streaming TPS explicitly NULL (`Unavailable`).
 */

import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  finitePositiveMs,
  formatPerfPeriodKey,
  inferPerfProvider,
  opaqueHash,
  watermarkKey,
} from './common.ts';
import type { AdapterSyncReport } from './antigravity-perf.ts';
import type { PerformanceEventInput } from '../../storage/perf-store.ts';
import { getPerfWatermark, ingestPerformanceEvents, setPerfWatermark } from '../../storage/perf-store.ts';

export interface T3CodePerfOptions {
  readonly stateDbPath?: string;
  readonly home?: string;
  readonly timeZone?: string;
  readonly forceRescan?: boolean;
}

const parseStampMs = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
};

export const syncT3CodePerformance = (db: DatabaseSync, options: T3CodePerfOptions = {}): AdapterSyncReport => {
  const baseHome = options.home ?? homedir();
  const candidate = options.stateDbPath ?? path.join(baseHome, '.t3', 'userdata', 'statev2.sqlite');
  if (!existsSync(candidate)) {
    return { sourceId: 't3code-perf', filesScanned: 0, filesSkipped: 0, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
  }

  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(candidate);
    if (!stat.isFile()) {
      return { sourceId: 't3code-perf', failedInputs: 1, filesScanned: 0, filesSkipped: 0, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
    }
  } catch {
    return { sourceId: 't3code-perf', failedInputs: 1, filesScanned: 0, filesSkipped: 0, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
  }

  const cursorKey = watermarkKey('t3code-perf', candidate);
  if (!options.forceRescan) {
    const wm = getPerfWatermark(db, cursorKey);
    if (wm && Math.abs(wm.mtimeMs - stat.mtimeMs) < 1 && wm.sizeBytes === stat.size) {
      return { sourceId: 't3code-perf', filesScanned: 0, filesSkipped: 1, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
    }
  }

  const events: PerformanceEventInput[] = [];
  let srcDb: DatabaseSync | undefined;
  try {
    srcDb = new DatabaseSync(candidate, { readOnly: true });
    const tableExists = srcDb
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'projection_turns'")
      .get() as { ok?: number } | undefined;
    if (tableExists?.ok !== 1) {
      return { sourceId: 't3code-perf', filesScanned: 1, filesSkipped: 0, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
    }

    const cols = new Set(
      (srcDb.prepare('PRAGMA table_info(projection_turns)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    const hasModel = cols.has('model');
    const rows = srcDb
      .prepare(
        `SELECT turn_id, thread_id, started_at, completed_at${hasModel ? ', model' : ''} FROM projection_turns`,
      )
      .all() as Array<Record<string, unknown>>;

    for (const row of rows) {
      const turnId = String(row['turn_id'] ?? '');
      const threadId = String(row['thread_id'] ?? 'unknown');
      const startMs = parseStampMs(row['started_at']);
      const endMs = parseStampMs(row['completed_at']);
      if (!turnId || startMs === undefined || endMs === undefined) continue;
      const e2eLatencyMs = finitePositiveMs(endMs - startMs);
      if (e2eLatencyMs === null) continue;
      const model = typeof row['model'] === 'string' && row['model'].trim() ? row['model'].trim() : null;
      events.push({
        sourceId: 't3code-perf',
        agent: 't3code',
        provider: inferPerfProvider(model, null),
        account: null,
        projectId: null,
        sessionKey: opaqueHash(threadId, 16),
        eventSeq: `turn:${opaqueHash(turnId, 12)}`,
        model,
        reasoningEffort: null,
        periodKey: formatPerfPeriodKey(endMs, options.timeZone),
        startedAt: new Date(Math.round(startMs)).toISOString(),
        completedAt: new Date(Math.round(endMs)).toISOString(),
        measurementKind: 'turn_completion',
        ttftMs: null,
        reasoningDurationMs: null,
        generationDurationMs: null,
        e2eLatencyMs,
        visibleOutputTokens: null,
        reasoningTokens: null,
        inputTokens: null,
        cacheReadTokens: null,
        contextUsedTokens: null,
        contextWindowTokens: null,
        compactedCount: null,
        apiCallCount: 1,
        provenance: 'local_sqlite',
        confidence: 'medium',
        attribution: { parserId: 't3code-turn', parserVersion: '1.0.0', evidenceClass: null, role: null },
      });
    }
  } catch {
    return { sourceId: 't3code-perf', failedInputs: 1, filesScanned: 1, filesSkipped: 0, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
  } finally {
    srcDb?.close();
  }

  const res = ingestPerformanceEvents(db, events);
  setPerfWatermark(db, {
    cursorKey,
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
    lastSeq: String(events.length),
  });

  return {
    sourceId: 't3code-perf',
    filesScanned: 1,
    filesSkipped: 0,
    eventsParsed: events.length,
    inserted: res.inserted,
    updated: res.updated,
    unchanged: res.unchanged,
    conflicts: res.conflicts,
  };
};
