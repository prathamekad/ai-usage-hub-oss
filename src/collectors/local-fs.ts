/**
 * Bounded, read-only access to local AI tool history.
 *
 * Every native local collector goes through this module so the same limits
 * apply everywhere:
 *  - candidate paths are rooted at `context.home`; when a home is injected the
 *    process environment is ignored unless an environment is injected too, so
 *    a test home can never be redirected to the real profile;
 *  - directory walks never follow symbolic links, stop at a file cap and skip
 *    files whose names suggest credentials;
 *  - whole-file reads have a byte cap, JSONL is streamed with a per-line cap,
 *    so a huge or malformed log can neither exhaust memory nor stall a run;
 *  - SQLite is opened with `readOnly: true` plus `query_only`, and tables whose
 *    names suggest credentials are never inspected or queried.
 */

import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CollectorContext } from './types.ts';

const MIB = 1024 * 1024;

export const LOCAL_LIMITS = {
  /** Whole-file JSON reads. */
  maxFileBytes: 32 * MIB,
  /** Streamed JSONL files; reading stops (and is reported) past this point. */
  maxStreamBytes: 512 * MIB,
  /** A single JSONL line; longer lines are skipped and counted. */
  maxLineBytes: 16 * MIB,
  maxFiles: 2_000,
  maxDepth: 6,
} as const;

export interface LocalEnvironmentOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

export interface LocalEnvironment {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}

export const localEnvironment = (
  context: CollectorContext,
  options: LocalEnvironmentOptions = {},
): LocalEnvironment => ({
  home: context.home ?? homedir(),
  env: options.env ?? (context.home === undefined ? process.env : {}),
  platform: options.platform ?? process.platform,
});

export const envPath = (local: LocalEnvironment, name: string): string | undefined => {
  const value = local.env[name]?.trim();
  return value ? value : undefined;
};

/** VS Code-style per-user configuration root (`%APPDATA%`, Application Support, XDG config). */
export const userConfigRoot = (local: LocalEnvironment): string => {
  if (local.platform === 'win32') return envPath(local, 'APPDATA') ?? path.join(local.home, 'AppData', 'Roaming');
  if (local.platform === 'darwin') return path.join(local.home, 'Library', 'Application Support');
  return envPath(local, 'XDG_CONFIG_HOME') ?? path.join(local.home, '.config');
};

/** XDG data home, which several CLIs use on every platform. */
export const xdgDataHome = (local: LocalEnvironment): string =>
  envPath(local, 'XDG_DATA_HOME') ?? path.join(local.home, '.local', 'share');

export const localAppData = (local: LocalEnvironment): string | undefined =>
  local.platform === 'win32' ? envPath(local, 'LOCALAPPDATA') ?? path.join(local.home, 'AppData', 'Local') : undefined;

const CREDENTIAL_NAME = /auth|credential|secret|oauth|token|keychain|vault/i;

/** File and table names that may hold credentials are never opened. */
export const isCredentialName = (name: string): boolean => CREDENTIAL_NAME.test(name);

export const directoryExists = (candidate: string): boolean => {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
};

export const fileExists = (candidate: string): boolean => {
  try {
    return lstatSync(candidate).isFile();
  } catch {
    return false;
  }
};

/** Existing directories, de-duplicated case-insensitively (Windows paths). */
export const existingDirectories = (candidates: readonly (string | undefined)[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const key = path.resolve(candidate).toLowerCase();
    if (seen.has(key) || !directoryExists(candidate)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
};

export interface FindFilesOptions {
  readonly include: (name: string) => boolean;
  readonly maxFiles?: number;
  readonly maxDepth?: number;
}

export interface FoundFiles {
  readonly files: readonly string[];
  /** True when the file cap stopped the walk; the result is incomplete. */
  readonly truncated: boolean;
}

export const findFiles = (root: string, options: FindFilesOptions): FoundFiles => {
  const maxFiles = options.maxFiles ?? LOCAL_LIMITS.maxFiles;
  const maxDepth = options.maxDepth ?? LOCAL_LIMITS.maxDepth;
  const files: string[] = [];
  let truncated = false;

  const visit = (directory: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      if (truncated) return;
      const full = path.join(directory, entry.name);
      // Dirent reports links as links, so a symlink can never lead the walk outside the tool's directory.
      if (entry.isDirectory()) {
        if (depth < maxDepth) visit(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || isCredentialName(entry.name) || !options.include(entry.name)) continue;
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      files.push(full);
    }
  };

  visit(root, 0);
  return { files, truncated };
};

/** `capped`: a file-count or byte limit stopped the read, so the input is incomplete. */
export type ReadFailure = 'missing' | 'too_large' | 'capped' | 'unreadable' | 'malformed' | 'locked' | 'corrupt';

export type BoundedRead<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: ReadFailure };

const failed = (reason: ReadFailure): { ok: false; reason: ReadFailure } => ({ ok: false, reason });

/** Counts unreadable inputs by reason for one machine-readable diagnostic. */
export class ReadFailureTally {
  readonly #counts = new Map<ReadFailure, number>();

  add(reason: ReadFailure): void {
    this.#counts.set(reason, (this.#counts.get(reason) ?? 0) + 1);
  }

  get total(): number {
    return [...this.#counts.values()].reduce((sum, count) => sum + count, 0);
  }

  describe(): string {
    return [...this.#counts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([reason, count]) => `${reason}=${count}`)
      .join(', ');
  }
}

export const readBoundedText = (file: string, maxBytes: number = LOCAL_LIMITS.maxFileBytes): BoundedRead<string> => {
  if (!fileExists(file)) return failed('missing');
  let descriptor: number;
  try {
    descriptor = openSync(file, 'r');
  } catch {
    return failed('unreadable');
  }
  try {
    const size = fstatSync(descriptor).size;
    if (size > maxBytes) return failed('too_large');
    const buffer = Buffer.alloc(size);
    const bytesRead = readSync(descriptor, buffer, 0, size, 0);
    return { ok: true, value: buffer.subarray(0, bytesRead).toString('utf8') };
  } catch {
    return failed('unreadable');
  } finally {
    closeSync(descriptor);
  }
};

export const readJsonFile = (file: string, maxBytes?: number): BoundedRead<unknown> => {
  const text = readBoundedText(file, maxBytes);
  if (!text.ok) return text;
  try {
    return { ok: true, value: JSON.parse(text.value) as unknown };
  } catch {
    return failed('malformed');
  }
};

export interface JsonLineOptions {
  readonly maxBytes?: number;
  readonly maxLineBytes?: number;
  /** Lines containing none of these texts are skipped unparsed, which keeps large logs cheap to scan. */
  readonly mustContain?: string | readonly string[];
}

export interface JsonLineStats {
  readonly lines: number;
  readonly malformed: number;
  readonly oversized: number;
  /** True when `maxBytes` stopped the read before the end of the file. */
  readonly truncated: boolean;
}

const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;

export const forEachJsonLine = async (
  file: string,
  onValue: (value: unknown) => void,
  options: JsonLineOptions = {},
): Promise<BoundedRead<JsonLineStats>> => {
  const maxBytes = options.maxBytes ?? LOCAL_LIMITS.maxStreamBytes;
  const maxLineBytes = options.maxLineBytes ?? LOCAL_LIMITS.maxLineBytes;
  const needles = options.mustContain === undefined
    ? undefined
    : (typeof options.mustContain === 'string' ? [options.mustContain] : options.mustContain).map((text) => Buffer.from(text, 'utf8'));
  if (!fileExists(file)) return failed('missing');

  let handle;
  try {
    handle = await open(file, 'r');
  } catch {
    return failed('unreadable');
  }

  const stats = { lines: 0, malformed: 0, oversized: 0, truncated: false };
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let skipping = false;

  const append = (part: Buffer): void => {
    if (skipping || part.length === 0) return;
    if (pendingBytes + part.length > maxLineBytes) {
      skipping = true;
      stats.oversized += 1;
      pending = [];
      pendingBytes = 0;
      return;
    }
    // The read buffer is reused, so a partial line must be copied out of it.
    pending.push(Buffer.from(part));
    pendingBytes += part.length;
  };

  const endLine = (): void => {
    const line = skipping || pendingBytes === 0 ? undefined : Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    skipping = false;
    if (line === undefined) return;
    // CRLF logs leave a carriage return before the newline; a bare one is a blank line.
    const text = line[line.length - 1] === CARRIAGE_RETURN ? line.subarray(0, line.length - 1) : line;
    if (text.length === 0) return;
    stats.lines += 1;
    if (needles !== undefined && needles.every((needle) => text.indexOf(needle) === -1)) return;
    let value: unknown;
    try {
      value = JSON.parse(text.toString('utf8'));
    } catch {
      stats.malformed += 1;
      return;
    }
    onValue(value);
  };

  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let consumed = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      consumed += bytesRead;
      if (consumed > maxBytes) {
        stats.truncated = true;
        break;
      }
      const view = chunk.subarray(0, bytesRead);
      let start = 0;
      for (let newline = view.indexOf(NEWLINE); newline !== -1; newline = view.indexOf(NEWLINE, start)) {
        append(view.subarray(start, newline));
        endLine();
        start = newline + 1;
      }
      append(view.subarray(start));
    }
    if (!stats.truncated) endLine();
    return { ok: true, value: stats };
  } catch {
    return failed('unreadable');
  } finally {
    await handle.close();
  }
};

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

const sqliteFailure = (error: unknown): ReadFailure => {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  if (code === SQLITE_BUSY || code === SQLITE_LOCKED) return 'locked';
  if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB) return 'corrupt';
  return 'unreadable';
};

/**
 * Runs `read` against a read-only connection and always closes it. Locked,
 * corrupt or unreadable databases become a failure reason instead of an
 * exception.
 */
export const withReadOnlySqlite = <T>(file: string, read: (db: DatabaseSync) => T): BoundedRead<T> => {
  if (!fileExists(file)) return failed('missing');
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (error) {
    return failed(sqliteFailure(error));
  }
  try {
    db.exec('PRAGMA query_only = ON');
    db.exec('PRAGMA busy_timeout = 1000');
    return { ok: true, value: read(db) };
  } catch (error) {
    return failed(sqliteFailure(error));
  } finally {
    db.close();
  }
};

const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const queryableTable = (table: string): boolean => SQL_IDENTIFIER.test(table) && !isCredentialName(table);

export const hasTable = (db: DatabaseSync, table: string): boolean => {
  if (!queryableTable(table)) return false;
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row !== undefined;
};

/** Lower-cased column names; empty for missing or credential-like tables. */
export const tableColumns = (db: DatabaseSync, table: string): ReadonlySet<string> => {
  if (!hasTable(db, table)) return new Set();
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all();
  return new Set(rows.flatMap((row) => (typeof row['name'] === 'string' ? [row['name'].toLowerCase()] : [])));
};
