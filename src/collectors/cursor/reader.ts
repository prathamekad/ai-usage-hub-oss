/**
 * Read-only reader for Cursor's global `state.vscdb`.
 *
 * Cursor keeps chat state as JSON documents in the `cursorDiskKV` table:
 * `composerData:<composerId>` per conversation and
 * `bubbleId:<composerId>:<bubbleId>` per message. Assistant bubbles (`type` 2)
 * carry `tokenCount.inputTokens` / `tokenCount.outputTokens` when Cursor
 * recorded them; recent versions often leave both at 0, which means "not
 * recorded", so those bubbles are counted but produce no usage.
 *
 * Privacy contract:
 *  - only `cursorDiskKV` is queried; the `ItemTable` (which holds Cursor's
 *    sign-in state) is never touched;
 *  - fields are extracted inside SQLite with `json_extract`, so message text,
 *    prompts and code never cross into this process;
 *  - row counts are capped so a very large database cannot exhaust memory.
 */

import type { DatabaseSync } from 'node:sqlite';
import { tableColumns, withReadOnlySqlite } from '../local-fs.ts';
import type { BoundedRead } from '../local-fs.ts';
import { readCount, readString, readTimestampMs } from '../local-usage.ts';

export const CURSOR_ROW_LIMIT = 250_000;

const ASSISTANT_BUBBLE = 2;

const BUBBLE_QUERY = `
  SELECT key,
    json_extract(doc, '$.type') AS bubble_type,
    json_extract(doc, '$.tokenCount.inputTokens') AS input_tokens,
    json_extract(doc, '$.tokenCount.outputTokens') AS output_tokens,
    json_extract(doc, '$.modelInfo.modelName') AS model,
    json_extract(doc, '$.createdAt') AS created_at
  FROM (SELECT key, CAST(value AS TEXT) AS doc FROM cursorDiskKV WHERE key LIKE 'bubbleId:%' LIMIT ?)
  WHERE json_valid(doc)`;

const COMPOSER_QUERY = `
  SELECT key,
    json_extract(doc, '$.modelConfig.modelName') AS model,
    json_extract(doc, '$.createdAt') AS created_at
  FROM (SELECT key, CAST(value AS TEXT) AS doc FROM cursorDiskKV WHERE key LIKE 'composerData:%' LIMIT ?)
  WHERE json_valid(doc)`;

export interface CursorRequest {
  readonly composerId: string;
  readonly timestampMs: number;
  readonly model: string | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface CursorReadResult {
  readonly supported: boolean;
  readonly requests: readonly CursorRequest[];
  readonly assistantMessages: number;
  /** Assistant messages without recorded token counters (absent or 0/0). */
  readonly unrecorded: number;
  /** Assistant messages with counters or timestamps that are not usable. */
  readonly invalid: number;
  /** True when the row cap stopped the read. */
  readonly capped: boolean;
}

interface Composer {
  readonly model: string | undefined;
  readonly createdAtMs: number | undefined;
}

const readComposers = (db: DatabaseSync, limit: number): Map<string, Composer> => {
  const composers = new Map<string, Composer>();
  for (const row of db.prepare(COMPOSER_QUERY).all(limit)) {
    const key = readString(row['key']);
    if (key === undefined) continue;
    composers.set(key.slice('composerData:'.length), {
      model: readString(row['model']),
      createdAtMs: readTimestampMs(row['created_at']),
    });
  }
  return composers;
};

type BubbleOutcome = CursorRequest | 'skip' | 'unrecorded' | 'invalid';

const bubbleOutcome = (row: Record<string, unknown>, composers: ReadonlyMap<string, Composer>): BubbleOutcome => {
  if (row['bubble_type'] !== ASSISTANT_BUBBLE) return 'skip';
  const rawInput = row['input_tokens'];
  const rawOutput = row['output_tokens'];
  if ((rawInput === null && rawOutput === null) || (rawInput === 0 && rawOutput === 0)) return 'unrecorded';
  const inputTokens = readCount(rawInput);
  const outputTokens = readCount(rawOutput);
  const composerId = readString(row['key'])?.split(':')[1];
  if (inputTokens === undefined || outputTokens === undefined || composerId === undefined) return 'invalid';
  const composer = composers.get(composerId);
  const timestampMs = readTimestampMs(row['created_at']) ?? composer?.createdAtMs;
  if (timestampMs === undefined) return 'invalid';
  return { composerId, timestampMs, model: readString(row['model']) ?? composer?.model, inputTokens, outputTokens };
};

export const readCursorUsage = (stateDbPath: string, limit: number = CURSOR_ROW_LIMIT): BoundedRead<CursorReadResult> =>
  withReadOnlySqlite(stateDbPath, (db) => {
    const columns = tableColumns(db, 'cursorDiskKV');
    if (!columns.has('key') || !columns.has('value')) {
      return { supported: false, requests: [], assistantMessages: 0, unrecorded: 0, invalid: 0, capped: false };
    }
    const composers = readComposers(db, limit);
    const rows = db.prepare(BUBBLE_QUERY).all(limit + 1);
    const capped = rows.length > limit;
    const requests: CursorRequest[] = [];
    let assistantMessages = 0;
    let unrecorded = 0;
    let invalid = 0;
    for (const row of rows.slice(0, limit)) {
      const outcome = bubbleOutcome(row, composers);
      if (outcome === 'skip') continue;
      assistantMessages += 1;
      if (outcome === 'unrecorded') unrecorded += 1;
      else if (outcome === 'invalid') invalid += 1;
      else requests.push(outcome);
    }
    return { supported: true, requests, assistantMessages, unrecorded, invalid, capped };
  });
