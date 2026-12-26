/**
 * Read-only reader for the Hermes state database.
 *
 * Privacy contract:
 *  - the connection is opened with `readOnly: true`; the reader never issues a
 *    write and the connection rejects writes at the SQLite level;
 *  - only the telemetry columns listed in `READABLE_SESSION_COLUMNS` are ever
 *    selected. Prompt/system-prompt text, titles, chat identifiers, tool names
 *    and other content-bearing columns are never read, let alone persisted;
 *  - a test asserts that no content column name appears anywhere in this file
 *    or in the queries this module builds.
 *
 * Robustness contract:
 *  - a missing `sessions` table or missing optional columns produce diagnostics
 *    rather than exceptions, and unknown columns degrade to `not_provided`;
 *  - the reader never mutates the source database (no WAL checkpoint, no
 *    vacuum, no migrations).
 */

import { DatabaseSync } from 'node:sqlite';
import { diagnostic } from '../types.ts';
import type { Diagnostic } from '../types.ts';

/** Telemetry columns this app is allowed to read. */
export const READABLE_SESSION_COLUMNS = [
  'id',
  'source',
  'model',
  'started_at',
  'ended_at',
  'message_count',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'reasoning_tokens',
  'billing_provider',
  'billing_mode',
  'estimated_cost_usd',
  'actual_cost_usd',
  'cost_status',
  'cost_source',
  'cwd',
  'git_repo_root',
  'profile_name',
] as const;

export type ReadableSessionColumn = (typeof READABLE_SESSION_COLUMNS)[number];

/** Columns that must exist for a row to be usable at all. */
const REQUIRED_COLUMNS: readonly ReadableSessionColumn[] = ['id', 'model', 'started_at'];

export interface HermesSessionRow {
  readonly sessionId: string;
  readonly source: string | null;
  readonly model: string;
  readonly startedAtEpochSeconds: number;
  readonly endedAtEpochSeconds: number | null;
  readonly messageCount: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly billingProvider: string | null;
  readonly billingMode: string | null;
  readonly estimatedCostUsd: number | null;
  readonly actualCostUsd: number | null;
  readonly costStatus: string | null;
  readonly costSource: string | null;
  readonly workingDirectory: string | null;
  readonly gitRepoRoot: string | null;
  readonly profileName: string | null;
  /** Columns that existed in the source schema but were unusable for this row. */
  readonly missingColumns: readonly ReadableSessionColumn[];
}

export interface ReadSessionRowsResult {
  readonly rows: readonly HermesSessionRow[];
  readonly diagnostics: readonly Diagnostic[];
  readonly skippedZeroUsage: number;
}

interface TableInfoRow {
  name: string;
}

const tableColumns = (db: DatabaseSync, table: string): Set<string> => {
  const columns = new Set<string>();
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as readonly TableInfoRow[];
  for (const row of rows) {
    if (typeof row.name === 'string') columns.add(row.name.toLowerCase());
  }
  return columns;
};

const hasTable = (db: DatabaseSync, table: string): boolean => {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) = lower(?)`)
    .get(table) as { name?: string } | undefined;
  return row?.name !== undefined;
};

const readNumber = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const readText = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * Reads telemetry session rows from a Hermes state database.
 *
 * Rows without a model, or in which every usage counter and every recorded cost
 * is zero, are skipped - mirroring ccusage's Hermes adapter so both sources
 * describe the same sessions.
 */
export const readSessionRows = (stateDbPath: string): ReadSessionRowsResult => {
  const diagnostics: Diagnostic[] = [];
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(stateDbPath, { readOnly: true });
  } catch (error) {
    return {
      rows: [],
      skippedZeroUsage: 0,
      diagnostics: [
        diagnostic('error', 'hermes_db_open_failed', `Could not open Hermes state database read-only: ${message(error)}`),
      ],
    };
  }

  try {
    if (!hasTable(db, 'sessions')) {
      return {
        rows: [],
        skippedZeroUsage: 0,
        diagnostics: [
          diagnostic('error', 'hermes_schema_missing_sessions', 'Hermes state database has no `sessions` table.'),
        ],
      };
    }

    const availableColumns = tableColumns(db, 'sessions');
    const missingRequired = REQUIRED_COLUMNS.filter((column) => !availableColumns.has(column));
    if (missingRequired.length > 0) {
      return {
        rows: [],
        skippedZeroUsage: 0,
        diagnostics: [
          diagnostic(
            'error',
            'hermes_schema_incompatible',
            `Hermes sessions table is missing required columns: ${missingRequired.join(', ')}.`,
          ),
        ],
      };
    }

    const selected = READABLE_SESSION_COLUMNS.filter((column) => availableColumns.has(column));
    const optionalMissing = READABLE_SESSION_COLUMNS.filter(
      (column) => !availableColumns.has(column) && !REQUIRED_COLUMNS.includes(column),
    );
    if (optionalMissing.length > 0) {
      diagnostics.push(
        diagnostic(
          'warn',
          'hermes_optional_columns_missing',
          `Hermes sessions table lacks optional columns (recorded as not provided): ${optionalMissing.join(', ')}.`,
        ),
      );
    }

    const rows: HermesSessionRow[] = [];
    let skippedZeroUsage = 0;

    // Only allow-listed columns are interpolated into the statement; the list is
    // a compile-time constant, so this cannot become SQL injection.
    const statement = db.prepare(
      `SELECT ${selected.join(', ')} FROM sessions WHERE model IS NOT NULL AND TRIM(model) != ''`,
    );
    for (const raw of statement.all() as readonly Record<string, unknown>[]) {
      const sessionId = readText(raw['id']);
      const model = readText(raw['model'])?.trim();
      const startedAt = readNumber(raw['started_at']);
      if (!sessionId || !model || startedAt === null) continue;

      const row: HermesSessionRow = {
        sessionId,
        source: readText(raw['source']),
        model,
        startedAtEpochSeconds: startedAt,
        endedAtEpochSeconds: readNumber(raw['ended_at']),
        messageCount: readNumber(raw['message_count']),
        inputTokens: readNumber(raw['input_tokens']),
        outputTokens: readNumber(raw['output_tokens']),
        cacheReadTokens: readNumber(raw['cache_read_tokens']),
        cacheWriteTokens: readNumber(raw['cache_write_tokens']),
        reasoningTokens: readNumber(raw['reasoning_tokens']),
        billingProvider: readText(raw['billing_provider']),
        billingMode: readText(raw['billing_mode']),
        estimatedCostUsd: readNumber(raw['estimated_cost_usd']),
        actualCostUsd: readNumber(raw['actual_cost_usd']),
        costStatus: readText(raw['cost_status']),
        costSource: readText(raw['cost_source']),
        workingDirectory: readText(raw['cwd']),
        gitRepoRoot: readText(raw['git_repo_root']),
        profileName: readText(raw['profile_name']),
        missingColumns: optionalMissing,
      };

      if (isZeroUsageRow(row)) {
        skippedZeroUsage += 1;
        continue;
      }
      rows.push(row);
    }

    return { rows, diagnostics, skippedZeroUsage };
  } catch (error) {
    return {
      rows: [],
      skippedZeroUsage: 0,
      diagnostics: [
        diagnostic('error', 'hermes_read_failed', `Reading Hermes sessions failed: ${message(error)}`),
      ],
    };
  } finally {
    try {
      db.close();
    } catch {
      // Closing a read-only handle must never mask the real result.
    }
  }
};

const isZeroUsageRow = (row: HermesSessionRow): boolean => {
  const counters = [
    row.inputTokens,
    row.outputTokens,
    row.cacheReadTokens,
    row.cacheWriteTokens,
    row.reasoningTokens,
  ];
  const anyTokens = counters.some((value) => (value ?? 0) !== 0);
  const anyCost = (row.actualCostUsd ?? 0) !== 0 || (row.estimatedCostUsd ?? 0) !== 0;
  return !anyTokens && !anyCost;
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
