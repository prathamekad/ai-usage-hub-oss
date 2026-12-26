/**
 * Incremental Codex CLI session JSONL performance adapter (read-only).
 *
 * Parses strictly non-content metadata events (`session_meta`, `turn_context`,
 * `task_started`, `item_completed` timings, `token_usage_record`, `token_count`,
 * `task_complete`) from `~/.codex/sessions/<yyyy>/<mm>/<dd>/*.jsonl`.
 * Reconstructs clean per-API-response segments inside each turn so tool
 * execution spans never inflate model generation latency or throughput.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  MIN_STREAM_DURATION_MS,
  finitePositiveMs,
  formatPerfPeriodKey,
  inferPerfProvider,
  opaqueHash,
  roundMs,
  watermarkKey,
} from './common.ts';
import type { AdapterSyncReport } from './antigravity-perf.ts';
import type { PerformanceEventInput } from '../../storage/perf-store.ts';
import { getPerfWatermark, ingestPerformanceEvents, setPerfWatermark } from '../../storage/perf-store.ts';
import type { UsageRecord } from '../../domain/records.ts';
import type { CollectorContext, HistoryCollector } from '../types.ts';
import { collectResult, diagnostic } from '../types.ts';
import { CODEX_USAGE_ID, compatibleCodexCopies, normalizeCodexUsage, parseCodexRolloutUsage } from './codex-usage.ts';
import type { CodexRolloutUsage } from './codex-usage.ts';

const MAX_HISTORY_FILE_BYTES = 64 * 1024 * 1024; // Live source-fs enforces this at content open too.
const MAX_HISTORY_SCAN_BYTES = 512 * 1024 * 1024;
const MAX_HISTORY_FILES = 4096;
const MAX_HISTORY_ENTRIES = 32768;
const MAX_HISTORY_EVENTS = 100_000;

export class CodexUsageCollector implements HistoryCollector {
  readonly kind = 'history' as const;
  readonly id = CODEX_USAGE_ID;
  readonly version = '2.0.0';
  readonly description = 'Codex rollout measured token usage.';

  readonly sessionsDir: string;
  readonly archiveDir: string | undefined;
  constructor(sessionsDir: string, archiveDir?: string) {
    this.sessionsDir = sessionsDir;
    this.archiveDir = archiveDir;
  }

  async collect(context: CollectorContext) {
    const limited = () => collectResult<UsageRecord>('error', [], [diagnostic('error', 'codex_usage_scan_limit',
      'Codex history exceeded its scan bounds; previous observations retained.')]);
    const roots = [this.sessionsDir, this.archiveDir].filter((dir): dir is string => dir !== undefined);
    if (!roots.every(dir => path.isAbsolute(dir)) || !roots.some(dir => existsSync(dir))) return collectResult<UsageRecord>('unavailable');
    let incomplete = false;
    let files: string[];
    try {
      const failed = () => { incomplete = true; };
      files = walkJsonlFiles(this.sessionsDir, failed, 'sessions');
      if (this.archiveDir !== undefined) files.push(...walkJsonlFiles(this.archiveDir, failed, 'archive'));
      if (files.length > MAX_HISTORY_FILES) return limited();
    }
    catch { return limited(); }
    const home = context.home ?? homedir();
    const rollouts = new Map<string, CodexRolloutUsage>();
    let bytes = 0;
    let events = 0;
    for (const file of files) {
      try {
        const stat = statSync(file);
        if (!stat.isFile() || stat.size > MAX_HISTORY_FILE_BYTES) { incomplete = true; continue; }
        if (stat.size > MAX_HISTORY_SCAN_BYTES - bytes) return limited();
        bytes += stat.size; // Reserve the observed byte budget even if the read fails.
        const text = readFileSync(file, 'utf8');
        bytes += Math.max(0, Buffer.byteLength(text) - stat.size);
        if (bytes > MAX_HISTORY_SCAN_BYTES) return limited();
        const rollout = parseCodexRolloutUsage(text, home, MAX_HISTORY_EVENTS - events);
        if (rollout.limited) return limited();
        events += rollout.rows.length;
        incomplete ||= rollout.incomplete;
        const existing = rollout.id === null ? undefined : rollouts.get(rollout.id);
        if (rollout.conflict || (existing && !compatibleCodexCopies(existing, rollout))) {
          return collectResult<UsageRecord>('error', [], [diagnostic('error', 'codex_usage_duplicate_conflict',
            'Conflicting Codex rollout copies; previous observations retained.')]);
        }
        // A longer copy can add only a turn completion, not another counter.
        if (rollout.id !== null && (!existing || existing.rows.length < rollout.rows.length ||
            (existing.rows.length === rollout.rows.length && existing.turnBounds.size < rollout.turnBounds.size))) {
          rollouts.set(rollout.id, rollout);
        }
      } catch { incomplete = true; }
    }
    try {
      const records = normalizeCodexUsage(rollouts.values(), context.timeZone);
      return collectResult<UsageRecord>(incomplete ? 'partial' : records.length ? 'ok' : 'empty', records,
        incomplete ? [diagnostic('warn', 'codex_usage_incomplete', 'Some Codex usage could not be safely attributed or read.')] : []);
    } catch {
      return collectResult<UsageRecord>('error', [], [diagnostic('error', 'codex_usage_normalization_failed',
        'Codex usage could not be normalized; previous observations retained.')]);
    }
  }
}

export interface CodexPerfOptions {
  readonly sessionsDir?: string;
  readonly home?: string;
  readonly timeZone?: string;
  readonly forceRescan?: boolean;
}

const walkJsonlFiles = (rootDir: string, onFailure: () => void, history: false | 'sessions' | 'archive' = false): string[] => {
  const results: string[] = [];
  if (!existsSync(rootDir)) return results;
  const stack = [{ dir: rootDir, depth: 0 }];
  const dates = [/^\d{4}$/u, /^(?:0[1-9]|1[0-2])$/u, /^(?:0[1-9]|[12]\d|3[01])$/u];
  let visited = 0;
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      onFailure();
      continue;
    }
    if (history && (visited += entries.length) > MAX_HISTORY_ENTRIES) throw new Error('Codex directory budget exceeded');
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && (!history || history === 'sessions' && dates[depth]?.test(ent.name))) stack.push({ dir: full, depth: depth + 1 });
      else if (ent.isFile() && ent.name.endsWith('.jsonl') && (!history || (depth === (history === 'archive' ? 0 : 3) && ent.name.startsWith('rollout-')))) {
        results.push(full);
        if (history && results.length > MAX_HISTORY_FILES) throw new Error('Codex file budget exceeded');
      }
    }
  }
  return results.sort();
};

const safeProjectLabel = (cwd: unknown, homeDir: string): string | null => {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const normalized = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedHome = homeDir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalized.toLowerCase() === normalizedHome.toLowerCase()) return null;
  const base = path.posix.basename(normalized);
  return base && base.length <= 120 ? base : null;
};

interface SegmentState {
  startMs: number | undefined;
  reasoningDurationMs: number;
  agentDurationMs: number;
  firstAgentStartMs: number | undefined;
  model: string | null;
  effort: string | null;
  contextWindow: number | null;
}

export const syncCodexPerformance = (db: DatabaseSync, options: CodexPerfOptions = {}): AdapterSyncReport => {
  const baseHome = options.home ?? homedir();
  const rootDir = options.sessionsDir ?? path.join(baseHome, '.codex', 'sessions');
  let failedInputs = 0;
  const files = walkJsonlFiles(rootDir, () => { failedInputs++; });
  if (files.length === 0) {
    return { sourceId: 'codex-perf', failedInputs, filesScanned: 0, filesSkipped: 0, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
  }

  let filesScanned = 0;
  let filesSkipped = 0;
  let eventsParsed = 0;
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let conflicts = 0;

  for (const filePath of files) {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(filePath);
      if (!stat.isFile()) { failedInputs++; continue; }
    } catch {
      failedInputs++;
      continue;
    }

    const cursorKey = watermarkKey('codex-perf', filePath);
    if (!options.forceRescan) {
      const existingWm = getPerfWatermark(db, cursorKey);
      if (existingWm && Math.abs(existingWm.mtimeMs - stat.mtimeMs) < 1 && existingWm.sizeBytes === stat.size) {
        filesSkipped += 1;
        continue;
      }
    }

    filesScanned += 1;
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch {
      failedInputs++;
      continue;
    }

    const lines = raw.split(/\r?\n/);
    let sessionKey = opaqueHash(path.basename(filePath), 16);
    let sessionProvider: string | null = 'openai';
    let projectId: string | null = null;
    let sessionCtxWindow: number | null = null;
    let currentCtxWindow: number | null = null;
    let segIndex = 0;

    const segments = new Map<string, SegmentState>();
    const getSeg = (turnId: string): SegmentState => {
      let cur = segments.get(turnId);
      if (!cur) {
        cur = {
          startMs: undefined,
          reasoningDurationMs: 0,
          agentDurationMs: 0,
          firstAgentStartMs: undefined,
          model: null,
          effort: null,
          contextWindow: currentCtxWindow ?? sessionCtxWindow,
        };
        segments.set(turnId, cur);
      }
      return cur;
    };

    const parsedEvents: PerformanceEventInput[] = [];

    for (const line of lines) {
      if (!line.trim()) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const evType = typeof ev['type'] === 'string' ? ev['type'] : '';
      const payload = (typeof ev['payload'] === 'object' && ev['payload'] !== null ? ev['payload'] : null) as
        | Record<string, unknown>
        | null;
      if (!payload) continue;
      const evTsMs = typeof ev['timestamp'] === 'string' ? Date.parse(ev['timestamp']) : Number.NaN;

      if (evType === 'session_meta') {
        if (typeof payload['id'] === 'string' && payload['id']) {
          sessionKey = opaqueHash(payload['id'], 16);
        }
        sessionProvider = inferPerfProvider(null, typeof payload['model_provider'] === 'string' ? payload['model_provider'] : 'openai');
        projectId = safeProjectLabel(payload['cwd'], baseHome);
        if (typeof payload['context_window'] === 'number' && payload['context_window'] > 0) {
          sessionCtxWindow = payload['context_window'];
        }
        continue;
      }

      if (evType === 'turn_context') {
        const tid = typeof payload['turn_id'] === 'string' ? payload['turn_id'] : '';
        const reportedModel = typeof payload['model'] === 'string' && payload['model'].trim() ? payload['model'].trim() : null;
        const collab = payload['collaboration_mode'] as Record<string, unknown> | undefined;
        const collabSettings = collab?.['settings'] as Record<string, unknown> | undefined;
        const eff = payload['effort'] ?? collabSettings?.['reasoning_effort'];
        const reportedEffort = typeof eff === 'string' && ['none','minimal','low','medium','high','xhigh','max'].includes(eff.toLowerCase()) ? eff.toLowerCase() : null;
        if (tid) {
          const s = getSeg(tid);
          s.model = reportedModel;
          s.effort = reportedEffort;
        }
        continue;
      }

      if (evType === 'event_msg') {
        const subType = typeof payload['type'] === 'string' ? payload['type'] : '';
        const tid = typeof payload['turn_id'] === 'string' ? payload['turn_id'] : '';
        if (subType === 'task_started' && tid) {
          const s = getSeg(tid);
          const startedAtSec = typeof payload['started_at'] === 'number' ? payload['started_at'] * 1000 : undefined;
          s.startMs = Number.isFinite(evTsMs) ? evTsMs : startedAtSec;
          if (typeof payload['model_context_window'] === 'number' && payload['model_context_window'] > 0) {
            currentCtxWindow = payload['model_context_window'];
            s.contextWindow = currentCtxWindow;
          }
        } else if (subType === 'item_completed' && tid) {
          const s = getSeg(tid);
          const item = (typeof payload['item'] === 'object' && payload['item'] !== null ? payload['item'] : null) as
            | Record<string, unknown>
            | null;
          const itemType = typeof item?.['type'] === 'string' ? item['type'] : '';
          const stMs = typeof payload['started_at_ms'] === 'number' ? payload['started_at_ms'] : undefined;
          const enMs = typeof payload['completed_at_ms'] === 'number' ? payload['completed_at_ms'] : undefined;
          if (itemType === 'UserMessage' && enMs !== undefined) {
            s.startMs = enMs;
          } else if (itemType === 'Reasoning' && stMs !== undefined && enMs !== undefined && enMs > stMs) {
            s.reasoningDurationMs += enMs - stMs;
          } else if (itemType === 'AgentMessage' && stMs !== undefined && enMs !== undefined && enMs >= stMs) {
            if (s.firstAgentStartMs === undefined) s.firstAgentStartMs = stMs;
            s.agentDurationMs += enMs - stMs;
          } else if ((itemType === 'CommandExecution' || itemType === 'McpToolCall') && enMs !== undefined) {
            // Subsequent model call starts after tool completion.
            s.startMs = enMs;
          }
        } else if (subType === 'token_count') {
          const info = payload['info'] as Record<string, unknown> | undefined;
          if (typeof info?.['model_context_window'] === 'number' && info['model_context_window'] > 0) {
            currentCtxWindow = info['model_context_window'];
          }
        }
        continue;
      }

      if (evType === 'token_usage_record') {
        const tid = typeof payload['turn_id'] === 'string' ? payload['turn_id'] : '';
        const usage = (typeof payload['usage'] === 'object' && payload['usage'] !== null ? payload['usage'] : null) as
          | Record<string, unknown>
          | null;
        if (!tid || !usage) continue;
        const s = getSeg(tid);
        const recMs = Number.isFinite(evTsMs) ? evTsMs : undefined;
        const inputTokens = typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : null;
        const cacheReadTokens = typeof usage['cached_input_tokens'] === 'number' ? usage['cached_input_tokens'] : null;
        const rawOut = typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : null;
        const reportedReasoning = typeof usage['reasoning_output_tokens'] === 'number' ? usage['reasoning_output_tokens'] : null;
        // Codex output is inclusive. An absent or contradictory subset is not
        // proof of zero reasoning or a measured visible output denominator.
        const validSplit = rawOut !== null && reportedReasoning !== null &&
          Number.isSafeInteger(rawOut) && Number.isSafeInteger(reportedReasoning) &&
          rawOut >= 0 && reportedReasoning >= 0 && reportedReasoning <= rawOut;
        const reasonOut = validSplit ? reportedReasoning : null;
        const visibleOut = validSplit ? rawOut - reportedReasoning : null;

        const ttftMs =
          s.startMs !== undefined && s.firstAgentStartMs !== undefined
            ? finitePositiveMs(s.firstAgentStartMs - s.startMs)
            : null;
        const reasoningDurationMs = finitePositiveMs(s.reasoningDurationMs);
        const generationDurationMs =
          visibleOut !== null && visibleOut > 0 && s.agentDurationMs >= MIN_STREAM_DURATION_MS
            ? finitePositiveMs(s.agentDurationMs)
            : null;
        const e2eLatencyMs =
          s.startMs !== undefined && recMs !== undefined ? finitePositiveMs(recMs - s.startMs) : null;

        const anchorMs = recMs ?? s.startMs ?? stat.mtimeMs;
        if (ttftMs !== null || generationDurationMs !== null || e2eLatencyMs !== null) {
          segIndex += 1;
          parsedEvents.push({
            sourceId: 'codex-perf',
            agent: 'codex',
            provider: inferPerfProvider(s.model, sessionProvider),
            account: null,
            projectId,
            sessionKey,
            eventSeq: `seg:${segIndex}`,
            model: s.model,
            reasoningEffort: s.effort,
            periodKey: formatPerfPeriodKey(anchorMs, options.timeZone),
            startedAt: s.startMs !== undefined ? new Date(Math.round(s.startMs)).toISOString() : null,
            completedAt: recMs !== undefined ? new Date(Math.round(recMs)).toISOString() : null,
            measurementKind: ttftMs !== null || generationDurationMs !== null ? 'streaming_generation' : 'turn_completion',
            ttftMs,
            reasoningDurationMs,
            generationDurationMs,
            e2eLatencyMs,
            visibleOutputTokens: visibleOut,
            reasoningTokens: reasonOut,
            inputTokens,
            cacheReadTokens,
            contextUsedTokens: inputTokens,
            contextWindowTokens: s.contextWindow ?? currentCtxWindow ?? sessionCtxWindow,
            compactedCount: null,
            apiCallCount: 1,
            provenance: 'local_jsonl',
            confidence: 'high',
            attribution: { parserId: 'codex-segment', parserVersion: '2.0.0', evidenceClass: 'segment_setting', role: null },
          });
        }

        // Reset segment accumulators for next API call inside the same turn.
        s.startMs = recMs;
        s.reasoningDurationMs = 0;
        s.agentDurationMs = 0;
        s.firstAgentStartMs = undefined;
      }
    }

    eventsParsed += parsedEvents.length;
    if (parsedEvents.length > 0) {
      const res = ingestPerformanceEvents(db, parsedEvents);
      inserted += res.inserted;
      updated += res.updated;
      unchanged += res.unchanged;
      conflicts += res.conflicts;
    }
    setPerfWatermark(db, {
      cursorKey,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      lastSeq: String(segIndex),
    });
  }

  return {
    sourceId: 'codex-perf',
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
