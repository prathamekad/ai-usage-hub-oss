/**
 * Normalized local performance telemetry storage (`performance_events` &
 * `perf_sync_watermarks`).
 *
 * Schema-additive and non-breaking: initializes idempotently alongside core
 * schema migrations 1-8 without touching `usage_observations`, `collect_runs`,
 * or `schema_migrations`. Stores strictly metadata-only measurements (timing,
 * token counts, context window sizes, model, reasoning effort, and compacted
 * flags) — never prompts, chat content, or raw filesystem paths.
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Grain } from '../domain/grain.ts';
import { parseSourceInstant, type InstantWindow } from '../domain/period.ts';

export type PerformanceMeasurementKind = 'streaming_generation' | 'turn_completion';
export type PerformanceProvenance = 'local_protobuf' | 'local_jsonl' | 'local_sqlite';

export interface PerformanceEventInput {
  readonly sourceId: 'antigravity-perf' | 'codex-perf' | 'hermes-perf' | 't3code-perf';
  readonly agent: string;
  readonly provider: string | null;
  readonly account: string | null;
  readonly projectId: string | null;
  readonly sessionKey: string;
  readonly eventSeq: string;
  readonly model: string | null;
  readonly reasoningEffort: string | null;
  readonly periodKey: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly measurementKind: PerformanceMeasurementKind;
  readonly ttftMs: number | null;
  readonly reasoningDurationMs: number | null;
  readonly generationDurationMs: number | null;
  readonly e2eLatencyMs: number | null;
  readonly visibleOutputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly inputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly contextUsedTokens: number | null;
  readonly contextWindowTokens: number | null;
  readonly compactedCount: number | null;
  readonly apiCallCount: number | null;
  readonly provenance: PerformanceProvenance;
  readonly confidence: 'high' | 'medium';
  readonly attribution?: {
    readonly parserId: string;
    readonly parserVersion: string;
    readonly evidenceClass: 'session_setting' | 'segment_setting' | 'effective_request' | 'model_usage' | null;
    readonly role: 'main' | 'delegated' | 'auxiliary' | null;
  } | null;
  readonly billingEvidenceId?: string | null;
  readonly actualExpenditure?: {
    readonly currency: 'USD' | 'INR';
    readonly numerator: string;
    readonly denominator: string;
  } | null;
  readonly conflictPayloads?: readonly string[];
}

export interface StoredPerformanceEvent extends PerformanceEventInput {
  readonly id: number;
  readonly naturalKey: string;
  readonly rawHash: string;
  readonly updatedAt: string;
}

export interface PerfWatermark {
  readonly cursorKey: string;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly lastSeq: string | null;
}

export interface PerfIngestResult {
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly conflicts: number;
}

export interface PerfFilter {
  readonly from?: string;
  readonly to?: string;
  readonly rolling24h?: InstantWindow;
  readonly agents?: readonly string[];
  readonly models?: readonly string[];
  readonly projects?: readonly string[];
  readonly grains?: readonly Grain[];
}

export const performanceNaturalKey = (
  sourceId: PerformanceEventInput['sourceId'],
  sessionKey: string,
  eventSeq: string,
): string => `${sourceId}|${sessionKey}|${eventSeq}`;

export const computePerformanceHash = (event: PerformanceEventInput): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        sourceId: event.sourceId,
        agent: event.agent,
        provider: event.provider,
        account: event.account,
        projectId: event.projectId,
        sessionKey: event.sessionKey,
        eventSeq: event.eventSeq,
        model: event.model,
        reasoningEffort: event.reasoningEffort,
        periodKey: event.periodKey,
        startedAt: event.startedAt,
        completedAt: event.completedAt,
        measurementKind: event.measurementKind,
        ttftMs: event.ttftMs,
        reasoningDurationMs: event.reasoningDurationMs,
        generationDurationMs: event.generationDurationMs,
        e2eLatencyMs: event.e2eLatencyMs,
        visibleOutputTokens: event.visibleOutputTokens,
        reasoningTokens: event.reasoningTokens,
        inputTokens: event.inputTokens,
        cacheReadTokens: event.cacheReadTokens,
        contextUsedTokens: event.contextUsedTokens,
        contextWindowTokens: event.contextWindowTokens,
        compactedCount: event.compactedCount,
        apiCallCount: event.apiCallCount,
        provenance: event.provenance,
        confidence: event.confidence,
        attribution: event.attribution ?? null,
        ...(event.billingEvidenceId ? { billingEvidenceId: event.billingEvidenceId } : {}),
        ...(event.actualExpenditure ? { actualExpenditure: event.actualExpenditure } : {}),
      }),
    )
    .digest('hex')
    .slice(0, 32);

interface StoredAttributionState {
  readonly raw_hash: string;
  readonly project_id: string | null;
  readonly reasoning_effort: string | null;
  readonly evidence_class: string | null;
}

/** Admit only verified Antigravity null-to-known enrichment of an otherwise identical sample. */
const antigravityEnrichment = (event: PerformanceEventInput, old: StoredAttributionState, rawHash: string) => {
  const attribution = event.attribution;
  if (event.sourceId !== 'antigravity-perf' || event.agent !== 'antigravity' ||
      event.provenance !== 'local_protobuf' || event.measurementKind !== 'streaming_generation' ||
      attribution?.parserId !== 'antigravity-stream') return null;

  const fillProject = old.project_id === null && event.projectId !== null && /^p_[a-f0-9]{16}$/.test(event.projectId);
  const tier = event.model?.match(/^gemini-[a-z0-9.-]+-tiered-(high|xhigh)$/i)?.[1]?.toLowerCase();
  const fillEffort = old.reasoning_effort === null && old.evidence_class === null && tier !== undefined &&
    event.reasoningEffort === tier && attribution.evidenceClass === 'model_usage';
  if ((!fillProject && !fillEffort) || (!fillProject && old.project_id !== event.projectId) ||
      (!fillEffort && (old.reasoning_effort !== event.reasoningEffort || old.evidence_class !== attribution.evidenceClass))) return null;

  const withoutEffort = fillEffort ? {...event, reasoningEffort: null, attribution: {...attribution, evidenceClass: null}} : event;
  // The old hash must match all unchanged normalized facts: measurement values, timing,
  // model, billing, and parser provenance. Do not replay values from conflict payloads.
  if (computePerformanceHash({...withoutEffort, projectId: old.project_id}) !== old.raw_hash) return null;

  // Delete only reproducible hashes: the accepted observation and any prior replay
  // that measured one (but not both) of the same two attribution dimensions.
  const resolvedHashes = [rawHash];
  if (fillEffort && fillProject) {
    resolvedHashes.push(computePerformanceHash(withoutEffort), computePerformanceHash({...event, projectId: null}));
  }
  return {resolvedHashes, effortAttribution: fillEffort ? attribution : null};
};

export const ensurePerformanceTables = (db: DatabaseSync): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS performance_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      natural_key TEXT NOT NULL UNIQUE,
      source_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      provider TEXT,
      account TEXT,
      project_id TEXT,
      session_key TEXT NOT NULL,
      event_seq TEXT NOT NULL,
      model TEXT,
      reasoning_effort TEXT,
      period_key TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      measurement_kind TEXT NOT NULL,
      ttft_ms REAL,
      reasoning_duration_ms REAL,
      generation_duration_ms REAL,
      e2e_latency_ms REAL,
      visible_output_tokens INTEGER,
      reasoning_tokens INTEGER,
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      context_used_tokens INTEGER,
      context_window_tokens INTEGER,
      compacted_count INTEGER,
      api_call_count INTEGER,
      provenance TEXT NOT NULL,
      confidence TEXT NOT NULL,
      raw_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      billing_evidence_id TEXT,
      actual_currency TEXT,
      actual_numerator TEXT,
      actual_denominator TEXT
    );
    CREATE TABLE IF NOT EXISTS performance_attribution (
      natural_key TEXT PRIMARY KEY,
      parser_id TEXT NOT NULL,
      parser_version TEXT NOT NULL,
      evidence_class TEXT,
      usage_role TEXT
    );
    CREATE TABLE IF NOT EXISTS performance_conflicts (
      natural_key TEXT NOT NULL,
      incoming_hash TEXT NOT NULL,
      conflict_facts TEXT NOT NULL,
      PRIMARY KEY (natural_key, incoming_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_perf_period_agent
      ON performance_events (period_key, agent, provider, model);
    CREATE INDEX IF NOT EXISTS idx_perf_session
      ON performance_events (source_id, session_key);
    CREATE TABLE IF NOT EXISTS perf_sync_watermarks (
      cursor_key TEXT PRIMARY KEY,
      mtime_ms REAL NOT NULL,
      size_bytes INTEGER NOT NULL,
      last_seq TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  const names = new Set((db.prepare('PRAGMA table_info(performance_events)').all() as Array<{ name: string }>).map(r => r.name));
  if (!names.has('billing_evidence_id')) db.exec('ALTER TABLE performance_events ADD COLUMN billing_evidence_id TEXT');
  if (!names.has('actual_currency')) db.exec('ALTER TABLE performance_events ADD COLUMN actual_currency TEXT');
  if (!names.has('actual_numerator')) db.exec('ALTER TABLE performance_events ADD COLUMN actual_numerator TEXT');
  if (!names.has('actual_denominator')) db.exec('ALTER TABLE performance_events ADD COLUMN actual_denominator TEXT');
};

const hasPerfTable = (db: DatabaseSync): boolean => {
  const row = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'performance_events'")
    .get() as { present?: number } | undefined;
  return row?.present === 1;
};

export const getPerfWatermark = (db: DatabaseSync, cursorKey: string): PerfWatermark | undefined => {
  if (!hasPerfTable(db)) return undefined;
  const row = db
    .prepare('SELECT cursor_key, mtime_ms, size_bytes, last_seq FROM perf_sync_watermarks WHERE cursor_key = ?')
    .get(cursorKey) as
    | { cursor_key: string; mtime_ms: number; size_bytes: number; last_seq: string | null }
    | undefined;
  if (!row) return undefined;
  return {
    cursorKey: row.cursor_key,
    mtimeMs: row.mtime_ms,
    sizeBytes: row.size_bytes,
    lastSeq: row.last_seq,
  };
};

export const setPerfWatermark = (db: DatabaseSync, watermark: PerfWatermark, nowIso = new Date().toISOString()): void => {
  ensurePerformanceTables(db);
  db.prepare(
    `INSERT INTO perf_sync_watermarks (cursor_key, mtime_ms, size_bytes, last_seq, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(cursor_key) DO UPDATE SET
       mtime_ms = excluded.mtime_ms,
       size_bytes = excluded.size_bytes,
       last_seq = excluded.last_seq,
       updated_at = excluded.updated_at`,
  ).run(watermark.cursorKey, watermark.mtimeMs, watermark.sizeBytes, watermark.lastSeq, nowIso);
};

export const ingestPerformanceEvents = (
  db: DatabaseSync,
  events: readonly PerformanceEventInput[],
  nowIso = new Date().toISOString(),
): PerfIngestResult => {
  if (events.length === 0) return { inserted: 0, updated: 0, unchanged: 0, conflicts: 0 };
  ensurePerformanceTables(db);

  const findExisting = db.prepare(`SELECT e.raw_hash, e.project_id, e.reasoning_effort, a.evidence_class
    FROM performance_events e LEFT JOIN performance_attribution a ON a.natural_key = e.natural_key
    WHERE e.natural_key = ?`);
  const insertStmt = db.prepare(`
    INSERT INTO performance_events (
      natural_key, source_id, agent, provider, account, project_id, session_key, event_seq,
      model, reasoning_effort, period_key, started_at, completed_at, measurement_kind,
      ttft_ms, reasoning_duration_ms, generation_duration_ms, e2e_latency_ms,
      visible_output_tokens, reasoning_tokens, input_tokens, cache_read_tokens,
      context_used_tokens, context_window_tokens, compacted_count, api_call_count,
      provenance, confidence, raw_hash, updated_at, billing_evidence_id, actual_currency, actual_numerator, actual_denominator
    ) VALUES (
      $naturalKey, $sourceId, $agent, $provider, $account, $projectId, $sessionKey, $eventSeq,
      $model, $reasoningEffort, $periodKey, $startedAt, $completedAt, $measurementKind,
      $ttftMs, $reasoningDurationMs, $generationDurationMs, $e2eLatencyMs,
      $visibleOutputTokens, $reasoningTokens, $inputTokens, $cacheReadTokens,
      $contextUsedTokens, $contextWindowTokens, $compactedCount, $apiCallCount,
      $provenance, $confidence, $rawHash, $updatedAt, $billingEvidenceId, $actualCurrency, $actualNumerator, $actualDenominator
    )
  `);
  const enrichStmt = db.prepare(`UPDATE performance_events SET
    project_id = COALESCE(project_id, ?), reasoning_effort = COALESCE(reasoning_effort, ?), raw_hash = ?, updated_at = ?
    WHERE natural_key = ?`);

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let conflicts = 0;
  const recordConflict = db.prepare('INSERT OR IGNORE INTO performance_conflicts (natural_key, incoming_hash, conflict_facts) VALUES (?, ?, ?)');
  const resolveConflict = db.prepare('DELETE FROM performance_conflicts WHERE natural_key = ? AND incoming_hash = ?');

  const writeAttribution = db.prepare(`INSERT INTO performance_attribution (natural_key, parser_id, parser_version, evidence_class, usage_role)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(natural_key) DO UPDATE SET parser_id=excluded.parser_id, parser_version=excluded.parser_version, evidence_class=excluded.evidence_class, usage_role=excluded.usage_role`);
  db.exec('BEGIN');
  try {
    for (const event of events) {
      const naturalKey = performanceNaturalKey(event.sourceId, event.sessionKey, event.eventSeq);
      const rawHash = computePerformanceHash(event);
      const existing = findExisting.get(naturalKey) as unknown as StoredAttributionState | undefined;
      if (!existing) {
        insertStmt.run({
          naturalKey,
          sourceId: event.sourceId,
          agent: event.agent,
          provider: event.provider,
          account: event.account,
          projectId: event.projectId,
          sessionKey: event.sessionKey,
          eventSeq: event.eventSeq,
          model: event.model,
          reasoningEffort: event.reasoningEffort,
          periodKey: event.periodKey,
          startedAt: event.startedAt,
          completedAt: event.completedAt,
          measurementKind: event.measurementKind,
          ttftMs: event.ttftMs,
          reasoningDurationMs: event.reasoningDurationMs,
          generationDurationMs: event.generationDurationMs,
          e2eLatencyMs: event.e2eLatencyMs,
          visibleOutputTokens: event.visibleOutputTokens,
          reasoningTokens: event.reasoningTokens,
          inputTokens: event.inputTokens,
          cacheReadTokens: event.cacheReadTokens,
          contextUsedTokens: event.contextUsedTokens,
          contextWindowTokens: event.contextWindowTokens,
          compactedCount: event.compactedCount,
          apiCallCount: event.apiCallCount,
          provenance: event.provenance,
          confidence: event.confidence,
          rawHash,
          updatedAt: nowIso,
          billingEvidenceId: event.billingEvidenceId ?? null,
          actualCurrency: event.actualExpenditure?.currency ?? null,
          actualNumerator: event.actualExpenditure?.numerator ?? null,
          actualDenominator: event.actualExpenditure?.denominator ?? null,
        });
        inserted += 1;
        if (event.attribution) writeAttribution.run(naturalKey, event.attribution.parserId, event.attribution.parserVersion, event.attribution.evidenceClass, event.attribution.role);
      } else if (existing.raw_hash !== rawHash) {
        const enrichment = antigravityEnrichment(event, existing, rawHash);
        if (enrichment) {
          enrichStmt.run(event.projectId, event.reasoningEffort, rawHash, nowIso, naturalKey);
          const attribution = enrichment.effortAttribution;
          if (attribution) writeAttribution.run(naturalKey, attribution.parserId, attribution.parserVersion, attribution.evidenceClass, attribution.role);
          for (const hash of enrichment.resolvedHashes) resolveConflict.run(naturalKey, hash);
          updated += 1;
          continue;
        }
        recordConflict.run(naturalKey, rawHash, JSON.stringify({
          startedAt: event.startedAt, completedAt: event.completedAt, reasoningEffort: event.reasoningEffort,
          model: event.model, provider: event.provider, account: event.account,
          inputTokens: event.inputTokens, reasoningTokens: event.reasoningTokens, visibleOutputTokens: event.visibleOutputTokens,
          attribution: event.attribution ?? null,
          billingEvidenceId: event.billingEvidenceId ?? null,
          actualExpenditure: event.actualExpenditure ?? null,
        }));
        conflicts += 1;
      } else {
        unchanged += 1;
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { inserted, updated, unchanged, conflicts };
};

export const loadPerformanceEvents = (db: DatabaseSync, filter: PerfFilter = {}): StoredPerformanceEvent[] => {
  if (!hasPerfTable(db)) return [];
  const attributionPresent = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'performance_attribution'").get() as { present?: number } | undefined;
  const conflictPresent = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'performance_conflicts'").get() as { present?: number } | undefined;
  const conditions: string[] = [];
  const params: Record<string, string> = {};
  const window = filter.rolling24h;
  if (window) conditions.push('completed_at IS NOT NULL');
  if (filter.from) {
    conditions.push('period_key >= $from');
    params['from'] = filter.from;
  }
  if (filter.to) {
    conditions.push('period_key <= $to');
    params['to'] = filter.to;
  }
  if (filter.agents && filter.agents.length > 0) {
    conditions.push(`agent IN (${filter.agents.map((_, i) => `$agent${i}`).join(', ')})`);
    filter.agents.forEach((a, i) => {
      params[`agent${i}`] = a;
    });
  }
  if (filter.models && filter.models.length > 0) {
    conditions.push(`model IN (${filter.models.map((_, i) => `$model${i}`).join(', ')})`);
    filter.models.forEach((m, i) => {
      params[`model${i}`] = m;
    });
  }
  if (filter.projects && filter.projects.length > 0) {
    conditions.push(`project_id IN (${filter.projects.map((_, i) => `$project${i}`).join(', ')})`);
    filter.projects.forEach((p, i) => {
      params[`project${i}`] = p;
    });
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const billingPresent = db.prepare("SELECT 1 AS present FROM pragma_table_info('performance_events') WHERE name = 'billing_evidence_id'").get() as { present?: number } | undefined;
  const billingSql = billingPresent?.present === 1
    ? 'billing_evidence_id, actual_currency, actual_numerator, actual_denominator,'
    : 'NULL AS billing_evidence_id, NULL AS actual_currency, NULL AS actual_numerator, NULL AS actual_denominator,';
  const attributionSql = attributionPresent?.present === 1
    ? `a.parser_id, a.parser_version, a.evidence_class, a.usage_role FROM performance_events LEFT JOIN performance_attribution a ON a.natural_key = performance_events.natural_key`
    : `NULL AS parser_id, NULL AS parser_version, NULL AS evidence_class, NULL AS usage_role FROM performance_events`;
  const statement = db
    .prepare(
      `SELECT
        id, performance_events.natural_key, source_id, agent, provider, account, project_id, session_key, event_seq,
        model, reasoning_effort, period_key, started_at, completed_at, measurement_kind,
        ttft_ms, reasoning_duration_ms, generation_duration_ms, e2e_latency_ms,
        visible_output_tokens, reasoning_tokens, input_tokens, cache_read_tokens,
        context_used_tokens, context_window_tokens, compacted_count, api_call_count,
        provenance, confidence, raw_hash, updated_at,
        ${billingSql}
        ${attributionSql}
      ${where}
      ORDER BY COALESCE(started_at, period_key) DESC, id DESC`,
    );
  const rows = window ? (() => {
    const start = Date.parse(window.start), end = Date.parse(window.end);
    const selected: Array<Record<string, unknown>> = [];
    for (const row of statement.iterate(params)) {
      const stamp = parseSourceInstant(row['completed_at'] as string);
      if (stamp !== undefined && stamp >= start && stamp <= end) selected.push(row);
    }
    return selected;
  })() : statement.all(params);
  const conflictRows = conflictPresent?.present === 1
    ? db.prepare('SELECT natural_key, conflict_facts FROM performance_conflicts').all() as Array<{ natural_key: string; conflict_facts: string }>
    : [];
  const conflictsByKey = new Map<string, string[]>();
  for (const row of conflictRows) conflictsByKey.set(row.natural_key, [...(conflictsByKey.get(row.natural_key) ?? []), row.conflict_facts]);

  return rows.map((r) => ({
    id: Number(r['id']),
    naturalKey: String(r['natural_key']),
    sourceId: r['source_id'] as PerformanceEventInput['sourceId'],
    agent: String(r['agent']),
    provider: r['provider'] === null ? null : String(r['provider']),
    account: r['account'] === null ? null : String(r['account']),
    projectId: r['project_id'] === null ? null : String(r['project_id']),
    sessionKey: String(r['session_key']),
    eventSeq: String(r['event_seq']),
    model: r['model'] === null ? null : String(r['model']),
    reasoningEffort: r['reasoning_effort'] === null ? null : String(r['reasoning_effort']),
    periodKey: String(r['period_key']),
    startedAt: r['started_at'] === null ? null : String(r['started_at']),
    completedAt: r['completed_at'] === null ? null : String(r['completed_at']),
    measurementKind: r['measurement_kind'] as PerformanceMeasurementKind,
    ttftMs: typeof r['ttft_ms'] === 'number' ? r['ttft_ms'] : null,
    reasoningDurationMs: typeof r['reasoning_duration_ms'] === 'number' ? r['reasoning_duration_ms'] : null,
    generationDurationMs: typeof r['generation_duration_ms'] === 'number' ? r['generation_duration_ms'] : null,
    e2eLatencyMs: typeof r['e2e_latency_ms'] === 'number' ? r['e2e_latency_ms'] : null,
    visibleOutputTokens: typeof r['visible_output_tokens'] === 'number' ? r['visible_output_tokens'] : null,
    reasoningTokens: typeof r['reasoning_tokens'] === 'number' ? r['reasoning_tokens'] : null,
    inputTokens: typeof r['input_tokens'] === 'number' ? r['input_tokens'] : null,
    cacheReadTokens: typeof r['cache_read_tokens'] === 'number' ? r['cache_read_tokens'] : null,
    contextUsedTokens: typeof r['context_used_tokens'] === 'number' ? r['context_used_tokens'] : null,
    contextWindowTokens: typeof r['context_window_tokens'] === 'number' ? r['context_window_tokens'] : null,
    // Hermes attaches cumulative/session counts to its first observed turn.
    // The completion timestamp proves the latency sample, not those counts.
    compactedCount: !(window && r['source_id'] === 'hermes-perf') && typeof r['compacted_count'] === 'number' ? r['compacted_count'] : null,
    apiCallCount: !(window && r['source_id'] === 'hermes-perf') && typeof r['api_call_count'] === 'number' ? r['api_call_count'] : null,
    provenance: r['provenance'] as PerformanceProvenance,
    confidence: r['confidence'] === 'medium' ? 'medium' : 'high',
    ...(typeof r['billing_evidence_id'] === 'string' ? { billingEvidenceId: String(r['billing_evidence_id']) } : {}),
    ...(r['actual_currency'] === 'USD' || r['actual_currency'] === 'INR' ? { actualExpenditure: {
      currency: r['actual_currency'],
      numerator: String(r['actual_numerator']),
      denominator: String(r['actual_denominator']),
    } } : {}),
    ...(typeof r['parser_id'] === 'string' ? { attribution: {
      parserId: String(r['parser_id']),
      parserVersion: String(r['parser_version']),
      evidenceClass: r['evidence_class'] === 'session_setting' || r['evidence_class'] === 'segment_setting' || r['evidence_class'] === 'effective_request' || r['evidence_class'] === 'model_usage' ? r['evidence_class'] : null,
      role: r['usage_role'] === 'main' || r['usage_role'] === 'delegated' || r['usage_role'] === 'auxiliary' ? r['usage_role'] : null,
    } } : {}),
    ...(conflictsByKey.get(String(r['natural_key'])) ? { conflictPayloads: conflictsByKey.get(String(r['natural_key'])) } : {}),
    rawHash: String(r['raw_hash']),
    updatedAt: String(r['updated_at']),
  }));
};
