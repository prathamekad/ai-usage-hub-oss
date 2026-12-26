/**
 * Idempotent ingestion.
 *
 * Idempotency rule: one row per `natural_key` (source, agent, grain, period,
 * model, project, account, provider, channel). Re-running a collection inserts nothing, updates rows whose telemetry
 * changed (log files grow; costs get re-priced by ccusage) and otherwise leaves
 * rows untouched. Re-running the same fixture twice must be a no-op - that
 * invariant is covered by tests.
 */

import type { DatabaseSync } from 'node:sqlite';
import { naturalKey } from '../domain/records.ts';
import type { UsageRecord } from '../domain/records.ts';
import type { CollectStatus, Diagnostic } from '../collectors/types.ts';
import { INSERT_COLUMNS, recordToParams } from './rows.ts';
import type { SqlValue } from './rows.ts';

export interface SourceIdentity {
  readonly id: string;
  readonly kind: 'local_history' | 'provider_usage' | 'quota' | 'balance' | 'billing' | 'unknown';
  readonly collectorVersion?: string;
  /** Version of the upstream tool the collector wrapped (e.g. ccusage 20.0.24). */
  readonly upstreamVersion?: string;
  readonly detail?: string;
}

export interface IngestSummary {
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly deleted: number;
  readonly byAgent: Readonly<Record<string, number>>;
  readonly rejectedRegressions?: number;
}

export const upsertSource = (db: DatabaseSync, source: SourceIdentity, now = new Date().toISOString()): void => {
  db.prepare(
    `INSERT INTO sources (id, kind, collector_version, upstream_version, detail, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       kind = excluded.kind,
       collector_version = excluded.collector_version,
       upstream_version = excluded.upstream_version,
       detail = excluded.detail,
       last_seen_at = excluded.last_seen_at`,
  ).run(
    source.id,
    source.kind,
    source.collectorVersion ?? null,
    source.upstreamVersion ?? null,
    source.detail ?? null,
    now,
    now,
  );
};

export interface CollectRunInput {
  readonly sourceId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly status: string;
  readonly records: number;
  readonly diagnostics: readonly Diagnostic[];
}

export const recordCollectRun = (db: DatabaseSync, run: CollectRunInput): number => {
  const result = db
    .prepare(
      `INSERT INTO collect_runs (source_id, started_at, finished_at, status, records, diagnostics)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(run.sourceId, run.startedAt, run.finishedAt, run.status, run.records, JSON.stringify(run.diagnostics));
  return Number(result.lastInsertRowid);
};

const upsertProject = (db: DatabaseSync, record: UsageRecord, now: string): void => {
  if (!record.project) return;
  db.prepare(
    `INSERT INTO projects (project_id, label, basis, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET
       label = CASE WHEN projects.alias IS NULL THEN excluded.label ELSE projects.label END,
       last_seen_at = excluded.last_seen_at`,
  ).run(record.project.projectId, record.project.label, record.project.basis, now, now);
};

const buildInsert = (): string => {
  const placeholders = INSERT_COLUMNS.map((column) => `$${column}`).join(', ');
  return `INSERT INTO usage_observations (${INSERT_COLUMNS.join(', ')}) VALUES (${placeholders})`;
};

/**
 * Columns refreshed when an observation already exists. `natural_key` is the
 * conflict key, `source_id` identifies the source and `ingested_at` marks the
 * first time we saw the row, so none of them are rewritten on update.
 */
export const UPDATABLE_COLUMNS: readonly string[] = INSERT_COLUMNS.filter(
  (column) => !['natural_key', 'source_id', 'ingested_at'].includes(column),
);

const buildUpdate = (): string => {
  const assignments = UPDATABLE_COLUMNS.map((column) => `${column} = $${column}`).join(', ');
  return `UPDATE usage_observations SET ${assignments} WHERE natural_key = $natural_key`;
};

/**
 * node:sqlite rejects parameters that do not appear in the statement, so the
 * update path must pass exactly the columns the UPDATE statement references.
 */
export const updateParamsFor = (params: Record<string, SqlValue>): Record<string, SqlValue> => {
  const selected: Record<string, SqlValue> = { natural_key: params['natural_key'] ?? null };
  for (const column of UPDATABLE_COLUMNS) {
    const value = params[column];
    if (value === undefined) {
      throw new Error(`Missing parameter ${column} for update statement`);
    }
    selected[column] = value;
  }
  return selected;
};

export interface IngestOptions {
  /** Skip the change-detection read and always upsert (used by tests). */
  readonly force?: boolean;
  /**
   * When true (partial collection), never overwrite an existing row whose known
   * token component (including total) would regress or become unavailable.
   * Preserve the entire prior coherent observation; do not merge component maxima.
   */
  readonly preserveLargerTotals?: boolean;
  /**
   * Treat the supplied records as the complete successful snapshot for these
   * source/agent identities and delete stored observations no longer emitted.
   * Callers must only enable this after a complete collector run, never partial.
   */
  readonly pruneMissing?: { readonly sourceId: string; readonly agents: readonly string[] };
}

/**
 * Snapshot pruning is authorized only for a complete successful collector run.
 * Partial, empty, failed, or unavailable results must never delete cached rows.
 */
export const snapshotPruneOptions = (
  status: CollectStatus,
  records: readonly UsageRecord[],
): IngestOptions['pruneMissing'] => {
  if (status !== 'ok' || records.length === 0) return undefined;
  const agents = [...new Set(records.map((record) => record.agent))];
  if (agents.length === 0) return undefined;
  return { sourceId: records[0]!.sourceId, agents };
};

/**
 * Ingests records in a single transaction. Rows whose telemetry is unchanged
 * (same `raw_hash`) are left untouched; changed rows are updated in place.
 */
export const ingestRecords = (
  db: DatabaseSync,
  records: readonly UsageRecord[],
  options: IngestOptions = {},
): IngestSummary => {
  const now = new Date().toISOString();
  const insertSql = buildInsert();
  const updateSql = buildUpdate();
  const insert = db.prepare(insertSql);
  const update = db.prepare(updateSql);
  const findExisting = db.prepare('SELECT id, raw_hash, input_tokens, input_state, output_tokens, output_state, reasoning_tokens, reasoning_state, cache_read_tokens, cache_read_state, cache_write_tokens, cache_write_state, total_tokens, total_state FROM usage_observations WHERE natural_key = ?');

  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let deleted = 0;
  let rejectedRegressions = 0;
  const byAgent: Record<string, number> = {};

  db.exec('BEGIN');
  try {
    for (const record of records) {
      const key = naturalKey(record);
      const params = recordToParams(record, now);
      const existing = options.force
        ? undefined
        : (findExisting.get(key) as
            | { id: number; raw_hash: string } & Record<string, unknown>
            | undefined);

      for (const [name, value] of Object.entries(params)) {
        // node:sqlite accepts null/number/string/bigint; undefined must not leak.
        if (value === undefined) {
          throw new Error(`Undefined parameter ${name} for record ${key}`);
        }
      }

      if (existing === undefined) {
        insert.run(params as Record<string, SqlValue>);
        inserted += 1;
      } else if (
        options.preserveLargerTotals &&
        ['input', 'output', 'reasoning', 'cache_read', 'cache_write', 'total'].some((prefix) => {
          const previous = existing[prefix + '_tokens'];
          const incoming = params[prefix + '_tokens'];
          return existing[prefix + '_state'] === 'known' &&
            typeof previous === 'number' &&
            (params[prefix + '_state'] !== 'known' || typeof incoming !== 'number' || incoming < previous);
        })
      ) {
        rejectedRegressions += 1;
        unchanged += 1;
        continue;
      } else if (options.force || existing.raw_hash !== record.rawHash) {
        update.run(updateParamsFor(params));
        updated += 1;
      } else {
        unchanged += 1;
        continue;
      }
      byAgent[record.agent] = (byAgent[record.agent] ?? 0) + 1;
      upsertProject(db, record, now);
    }
    if (options.pruneMissing && options.pruneMissing.agents.length > 0) {
      const scope = options.pruneMissing;
      const currentKeys = new Set(
        records
          .filter((record) => record.sourceId === scope.sourceId && scope.agents.includes(record.agent))
          .map((record) => naturalKey(record)),
      );
      const placeholders = scope.agents.map(() => '?').join(', ');
      const existing = db
        .prepare(`SELECT natural_key FROM usage_observations WHERE source_id = ? AND agent IN (${placeholders})`)
        .all(scope.sourceId, ...scope.agents) as unknown as Array<{ natural_key: string }>;
      const remove = db.prepare('DELETE FROM usage_observations WHERE natural_key = ?');
      for (const row of existing) {
        if (currentKeys.has(row.natural_key)) continue;
        const result = remove.run(row.natural_key);
        deleted += Number(result.changes);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return { inserted, updated, unchanged, deleted, byAgent, ...(rejectedRegressions ? { rejectedRegressions } : {}) };
};

export const countObservations = (db: DatabaseSync): number => {
  const row = db.prepare('SELECT COUNT(*) AS n FROM usage_observations').get() as { n: number } | undefined;
  return row?.n ?? 0;
};
