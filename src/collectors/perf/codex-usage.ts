/** Pure Codex rollout accounting. The adjacent Codex collector owns source I/O. */
import { projectIdentity } from '../../attribution/project.ts';
import { known, notProvided, unknown } from '../../domain/availability.ts';
import { formatDateKey } from '../../domain/grain.ts';
import { hashTelemetryFields } from '../../domain/ids.ts';
import { parseSourceInstant } from '../../domain/period.ts';
import type { ProjectIdentity, UsageRecord } from '../../domain/records.ts';
import { tokenCounts } from '../../domain/tokens.ts';

export const CODEX_USAGE_ID = 'codex-usage';

type Counters = readonly [input: number, cached: number, output: number, reasoning: number, total: number];
const zero: Counters = [0, 0, 0, 0, 0];
const object = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const label = (v: unknown): string | null =>
  typeof v === 'string' && v.length <= 128 && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]*$/.test(v) ? v : null;
const nonnegativeInteger = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const readCounters = (v: unknown): { counters: Counters; cacheWrite: number | null } | null => {
  const row = object(v);
  if (!row) return null;
  const [i, c, o, r, t] = [row.input_tokens, row.cached_input_tokens, row.output_tokens, row.reasoning_output_tokens, row.total_tokens];
  if (!nonnegativeInteger(i) || !nonnegativeInteger(c) || !nonnegativeInteger(o) || !nonnegativeInteger(r) ||
      !nonnegativeInteger(t) || c > i || r > o || i + o !== t) return null;
  const w = row.cache_write_input_tokens;
  if (w !== undefined && (!nonnegativeInteger(w) || w > i - c)) return null;
  return { counters: [i, c, o, r, t], cacheWrite: w ?? null };
};

const readTimestamp = (value: unknown): string | null => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return null;
  const date = value.slice(0, 10);
  const midnight = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

interface MeasuredUsage {
  readonly timestamp: string;
  readonly turnId: string | null;
  readonly model: string | null;
  readonly provider: string | null;
  readonly project: ProjectIdentity | null;
  readonly usage: Counters;
  readonly cacheWrite: number | null;
  readonly responseId?: string;
}

interface TurnBounds {
  readonly startedAt: string;
  readonly endedAt: string;
}

export interface CodexRolloutUsage {
  readonly id: string | null;
  readonly rows: readonly MeasuredUsage[];
  readonly turnBounds: ReadonlyMap<string, TurnBounds>;
  readonly incomplete: boolean;
  readonly conflict: boolean;
  readonly limited: boolean;
}

export function parseCodexRolloutUsage(text: string, home: string, maxRows: number): CodexRolloutUsage {
  let id: string | null = null;
  let modelTurn: string | null = null;
  let model: string | null = null;
  let provider: string | null = null;
  let project: ProjectIdentity | null = null;
  let previous = zero;
  let previousWrite = 0;
  let legacyBlocked = false;
  let fork = false;
  let modern = false;
  let incomplete = false;
  let conflict = false;
  let activeTurn: { id: string; startedAt: string } | null = null;
  const turnBounds = new Map<string, TurnBounds>();
  const rows: MeasuredUsage[] = [];
  const limited = (): CodexRolloutUsage => ({ id, rows: [], turnBounds, incomplete, conflict, limited: true });
  const seenResponses = new Map<string, MeasuredUsage>();
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    const line = text.slice(start, end);
    start = end + 1;
    if (!line.trim()) continue;
    let event;
    try { event = object(JSON.parse(line)); }
    catch { incomplete = legacyBlocked = true; modelTurn = model = activeTurn = null; continue; }
    const payload = object(event?.payload);
    if (!event || !payload) continue;
    if (event.type === 'session_meta') {
      if (id === null) {
        id = label(payload.id);
        if (id === null) { incomplete = true; break; }
        provider = label(payload.model_provider);
        fork = payload.forked_from_id != null || payload.history_base != null;
        const cwd = payload.cwd;
        if (typeof cwd === 'string' && cwd.length <= 4096 && !/[\x00-\x1f]/u.test(cwd) && /^(?:[a-z]:[\\/]|\/)/iu.test(cwd)) {
          project = projectIdentity({ workingDirectory: cwd, home });
        }
      } else if (label(payload.id) !== id && !fork) {
        // An unmarked second thread makes ownership of later snapshots unknown.
        incomplete = legacyBlocked = true;
        modelTurn = model = activeTurn = null;
      }
      continue;
    }
    const turnId = label(payload.turn_id);
    const ownedTurnEvent = id !== null && (payload.thread_id === id || (!fork && payload.thread_id == null));
    if (event.type === 'turn_context') {
      // Copied fork history can contain unscoped contexts from the parent.
      if (!ownedTurnEvent) continue;
      modelTurn = turnId;
      model = modelTurn === null ? null : label(payload.model);
      continue;
    }
    if (event.type === 'token_usage_record') {
      if (!id || !label(payload.thread_id)) { incomplete = true; continue; }
      if (payload.thread_id !== id) continue; // Inherited records retain their origin thread.
      // Codex persists response accounting before emitting its token_count.
      // Legacy snapshots from before this cutover can still contribute.
      modern = true;
      const responseId = label(payload.response_id);
      const timestamp = readTimestamp(event.timestamp);
      const usage = readCounters(payload.usage);
      if (!responseId || !timestamp || !usage) { incomplete = true; continue; }
      if (usage.counters[4] === 0) continue;
      const prior = seenResponses.get(responseId);
      const explicitModel = label(payload.model);
      const responseModel = explicitModel ?? prior?.model ?? (turnId !== null && turnId === modelTurn ? model : null);
      const row = { timestamp, turnId: turnId !== null && (turnId === activeTurn?.id || turnId === prior?.turnId) ? turnId : null,
        model: responseModel, provider, project, usage: usage.counters, cacheWrite: usage.cacheWrite, responseId };
      if (prior) {
        if (JSON.stringify(prior) !== JSON.stringify(row)) { conflict = true; break; }
      } else {
        if (rows.length >= maxRows) return limited();
        seenResponses.set(responseId, row);
        rows.push(row);
      }
      continue;
    }
    if (event.type === 'event_msg' && ownedTurnEvent) {
      if (payload.type === 'task_started' || payload.type === 'turn_started') {
        const milliseconds = parseSourceInstant(typeof event.timestamp === 'string' ? event.timestamp : null);
        activeTurn = turnId !== null && milliseconds !== undefined ? { id: turnId, startedAt: new Date(milliseconds).toISOString() } : null;
        if (turnId === null || turnId !== modelTurn) modelTurn = model = null;
      } else if (payload.type === 'task_complete' || payload.type === 'turn_complete' || payload.type === 'turn_aborted') {
        const milliseconds = parseSourceInstant(typeof event.timestamp === 'string' ? event.timestamp : null);
        if (activeTurn && turnId === activeTurn.id && milliseconds !== undefined && payload.type !== 'turn_aborted') {
          const endedAt = new Date(milliseconds).toISOString();
          if (endedAt >= activeTurn.startedAt) {
            const prior = turnBounds.get(turnId);
            if (prior && (prior.startedAt !== activeTurn.startedAt || prior.endedAt !== endedAt)) { conflict = true; break; }
            turnBounds.set(turnId, { startedAt: activeTurn.startedAt, endedAt });
          }
        }
        activeTurn = null;
        modelTurn = model = null;
      }
    }
    if (event.type !== 'event_msg' || payload.type !== 'token_count' || payload.info == null) continue;
    if (modern) continue;
    if (!id || fork || legacyBlocked) { incomplete = true; continue; }
    const info = object(payload.info);
    const total = readCounters(info?.total_token_usage);
    // Rate-limit and context notifications can replay the last request with a
    // fresh event timestamp. Only an advance in the cumulative vector counts.
    if (total?.counters.every((value, i) => value === previous[i]) && (total.cacheWrite ?? 0) === previousWrite) continue;
    if (!total || total.counters.some((value, i) => value < previous[i]!) || (total.cacheWrite ?? 0) < previousWrite) {
      incomplete = legacyBlocked = true;
      continue;
    }
    const last = readCounters(info?.last_token_usage);
    const matches = last?.counters.every((value, i) => value === total.counters[i]! - previous[i]!) &&
      (last.cacheWrite ?? 0) === (total.cacheWrite ?? 0) - previousWrite;
    previous = total.counters;
    previousWrite = total.cacheWrite ?? 0;
    const timestamp = readTimestamp(event.timestamp);
    // Do not attribute a cumulative gap to the current day or current model.
    if (!last || !matches || !timestamp) { incomplete = true; continue; }
    if (last.counters[4] !== 0) {
      if (rows.length >= maxRows) return limited();
      const attribution = turnId === null || turnId === modelTurn ? model : null;
      const matchedTurn = activeTurn && (turnId ?? modelTurn ?? activeTurn.id) === activeTurn.id ? activeTurn.id : null;
      rows.push({ timestamp, turnId: matchedTurn, model: attribution, provider, project, usage: last.counters, cacheWrite: last.cacheWrite });
    }
  }
  return { id, rows, turnBounds, incomplete, conflict, limited: false };
}

/** Copies can be replayed or lag an append; never merge divergent histories. */
export function compatibleCodexCopies(a: CodexRolloutUsage, b: CodexRolloutUsage): boolean {
  const overlap = Math.min(a.rows.length, b.rows.length);
  for (let i = 0; i < overlap; i++) {
    if (JSON.stringify(a.rows[i]) !== JSON.stringify(b.rows[i])) return false;
  }
  for (const [turnId, bounds] of a.turnBounds) {
    const other = b.turnBounds.get(turnId);
    if (other && (other.startedAt !== bounds.startedAt || other.endedAt !== bounds.endedAt)) return false;
  }
  return true;
}

interface Bucket {
  readonly first: MeasuredUsage;
  readonly day: string;
  readonly session: string | null;
  readonly totals: number[];
  latest: string;
  bounds: TurnBounds | null;
  cacheWrite: number;
  wrote: number;
  count: number;
}

export function normalizeCodexUsage(rollouts: Iterable<CodexRolloutUsage>, timeZone?: string): UsageRecord[] {
  const buckets = new Map<string, Bucket>();
  for (const rollout of rollouts) {
    for (const row of rollout.rows) {
      const day = formatDateKey(Date.parse(row.timestamp), timeZone);
      const session = hashTelemetryFields({ sourceId: CODEX_USAGE_ID, id: rollout.id, day });
      const turn = row.turnId === null ? undefined : rollout.turnBounds.get(row.turnId);
      const bounds = turn && turn.startedAt <= row.timestamp && row.timestamp <= turn.endedAt ? turn : null;
      for (const id of [session, null]) {
        const key = JSON.stringify([day, id, row.model, row.provider, row.project?.projectId ?? null]);
        const bucket = buckets.get(key) ?? { first: row, day, session: id, totals: [...zero], latest: row.timestamp, bounds, cacheWrite: 0, wrote: 0, count: 0 };
        // A session/day/model aggregate is bounded only if all of its counters are.
        if (id !== null && bucket.bounds && bounds) {
          bucket.bounds = {
            startedAt: bounds.startedAt < bucket.bounds.startedAt ? bounds.startedAt : bucket.bounds.startedAt,
            endedAt: bounds.endedAt > bucket.bounds.endedAt ? bounds.endedAt : bucket.bounds.endedAt,
          };
        } else bucket.bounds = null;
        if (row.timestamp > bucket.latest) bucket.latest = row.timestamp;
        bucket.count++;
        if (row.cacheWrite !== null) {
          bucket.cacheWrite += row.cacheWrite;
          bucket.wrote++;
        }
        row.usage.forEach((value, index) => {
          const sum = bucket.totals[index]! + value;
          if (!Number.isSafeInteger(sum)) throw new Error('Codex token sum exceeds safe integer');
          bucket.totals[index] = sum;
        });
        buckets.set(key, bucket);
      }
    }
  }
  return [...buckets.values()].map(({ first, day, session, totals, latest, bounds, cacheWrite, wrote, count }) => {
    const [i, c, o, r, t] = totals;
    const record: Omit<UsageRecord, 'rawHash'> = {
      sourceId: CODEX_USAGE_ID, collectorId: CODEX_USAGE_ID, collectorPriority: 15,
      agent: 'codex', model: first.model === null ? notProvided() : known(first.model),
      provider: first.provider === null ? notProvided() : known(first.provider),
      channel: notProvided(), account: notProvided(), project: first.project,
      grain: session === null ? 'daily' : 'session', periodKey: session ?? day,
      sessionId: session === null ? notProvided() : known(session),
      // The existing Codex accounting convention splits inclusive output for
      // display/pricing. Input must already exclude measured cache subsets.
      tokens: tokenCounts({ input: known(i! - c! - cacheWrite), cacheRead: known(c!), output: known(o!), reasoning: known(r!), total: known(t!),
        cacheWrite: wrote === count ? known(cacheWrite) : wrote === 0 ? notProvided() : unknown() }),
      actualCost: null, estimatedCost: null, provenance: 'exact_local', confidence: 'high',
      timestamps: { recordedAt: latest, ...bounds },
    };
    return { ...record, rawHash: hashTelemetryFields(record) };
  });
}
