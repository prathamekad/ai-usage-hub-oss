import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OpenCodeLocalCollector } from '../../src/collectors/opencode/collector.ts';
import { known, notProvided, unknown, valueOf } from '../../src/domain/availability.ts';
import { tokenCounts } from '../../src/domain/tokens.ts';
import type { UsageRecord } from '../../src/domain/records.ts';
import { RECORDED_AT, byGrain, selectedSources, withSyntheticHome } from './helpers.ts';

const PROMPT_SENTINEL = 'SYNTHETIC-SYSTEM-PROMPT-must-never-be-read';
const KEY_SENTINEL = 'SYNTHETIC-PROVIDER-KEY-must-never-be-read';
const DATA = path.join('.local', 'share', 'opencode');
const t = (iso: string): number => Date.parse(iso);

const message = (overrides: Record<string, unknown>) => ({
  id: 'msg_a',
  sessionID: 'ses_1',
  role: 'assistant',
  modelID: 'claude-sonnet-4-5',
  providerID: 'anthropic',
  system: [PROMPT_SENTINEL],
  cost: 0.0125,
  tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 500, write: 50 } },
  time: { created: t('2026-02-03T10:00:00Z'), completed: t('2026-02-03T10:00:09Z') },
  path: { cwd: 'C:/work/beta-service/src', root: 'C:/work/beta-service' },
  ...overrides,
});

const writeMessage = (write: (relative: string, content: string) => string, value: ReturnType<typeof message>): void => {
  write(path.join(DATA, 'storage', 'message', String(value.sessionID), `${String(value.id)}.json`), JSON.stringify(value));
};

const createDatabase = (home: string, legacy: readonly unknown[], v2: readonly unknown[]): void => {
  mkdirSync(path.join(home, DATA), { recursive: true });
  const db = new DatabaseSync(path.join(home, DATA, 'opencode.db'));
  try {
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
    db.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT)');
    db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, type TEXT, seq INTEGER, data TEXT)');
    const legacyInsert = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    for (const entry of legacy as Array<Record<string, unknown>>) {
      legacyInsert.run(String(entry['id']), String(entry['sessionID']), Number((entry['time'] as { created: number }).created), JSON.stringify(entry));
    }
    db.prepare('INSERT INTO part VALUES (?, ?, ?)').run('prt_1', 'msg_a', JSON.stringify({ type: 'text', text: PROMPT_SENTINEL }));
    const v2Insert = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)');
    for (const [index, entry] of (v2 as Array<Record<string, unknown>>).entries()) {
      v2Insert.run(String(entry['id']), 'assistant', index, JSON.stringify(entry));
    }
  } finally {
    db.close();
  }
};

const collect = (home: string, platform: NodeJS.Platform = 'linux') =>
  new OpenCodeLocalCollector({ platform, recordedAt: RECORDED_AT }).collect({ home, timeZone: 'UTC' });

test('reports unavailable when OpenCode is not installed', async () => {
  await withSyntheticHome(async ({ home }) => {
    const result = await collect(home);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.diagnostics[0]?.code, 'opencode_not_found');
  });
});

test('reads file storage and both SQLite generations once per message id', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join(DATA, 'auth.json'), JSON.stringify({ anthropic: { type: 'api', key: KEY_SENTINEL } }));
    writeMessage(write, message({}));
    writeMessage(write, message({ id: 'msg_user', role: 'user', tokens: undefined }));
    writeMessage(write, message({ id: 'msg_zero', cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }));
    createDatabase(home, [
      message({}),
      message({ id: 'msg_db', time: { created: t('2026-02-03T11:00:00Z') }, cost: 0.0075 }),
    ], [
      message({ id: 'msg_v2', modelID: undefined, providerID: undefined, model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' }, time: { created: t('2026-02-03T12:00:00Z') }, cost: 0.01 }),
    ]);

    const result = await collect(home);
    assert.equal(result.status, 'ok');
    const daily = byGrain(result.data, 'daily');
    assert.equal(daily.length, 1);
    const day = daily[0]!;
    assert.equal(day.agent, 'opencode');
    assert.equal(day.collectorPriority, 15);
    assert.deepEqual(day.provider, known('anthropic'));
    assert.deepEqual(day.tokens, tokenCounts({
      input: known(300),
      output: known(120),
      reasoning: known(30),
      cacheRead: known(1500),
      cacheWrite: known(150),
      total: known(2100),
    }));
    assert.deepEqual(day.estimatedCost?.amount, known(0.03));
    assert.equal(day.project?.label, 'beta-service');
    assert.equal(day.project?.basis, 'git_repo_root');
    assert.deepEqual(byGrain(result.data, 'session').map((record) => record.periodKey), ['ses_1']);

    const output = JSON.stringify(result);
    for (const forbidden of [PROMPT_SENTINEL, KEY_SENTINEL, 'C:/work']) {
      assert.equal(output.includes(forbidden), false, `${forbidden} leaked`);
    }
  });
});

test('routes gateway providers to the channel and never treats a recorded zero cost as free', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeMessage(write, message({ id: 'msg_or', providerID: 'openrouter', modelID: 'deepseek/deepseek-v3', cost: 0, path: { cwd: 'C:/scratch', root: '/' } }));
    const result = await collect(home);
    const day = byGrain(result.data, 'daily')[0]!;
    assert.deepEqual(day.channel, known('openrouter'));
    assert.deepEqual(day.provider, unknown());
    assert.deepEqual(day.estimatedCost?.amount, unknown());
    assert.equal(day.estimatedCost?.note, 'opencode_recorded_cost_zero');
    assert.equal(day.project?.basis, 'working_directory');
  });
});

test('missing counters stay not provided and unusable messages are reported', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeMessage(write, message({ id: 'msg_partial', tokens: { input: 10, output: 5 }, cost: undefined }));
    writeMessage(write, message({ id: 'msg_bad', tokens: { input: -1, output: 5 } }));
    write(path.join(DATA, 'storage', 'message', 'ses_1', 'msg_broken.json'), '{"id":');
    const result = await collect(home);
    assert.equal(result.status, 'partial');
    const day = byGrain(result.data, 'daily')[0]!;
    assert.deepEqual(day.tokens.reasoning, notProvided());
    assert.deepEqual(day.tokens.cacheRead, notProvided());
    assert.deepEqual(day.tokens.total, known(15));
    assert.equal(day.estimatedCost, null);
    const codes = result.diagnostics.map((entry) => entry.code);
    assert.ok(codes.includes('opencode_messages_skipped'));
    assert.match(result.diagnostics.find((entry) => entry.code === 'opencode_inputs_incomplete')?.message ?? '', /malformed=1/);
  });
});

test('finds OpenCode under %LOCALAPPDATA% on Windows', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('AppData', 'Local', 'opencode', 'storage', 'message', 'ses_1', 'msg_a.json'), JSON.stringify(message({})));
    const result = await collect(home, 'win32');
    assert.equal(valueOf(byGrain(result.data, 'daily')[0]!.model), 'claude-sonnet-4-5');
  });
});

test('native OpenCode records win dedup over ccusage for the opencode agent', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeMessage(write, message({}));
    const native = (await collect(home)).data;
    const ccusage: UsageRecord = {
      ...byGrain(native, 'daily')[0]!,
      sourceId: 'ccusage',
      collectorId: 'ccusage',
      collectorPriority: 20,
      rawHash: 'ccusage-synthetic',
    };
    assert.deepEqual(selectedSources([...native, ccusage]), { selected: ['opencode-local'], skipped: ['ccusage'] });
  });
});
