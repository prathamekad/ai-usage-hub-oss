/**
 * Incremental Hermes state.db turn-latency & compaction adapter (read-only).
 *
 * Inspects ONLY non-content metadata (`sessions` and `messages` roles/timestamps/
 * compacted flags) from Hermes's SQLite store. Records end-to-end turn
 * completion intervals (`(user|tool) -> assistant`) and compaction telemetry,
 * while leaving TTFT and Output TPS explicitly NULL (`Unavailable`) because
 * Hermes does not store streaming chunk timestamps.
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

export interface HermesPerfOptions {
  readonly hermesDbPath?: string;
  readonly home?: string;
  readonly timeZone?: string;
  readonly forceRescan?: boolean;
}

const resolveHermesDbPaths = (options: HermesPerfOptions): string[] => {
  if (options.hermesDbPath) {
    return existsSync(options.hermesDbPath) ? [options.hermesDbPath] : [];
  }
  const hostHome = homedir();
  const scopedToCustomHome =
    options.home !== undefined && path.resolve(options.home) !== path.resolve(hostHome);
  const candidates: string[] = [];
  if (scopedToCustomHome) {
    candidates.push(path.join(options.home!, '.hermes', 'state.db'));
  } else {
    if (process.env['HERMES_HOME']) {
      for (const dir of process.env['HERMES_HOME'].split(',')) {
        const d = dir.trim();
        if (d) candidates.push(path.join(d, 'state.db'));
      }
    }
    if (process.platform === 'win32') {
      const localAppData = process.env['LOCALAPPDATA'] ?? path.join(hostHome, 'AppData', 'Local');
      candidates.push(path.join(localAppData, 'hermes', 'state.db'));
    }
    candidates.push(path.join(hostHome, '.hermes', 'state.db'));
  }
  const unique = [...new Set(candidates.map((c) => path.resolve(c)))];
  return unique.filter((p) => existsSync(p));
};

export const syncHermesPerformance = (db: DatabaseSync, options: HermesPerfOptions = {}): AdapterSyncReport => {
  const paths = resolveHermesDbPaths(options);
  if (paths.length === 0) {
    return { sourceId: 'hermes-perf', filesScanned: 0, filesSkipped: 0, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
  }

  let filesScanned = 0;
  let filesSkipped = 0;
  let failedInputs = 0;
  let eventsParsed = 0;
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let conflicts = 0;

  for (const dbPath of paths) {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(dbPath);
      if (!stat.isFile()) { failedInputs++; continue; }
    } catch {
      failedInputs++;
      continue;
    }

    const cursorKey = watermarkKey('hermes-perf', dbPath);
    // SQLite may append committed turns without changing the main file.
    // WAL metadata can also lag while a writer holds the file on Windows.
    if (!options.forceRescan && !existsSync(`${dbPath}-wal`)) {
      const wm = getPerfWatermark(db, cursorKey);
      if (wm && Math.abs(wm.mtimeMs - stat.mtimeMs) < 1 && wm.sizeBytes === stat.size) {
        filesSkipped += 1;
        continue;
      }
    }

    filesScanned += 1;
    const events: PerformanceEventInput[] = [];
    let maxMsgId = 0;

    let srcDb: DatabaseSync | undefined;
    try {
      srcDb = new DatabaseSync(dbPath, { readOnly: true });
      const sessCols = new Set(
        (srcDb.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name),
      );
      const hasProfile = sessCols.has('profile_name');
      const hasBilling = sessCols.has('billing_provider');
      const hasApiCalls = sessCols.has('api_call_count');

      const sessionRows = srcDb
        .prepare(
          `SELECT id, model, started_at, ended_at
           ${hasProfile ? ', profile_name' : ''}
           ${hasBilling ? ', billing_provider' : ''}
           ${hasApiCalls ? ', api_call_count' : ''}
           FROM sessions`,
        )
        .all() as Array<Record<string, unknown>>;

      const sessMeta = new Map<
        string,
        {
          sessionKey: string;
          model: string | null;
          provider: string | null;
          account: string | null;
          apiCalls: number | null;
          startedSec: number | null;
          compactedCount: number;
          emittedTurn: boolean;
        }
      >();
      for (const s of sessionRows) {
        const id = typeof s['id'] === 'string' ? s['id'] : String(s['id'] ?? '');
        if (!id) continue;
        const model = typeof s['model'] === 'string' && s['model'].trim() ? s['model'].trim() : null;
        const billProv = typeof s['billing_provider'] === 'string' ? s['billing_provider'].trim() : null;
        const profile = typeof s['profile_name'] === 'string' && s['profile_name'].trim() ? s['profile_name'].trim() : null;
        const apiCalls = typeof s['api_call_count'] === 'number' && s['api_call_count'] > 0 ? s['api_call_count'] : null;
        const startedSec = typeof s['started_at'] === 'number' ? s['started_at'] : null;
        sessMeta.set(id, {
          sessionKey: opaqueHash(id, 16),
          model,
          provider: inferPerfProvider(model, billProv),
          account: profile,
          apiCalls,
          startedSec,
          compactedCount: 0,
          emittedTurn: false,
        });
      }

      const msgRows = srcDb
        .prepare('SELECT id, session_id, role, timestamp, compacted FROM messages ORDER BY session_id, id')
        .all() as Array<{
        id: number;
        session_id: string;
        role: string;
        timestamp: number | null;
        compacted: number | null;
      }>;

      for (const m of msgRows) {
        if (m.compacted === 1) {
          const meta = sessMeta.get(m.session_id);
          if (meta) meta.compactedCount += 1;
        }
      }

      let prevSession = '';
      let prevRole = '';
      let prevTs = 0;

      for (const m of msgRows) {
        maxMsgId = Math.max(maxMsgId, m.id);
        if (m.timestamp === null || !Number.isFinite(m.timestamp)) {
          prevSession = m.session_id;
          prevRole = m.role;
          prevTs = 0;
          continue;
        }
        if (m.session_id === prevSession && m.role === 'assistant' && (prevRole === 'user' || prevRole === 'tool') && prevTs > 0) {
          const dtMs = finitePositiveMs((m.timestamp - prevTs) * 1000);
          if (dtMs !== null) {
            const meta = sessMeta.get(m.session_id);
            const firstTurnForSession = meta ? !meta.emittedTurn : false;
            if (meta) meta.emittedTurn = true;
            const completedMs = m.timestamp * 1000;
            const startedMs = prevTs * 1000;
            events.push({
              sourceId: 'hermes-perf',
              agent: 'hermes',
              provider: meta?.provider ?? null,
              account: meta?.account ?? null,
              projectId: null,
              sessionKey: meta?.sessionKey ?? opaqueHash(m.session_id, 16),
              eventSeq: `msg:${m.id}`,
              model: meta?.model ?? null,
              reasoningEffort: null,
              periodKey: formatPerfPeriodKey(completedMs, options.timeZone),
              startedAt: new Date(Math.round(startedMs)).toISOString(),
              completedAt: new Date(Math.round(completedMs)).toISOString(),
              measurementKind: 'turn_completion',
              ttftMs: null,
              reasoningDurationMs: null,
              generationDurationMs: null,
              e2eLatencyMs: dtMs,
              visibleOutputTokens: null,
              reasoningTokens: null,
              inputTokens: null,
              cacheReadTokens: null,
              contextUsedTokens: null,
              contextWindowTokens: null,
              compactedCount: firstTurnForSession && meta && meta.compactedCount > 0 ? meta.compactedCount : null,
              apiCallCount: firstTurnForSession && meta ? meta.apiCalls : null,
              provenance: 'local_sqlite',
              confidence: 'medium',
              attribution: { parserId: 'hermes-turn', parserVersion: '1.0.0', evidenceClass: null, role: null },
            });
          }
        }
        prevSession = m.session_id;
        prevRole = m.role;
        prevTs = m.timestamp;
      }

      // Preserve compaction/api_call telemetry for sessions that had compactions without valid timestamp pairs
      for (const [sid, meta] of sessMeta.entries()) {
        if (!meta.emittedTurn && (meta.compactedCount > 0 || (meta.apiCalls ?? 0) > 0) && meta.startedSec) {
          events.push({
            sourceId: 'hermes-perf',
            agent: 'hermes',
            provider: meta.provider,
            account: meta.account,
            projectId: null,
            sessionKey: meta.sessionKey,
            eventSeq: `sess:${opaqueHash(sid, 12)}`,
            model: meta.model,
            reasoningEffort: null,
            periodKey: formatPerfPeriodKey(meta.startedSec * 1000, options.timeZone),
            startedAt: new Date(Math.round(meta.startedSec * 1000)).toISOString(),
            completedAt: null,
            measurementKind: 'turn_completion',
            ttftMs: null,
            reasoningDurationMs: null,
            generationDurationMs: null,
            e2eLatencyMs: null,
            visibleOutputTokens: null,
            reasoningTokens: null,
            inputTokens: null,
            cacheReadTokens: null,
            contextUsedTokens: null,
            contextWindowTokens: null,
            compactedCount: meta.compactedCount > 0 ? meta.compactedCount : null,
            apiCallCount: meta.apiCalls,
            provenance: 'local_sqlite',
            confidence: 'medium',
            attribution: { parserId: 'hermes-turn', parserVersion: '1.0.0', evidenceClass: null, role: null },
          });
        }
      }
    } catch {
      failedInputs++;
      continue;
    } finally {
      srcDb?.close();
    }

    eventsParsed += events.length;
    if (events.length > 0) {
      const res = ingestPerformanceEvents(db, events);
      inserted += res.inserted;
      updated += res.updated;
      unchanged += res.unchanged;
      conflicts += res.conflicts;
    }
    setPerfWatermark(db, {
      cursorKey,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      lastSeq: String(maxMsgId),
    });
  }

  return {
    sourceId: 'hermes-perf',
    filesScanned,
    filesSkipped,
    failedInputs,
    eventsParsed,
    inserted,
    updated,
    unchanged,
    conflicts,
  };
};
