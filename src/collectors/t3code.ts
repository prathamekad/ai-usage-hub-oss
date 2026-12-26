/** Read-only T3 Code Gemini/Antigravity turn usage. No chat text or credentials are read. */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { known, notProvided, unknown } from '../domain/availability.ts';
import type { Metric } from '../domain/availability.ts';
import { formatDateKey } from '../domain/grain.ts';
import { hashTelemetryFields } from '../domain/ids.ts';
import { tokenCounts } from '../domain/tokens.ts';
import type { TokenCounts } from '../domain/tokens.ts';
import { collectResult, diagnostic } from './types.ts';
import type { HistoryCollector, CollectorContext } from './types.ts';
import type { UsageRecord } from '../domain/records.ts';

type Row = {
  id: string; started: string | null; ended: string | null;
  usage_json: string | null; model: string | null;
};
type Obj = Record<string, unknown>;
const object = (v: unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const parse = (s: string | null): Obj => { try { return object(JSON.parse(s ?? '{}')); } catch { return {}; } };
const metric = (v: unknown): Metric<number> =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? known(v) : unknown<number>();
const source = 't3code-antigravity';
const pathFor = (home: string) => join(home, '.t3', 'userdata', 'statev2.sqlite');

const sumToken = (rows: readonly UsageRecord[], component: keyof TokenCounts): Metric<number> => {
  let sum = 0;
  for (const row of rows) {
    const v = row.tokens[component];
    if (v.state !== 'known') return v.state === 'not_provided' ? notProvided<number>() : unknown<number>();
    sum += v.value;
    if (!Number.isSafeInteger(sum)) return unknown<number>();
  }
  return known(sum);
};

export class T3CodeGeminiCollector implements HistoryCollector {
  readonly kind = 'history' as const;
  readonly id = source;
  readonly version = '0.2.0';
  readonly description = 'Read-only T3 Code Antigravity turn telemetry, including daily reporting.';
  private readonly dbPath?: string;
  constructor(dbPath?: string) { this.dbPath = dbPath; }
  async collect(context: CollectorContext) {
    const path = this.dbPath ?? pathFor(context.home ?? homedir());
    if (!existsSync(path)) return collectResult<UsageRecord>('unavailable', [], [
      diagnostic('info', 't3code_db_missing', 'T3 Code local state database not found.'),
    ]);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { readOnly: true });
      // Extract only token usage and model at the SQL boundary. Do not pull
      // raw run/turn payloads, messages, credentials or conversation content.
      // Codex and other backends are excluded to avoid overlap.
      const rows = db.prepare(`
        SELECT t.provider_turn_id AS id, t.started_at AS started, t.completed_at AS ended,
               json_extract(t.payload_json, '$.turnTokenUsage') AS usage_json,
               json_extract(r.payload_json, '$.modelSelection.model') AS model
        FROM orchestration_v2_projection_provider_turns t
        JOIN orchestration_v2_projection_nodes n ON n.node_id = t.node_id
        JOIN orchestration_v2_projection_runs r ON r.run_id = n.run_id
        WHERE r.provider = 'antigravity' AND t.status = 'completed'
      `).all() as unknown as Row[];
      const sessions: UsageRecord[] = [];
      const groups = new Map<string, { day: string; records: UsageRecord[] }>();
      for (const row of rows) {
        const usage = parse(row.usage_json);
        if (usage.usageStatus !== 'complete') continue;
        const input = metric(usage.inputTokens);
        const output = metric(usage.outputTokens);
        if (input.state !== 'known' || output.state !== 'known') continue;
        const model = typeof row.model === 'string' && row.model.trim()
          ? known(row.model.trim()) : unknown<string>();
        const timestamp = row.ended ?? row.started;
        if (!timestamp || Number.isNaN(Date.parse(timestamp))) continue;
        // T3's input includes cached input; output includes reasoning. Keep the
        // detailed dimensions separate instead of adding them a second time.
        const tokens = tokenCounts({
          input, output, cacheRead: metric(usage.cachedInputTokens),
          cacheWrite: metric(usage.cacheCreationTokens),
          reasoning: metric(usage.reasoningTokens),
          total: Number.isSafeInteger(input.value + output.value)
            ? known(input.value + output.value) : unknown<number>(),
        });
        const record: Omit<UsageRecord, 'rawHash'> = {
          sourceId: source, collectorId: source, collectorPriority: 15,
          agent: 't3code', provider: known('google'), channel: known('antigravity'),
          model, account: notProvided<string>(), grain: 'session', periodKey: row.id,
          sessionId: known(row.id), project: null, tokens, actualCost: null, estimatedCost: null,
          provenance: 'exact_local', confidence: 'high',
          timestamps: { recordedAt: new Date().toISOString(),
            ...(row.started ? { startedAt: row.started } : {}),
            ...(row.ended ? { endedAt: row.ended } : {}) },
        };
        const session: UsageRecord = { ...record, rawHash: hashTelemetryFields({
          sourceId: source, id: row.id, model, tokens, startedAt: row.started, endedAt: row.ended,
        }) };
        sessions.push(session);
        const day = formatDateKey(Date.parse(timestamp), context.timeZone);
        const key = JSON.stringify([day, model.state === 'known' ? model.value : 'unknown']);
        const group = groups.get(key) ?? { day, records: [] };
        group.records.push(session);
        groups.set(key, group);
      }

      // Dashboard date filters select daily grain, not opaque session IDs.
      // One daily row per day + model avoids overwrites in natural-key upserts.
      const daily: UsageRecord[] = [];
      for (const { day, records } of groups.values()) {
        const first = records[0]!;
        const tokens = tokenCounts({
          input: sumToken(records, 'input'),
          output: sumToken(records, 'output'),
          reasoning: sumToken(records, 'reasoning'),
          cacheRead: sumToken(records, 'cacheRead'),
          cacheWrite: sumToken(records, 'cacheWrite'),
          total: sumToken(records, 'total'),
        });
        daily.push({
          ...first, grain: 'daily', periodKey: day, sessionId: notProvided<string>(), tokens,
          timestamps: { recordedAt: new Date().toISOString() },
          rawHash: hashTelemetryFields({
            sourceId: source, grain: 'daily', day, model: first.model, tokens,
          }),
        });
      }
      return collectResult<UsageRecord>(sessions.length ? 'ok' : 'empty', [...sessions, ...daily], [
        diagnostic('info', 't3code_turns_read',
          `Read ${sessions.length} completed T3 Code Antigravity turns in ${daily.length} daily buckets.`),
      ]);
    } catch (error) {
      return collectResult<UsageRecord>('error', [], [
        diagnostic('error', 't3code_read_failed', error instanceof Error ? error.message : String(error)),
      ]);
    } finally { db?.close(); }
  }
}
