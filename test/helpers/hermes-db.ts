/**
 * Synthetic Hermes state database fixtures.
 *
 * The database is created fresh in a temporary directory for every test using
 * the same column names the real Hermes `sessions` table uses, populated with
 * hand-written synthetic rows. No real user data is ever copied into fixtures.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface SyntheticSession {
  id: string;
  source?: string;
  model?: string | null;
  started_at?: number;
  ended_at?: number | null;
  message_count?: number;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  reasoning_tokens?: number | null;
  billing_provider?: string | null;
  billing_mode?: string | null;
  estimated_cost_usd?: number | null;
  actual_cost_usd?: number | null;
  cost_status?: string | null;
  cost_source?: string | null;
  cwd?: string | null;
  git_repo_root?: string | null;
  profile_name?: string | null;
}

export const FULL_SESSION_COLUMNS = [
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

export interface SyntheticDbOptions {
  /** Columns to omit, to simulate schema drift in older/newer Hermes versions. */
  readonly omitColumns?: readonly string[];
  /** Also create a content-bearing column that must never be read by the app. */
  readonly withContentColumns?: boolean;
  /** Skip creating the sessions table entirely. */
  readonly omitSessionsTable?: boolean;
}

export interface SyntheticDb {
  readonly directory: string;
  readonly dbPath: string;
  cleanup(): void;
}

export const createSyntheticHermesDb = (
  sessions: readonly SyntheticSession[],
  options: SyntheticDbOptions = {},
): SyntheticDb => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-hermes-'));
  const dbPath = path.join(directory, 'state.db');
  const db = new DatabaseSync(dbPath);

  if (!options.omitSessionsTable) {
    const omit = new Set(options.omitColumns ?? []);
    const columnDefs: string[] = [
      'id TEXT PRIMARY KEY',
      'source TEXT NOT NULL',
    ];
    const typeFor = (column: string): string => {
      if (['model', 'billing_provider', 'billing_mode', 'cost_status', 'cost_source', 'cwd', 'git_repo_root', 'profile_name'].includes(column)) {
        return 'TEXT';
      }
      if (column === 'started_at') return 'REAL NOT NULL';
      if (column.endsWith('_tokens') || column.startsWith('estimated_cost') || column.startsWith('actual_cost')) return 'INTEGER';
      return 'TEXT';
    };
    for (const column of FULL_SESSION_COLUMNS.slice(2)) {
      if (omit.has(column)) continue;
      columnDefs.push(`${column} ${typeFor(column)}`);
    }
    if (options.withContentColumns) {
      // Columns that exist in the real database and must never be read by AI Usage Hub.
      columnDefs.push('system_prompt TEXT', 'title TEXT', 'last_activity_description TEXT');
    }
    db.exec(`CREATE TABLE sessions (${columnDefs.join(', ')})`);

    const writable = FULL_SESSION_COLUMNS.filter((column) => !omit.has(column));
    const placeholders = writable.map(() => '?').join(', ');
    const insert = db.prepare(`INSERT INTO sessions (${writable.join(', ')}) VALUES (${placeholders})`);
    for (const session of sessions) {
      const values = writable.map((column) => {
        const value = (session as unknown as Record<string, unknown>)[column];
        return value === undefined ? null : value;
      });
      insert.run(...(values as never[]));
    }
  }
  db.close();

  return {
    directory,
    dbPath,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
};

/** Two sessions used across tests: one priced, one with unknown cost and reasoning. */
export const sampleSessions = (): SyntheticSession[] => [
  {
    id: 'sess-a',
    source: 'cli',
    model: 'gpt-6-sol',
    started_at: 1_756_000_000, // 2025-08-24T01:46:40Z
    ended_at: 1_756_000_600,
    message_count: 4,
    input_tokens: 1000,
    output_tokens: 200,
    cache_read_tokens: 5000,
    cache_write_tokens: 100,
    reasoning_tokens: 50,
    billing_provider: 'openai-codex',
    billing_mode: 'subscription_included',
    estimated_cost_usd: 0.75,
    actual_cost_usd: null,
    cost_status: 'estimated',
    cost_source: 'official_docs_snapshot',
    cwd: 'C:/work/projects/alpha',
    git_repo_root: null,
    profile_name: 'default',
  },
  {
    id: 'sess-b',
    source: 'subagent',
    model: 'grok-4.6',
    started_at: 1_756_020_000,
    ended_at: null,
    message_count: 2,
    input_tokens: null,
    output_tokens: 10,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: null,
    billing_provider: 'b-ai',
    billing_mode: null,
    estimated_cost_usd: null,
    actual_cost_usd: 1.25,
    cost_status: 'unknown',
    cost_source: 'none',
    cwd: 'C:/work/projects/beta',
    git_repo_root: 'C:/work/projects/beta',
    profile_name: 'default',
  },
];
