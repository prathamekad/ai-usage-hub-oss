/**
 * SQLite storage bootstrap.
 *
 * Choice of SQLite: local-first, single file, transactional, and available in
 * Node without native modules via `node:sqlite`. The database file lives in the
 * app data directory (see config.ts) and is git-ignored by convention (`*.db`).
 */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './schema.ts';
import type { Migration } from './schema.ts';
import { ensurePerformanceTables } from './perf-store.ts';

export interface OpenDatabaseOptions {
  readonly file: string;
  readonly createDirectories?: boolean;
}

export interface DatabaseHandle {
  readonly db: DatabaseSync;
  close(): void;
}

export const openDatabase = (options: OpenDatabaseOptions): DatabaseHandle => {
  const directory = path.dirname(options.file);
  if (options.createDirectories !== false && directory.length > 0 && directory !== '.') {
    mkdirSync(directory, { recursive: true });
  }
  const db = new DatabaseSync(options.file);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    migrate(db);
    ensurePerformanceTables(db);
    return {
      db,
      close: () => db.close(),
    };
  } catch (error) {
    // A corrupt/incompatible database can fail after DatabaseSync has opened
    // the file but before the runtime receives a handle. Close that partial
    // owner before rethrowing so recovery can inspect/copy/remove the untouched
    // file and Windows does not retain a leaked lock.
    try {
      db.close();
    } catch {
      // Preserve the initialization failure; closing is best-effort here.
    }
    throw error;
  }
};

export const appliedMigrations = (db: DatabaseSync): number[] => {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
  );
  const rows = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as unknown as Array<{
    version: number;
  }>;
  return rows.map((row) => row.version);
};

/** Applies pending migrations in order. Idempotent and safe to re-run. */
export const migrate = (db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS, now = () => new Date().toISOString()): number[] => {
  const applied = new Set(appliedMigrations(db));
  const newlyApplied: number[] = [];
  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;
    db.exec('BEGIN');
    try {
      for (const statement of migration.statements) {
        db.exec(statement);
      }
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        now(),
      );
      db.exec('COMMIT');
      newlyApplied.push(migration.version);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return newlyApplied;
};
