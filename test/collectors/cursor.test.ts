import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { CursorLocalCollector, cursorStateDbPath } from '../../src/collectors/cursor/collector.ts';
import { localEnvironment } from '../../src/collectors/local-fs.ts';
import { known, notProvided, valueOf } from '../../src/domain/availability.ts';
import { tokenCounts } from '../../src/domain/tokens.ts';
import { RECORDED_AT, byGrain, withSyntheticHome } from './helpers.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SIGN_IN_SENTINEL = 'SYNTHETIC-SIGN-IN-VALUE-must-never-be-read';
const PROMPT_SENTINEL = 'SYNTHETIC-PROMPT-must-never-be-read';

interface Bubble {
  readonly composerId: string;
  readonly bubbleId: string;
  readonly type: 1 | 2;
  readonly tokenCount?: { inputTokens: number; outputTokens: number };
  readonly model?: string;
  readonly createdAt?: string;
}

const createStateDb = (home: string, bubbles: readonly Bubble[], options: { kv?: boolean } = {}): string => {
  const file = cursorStateDbPath(localEnvironment({ home }, { platform: 'win32' }));
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursorAuth/signInState', SIGN_IN_SENTINEL);
    if (options.kv === false) return file;
    db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    const insert = db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
    insert.run('composerData:composer-a', JSON.stringify({ composerId: 'composer-a', createdAt: Date.parse('2026-02-01T08:00:00Z'), modelConfig: { modelName: 'claude-4.5-sonnet' } }));
    insert.run('bubbleId:composer-a:broken', '{"type": 2, "tokenCount":');
    for (const bubble of bubbles) {
      insert.run(`bubbleId:${bubble.composerId}:${bubble.bubbleId}`, JSON.stringify({
        type: bubble.type,
        bubbleId: bubble.bubbleId,
        text: PROMPT_SENTINEL,
        ...(bubble.tokenCount === undefined ? {} : { tokenCount: bubble.tokenCount }),
        modelInfo: bubble.model === undefined ? null : { modelName: bubble.model },
        ...(bubble.createdAt === undefined ? {} : { createdAt: bubble.createdAt }),
      }));
    }
    return file;
  } finally {
    db.close();
  }
};

const collect = (home: string) =>
  new CursorLocalCollector({ platform: 'win32', recordedAt: RECORDED_AT }).collect({ home, timeZone: 'UTC' });

test('reports unavailable when Cursor is not installed', async () => {
  await withSyntheticHome(async ({ home }) => {
    const result = await collect(home);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.diagnostics[0]?.code, 'cursor_not_found');
  });
});

test('reads recorded assistant token counters and never the sign-in table or message text', async () => {
  await withSyntheticHome(async ({ home }) => {
    createStateDb(home, [
      { composerId: 'composer-a', bubbleId: 'u1', type: 1, tokenCount: { inputTokens: 999, outputTokens: 999 }, createdAt: '2026-02-01T08:00:01Z' },
      { composerId: 'composer-a', bubbleId: 'a1', type: 2, tokenCount: { inputTokens: 1200, outputTokens: 300 }, model: 'gpt-5', createdAt: '2026-02-01T08:00:05Z' },
      { composerId: 'composer-a', bubbleId: 'a2', type: 2, tokenCount: { inputTokens: 800, outputTokens: 200 }, createdAt: '2026-02-01T09:00:00Z' },
      { composerId: 'composer-a', bubbleId: 'a3', type: 2, tokenCount: { inputTokens: 0, outputTokens: 0 }, createdAt: '2026-02-01T09:05:00Z' },
      { composerId: 'composer-a', bubbleId: 'a4', type: 2, createdAt: '2026-02-01T09:06:00Z' },
      { composerId: 'composer-a', bubbleId: 'a5', type: 2, tokenCount: { inputTokens: -1, outputTokens: 5 }, createdAt: '2026-02-01T09:07:00Z' },
    ]);
    const result = await collect(home);
    assert.equal(result.status, 'ok');

    const daily = byGrain(result.data, 'daily');
    assert.deepEqual(daily.map((record) => valueOf(record.model)), ['claude-4.5-sonnet', 'gpt-5']);
    const composerModel = daily.find((record) => valueOf(record.model) === 'claude-4.5-sonnet')!;
    assert.deepEqual(composerModel.tokens, tokenCounts({
      input: known(800),
      output: known(200),
      reasoning: notProvided(),
      cacheRead: notProvided(),
      cacheWrite: notProvided(),
      total: known(1000),
    }));
    assert.equal(composerModel.agent, 'cursor');
    assert.equal(composerModel.collectorPriority, 15);
    assert.equal(composerModel.estimatedCost, null);
    assert.equal(byGrain(result.data, 'session').every((record) => record.periodKey === 'composer-a'), true);

    const codes = result.diagnostics.map((entry) => entry.code);
    assert.ok(codes.includes('cursor_token_counters_not_recorded'));
    assert.match(result.diagnostics.find((entry) => entry.code === 'cursor_messages_read')?.message ?? '', /Read 5 Cursor assistant message\(s\); 2 recorded/);
    assert.ok(codes.includes('cursor_messages_skipped'));

    const output = JSON.stringify(result);
    assert.equal(output.includes(SIGN_IN_SENTINEL), false);
    assert.equal(output.includes(PROMPT_SENTINEL), false);
  });
});

test('reader source never queries the sign-in table', () => {
  const source = readFileSync(path.join(appRoot, 'src', 'collectors', 'cursor', 'reader.ts'), 'utf8');
  const queries = [...source.matchAll(/`([^`]*SELECT[^`]*)`/g)].map((match) => match[1] ?? '');
  assert.equal(queries.length, 2);
  for (const query of queries) {
    assert.match(query, /FROM cursorDiskKV/);
    assert.equal(/ItemTable|cursorAuth/i.test(query), false);
  }
});

test('messages without recorded counters are empty, not estimated', async () => {
  await withSyntheticHome(async ({ home }) => {
    createStateDb(home, [
      { composerId: 'composer-a', bubbleId: 'a1', type: 2, tokenCount: { inputTokens: 0, outputTokens: 0 }, createdAt: '2026-02-01T08:00:05Z' },
    ]);
    const result = await collect(home);
    assert.equal(result.status, 'empty');
    assert.deepEqual(result.data, []);
    assert.ok(result.diagnostics.some((entry) => entry.code === 'cursor_token_counters_not_recorded'));
  });
});

test('fails soft on unknown schemas and unreadable databases', async () => {
  await withSyntheticHome(async ({ home }) => {
    createStateDb(home, [], { kv: false });
    const unsupported = await collect(home);
    assert.equal(unsupported.status, 'empty');
    assert.equal(unsupported.diagnostics[0]?.code, 'cursor_schema_unsupported');
  });
  await withSyntheticHome(async ({ home }) => {
    const file = cursorStateDbPath(localEnvironment({ home }, { platform: 'win32' }));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'definitely not sqlite '.repeat(100));
    const corrupt = await collect(home);
    assert.equal(corrupt.status, 'error');
    assert.equal(corrupt.diagnostics[0]?.code, 'cursor_db_unreadable');
    assert.match(corrupt.diagnostics[0]?.message ?? '', /corrupt/);
  });
});

test('resolves the Cursor database on macOS and Linux under the injected home', () => {
  const home = path.join('synthetic', 'home');
  assert.equal(
    cursorStateDbPath(localEnvironment({ home }, { platform: 'darwin' })),
    path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
  );
  assert.equal(
    cursorStateDbPath(localEnvironment({ home }, { platform: 'linux' })),
    path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
  );
});
