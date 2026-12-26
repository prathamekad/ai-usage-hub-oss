/**
 * Read-only reader for OpenCode's local session storage.
 *
 * OpenCode keeps its data under `$XDG_DATA_HOME/opencode` (`~/.local/share/opencode`
 * on every platform). Three storage generations exist and all are read:
 *  - `storage/message/<sessionID>/<messageID>.json` files (1.x file storage);
 *  - `opencode*.db` table `message` with a JSON `data` column (1.x SQLite);
 *  - `opencode*.db` table `session_message` with a JSON `data` column (2.x).
 * 2.x copies older messages into its tables under their original ids, so every
 * message is counted once by id across all generations.
 *
 * Only assistant usage fields are read: role, model/provider ids, `cost`,
 * `tokens.{input,output,reasoning,cache.read,cache.write}`, `time.created`
 * and `path.{root,cwd}`. In SQLite they are extracted with `json_extract`, so
 * message parts and prompts never leave the database. `auth.json` next to the
 * storage is never opened.
 */

import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ReadFailureTally, findFiles, readJsonFile, tableColumns, withReadOnlySqlite } from '../local-fs.ts';
import { asRecord } from '../local-usage.ts';

/** Raw usage fields of one stored message, before validation. */
export interface OpenCodeMessageFields {
  readonly id: unknown;
  readonly sessionId: unknown;
  readonly role: unknown;
  readonly model: unknown;
  readonly provider: unknown;
  readonly cost: unknown;
  readonly input: unknown;
  readonly output: unknown;
  readonly reasoning: unknown;
  readonly cacheRead: unknown;
  readonly cacheWrite: unknown;
  readonly created: unknown;
  readonly root: unknown;
  readonly cwd: unknown;
}

export interface OpenCodeReadResult {
  readonly messages: readonly OpenCodeMessageFields[];
  readonly databases: number;
  readonly files: number;
}

export const OPENCODE_ROW_LIMIT = 500_000;
const MESSAGE_FILE_BYTES = 4 * 1024 * 1024;
const MESSAGE_TABLES = ['message', 'session_message'] as const;

const messageQuery = (table: (typeof MESSAGE_TABLES)[number], columns: ReadonlySet<string>): string => {
  const session = columns.has('session_id') ? 'session_id' : 'NULL';
  const created = columns.has('time_created') ? 'time_created' : 'NULL';
  // Table and column names come from the constant allowlists above, never from the database.
  return `
    SELECT id,
      COALESCE(${session}, json_extract(doc, '$.sessionID')) AS session_id,
      json_extract(doc, '$.role') AS role,
      COALESCE(json_extract(doc, '$.modelID'), json_extract(doc, '$.model.id')) AS model,
      COALESCE(json_extract(doc, '$.providerID'), json_extract(doc, '$.model.providerID')) AS provider,
      json_extract(doc, '$.cost') AS cost,
      json_extract(doc, '$.tokens.input') AS input_tokens,
      json_extract(doc, '$.tokens.output') AS output_tokens,
      json_extract(doc, '$.tokens.reasoning') AS reasoning_tokens,
      json_extract(doc, '$.tokens.cache.read') AS cache_read_tokens,
      json_extract(doc, '$.tokens.cache.write') AS cache_write_tokens,
      COALESCE(json_extract(doc, '$.time.created'), ${created}) AS created,
      json_extract(doc, '$.path.root') AS root,
      json_extract(doc, '$.path.cwd') AS cwd
    FROM (SELECT id, ${session}, ${created}, CAST(data AS TEXT) AS doc FROM ${table} LIMIT ?)
    WHERE json_valid(doc) AND json_type(doc, '$.tokens') = 'object'`;
};

const rowFields = (row: Record<string, unknown>): OpenCodeMessageFields => ({
  id: row['id'],
  sessionId: row['session_id'],
  role: row['role'],
  model: row['model'],
  provider: row['provider'],
  cost: row['cost'],
  input: row['input_tokens'],
  output: row['output_tokens'],
  reasoning: row['reasoning_tokens'],
  cacheRead: row['cache_read_tokens'],
  cacheWrite: row['cache_write_tokens'],
  created: row['created'],
  root: row['root'],
  cwd: row['cwd'],
});

const readDatabase = (db: DatabaseSync, limit: number): { messages: OpenCodeMessageFields[]; capped: boolean } => {
  const messages: OpenCodeMessageFields[] = [];
  let capped = false;
  for (const table of MESSAGE_TABLES) {
    const columns = tableColumns(db, table);
    if (!columns.has('id') || !columns.has('data')) continue;
    const rows = db.prepare(messageQuery(table, columns)).all(limit + 1);
    capped ||= rows.length > limit;
    messages.push(...rows.slice(0, limit).map(rowFields));
  }
  return { messages, capped };
};

const fileFields = (value: unknown, fallbackSessionId: string): OpenCodeMessageFields | undefined => {
  const info = asRecord(value);
  const tokens = asRecord(info?.['tokens']);
  if (info === undefined || tokens === undefined) return undefined;
  const model = asRecord(info['model']);
  const cache = asRecord(tokens['cache']);
  const time = asRecord(info['time']);
  const location = asRecord(info['path']);
  return {
    id: info['id'],
    sessionId: info['sessionID'] ?? fallbackSessionId,
    role: info['role'],
    model: info['modelID'] ?? model?.['id'],
    provider: info['providerID'] ?? model?.['providerID'],
    cost: info['cost'],
    input: tokens['input'],
    output: tokens['output'],
    reasoning: tokens['reasoning'],
    cacheRead: cache?.['read'],
    cacheWrite: cache?.['write'],
    created: time?.['created'],
    root: location?.['root'],
    cwd: location?.['cwd'],
  };
};

/** Reads one data root; unreadable inputs are counted into ailures. */
export const readOpenCodeRoot = (
  dataRoot: string,
  failures: ReadFailureTally,
  options: { readonly rowLimit?: number; readonly maxFiles?: number } = {},
): OpenCodeReadResult => {
  const messages: OpenCodeMessageFields[] = [];
  const databases = findFiles(dataRoot, { include: (name) => /^opencode.*\.db$/i.test(name), maxDepth: 0 }).files;
  for (const database of databases) {
    const read = withReadOnlySqlite(database, (db) => readDatabase(db, options.rowLimit ?? OPENCODE_ROW_LIMIT));
    if (!read.ok) {
      failures.add(read.reason);
      continue;
    }
    if (read.value.capped) failures.add('capped');
    messages.push(...read.value.messages);
  }

  const found = findFiles(path.join(dataRoot, 'storage', 'message'), {
    include: (name) => name.endsWith('.json'),
    maxDepth: 1,
    maxFiles: options.maxFiles ?? 100_000,
  });
  if (found.truncated) failures.add('capped');
  for (const file of found.files) {
    const read = readJsonFile(file, MESSAGE_FILE_BYTES);
    if (!read.ok) {
      failures.add(read.reason);
      continue;
    }
    const fields = fileFields(read.value, path.basename(path.dirname(file)));
    if (fields !== undefined) messages.push(fields);
  }
  return { messages, databases: databases.length, files: found.files.length };
};
