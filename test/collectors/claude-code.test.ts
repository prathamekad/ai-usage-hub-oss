import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ClaudeCodeLocalCollector } from '../../src/collectors/claude-code/collector.ts';
import { known, notProvided, unknown, valueOf } from '../../src/domain/availability.ts';
import { tokenCounts } from '../../src/domain/tokens.ts';
import type { UsageRecord } from '../../src/domain/records.ts';
import { RECORDED_AT, byGrain, jsonl, selectedSources, withSyntheticHome } from './helpers.ts';

const SESSION = '0b7e2f4c-1111-4222-8333-944445555666';

const assistant = (overrides: {
  id: string;
  requestId?: string;
  timestamp: string;
  model?: string;
  usage?: Record<string, unknown>;
  costUSD?: number;
  cwd?: string;
}) => ({
  type: 'assistant',
  sessionId: SESSION,
  cwd: overrides.cwd ?? 'C:/work/alpha-app',
  timestamp: overrides.timestamp,
  requestId: overrides.requestId ?? `req_${overrides.id}`,
  ...(overrides.costUSD === undefined ? {} : { costUSD: overrides.costUSD }),
  message: {
    id: overrides.id,
    model: overrides.model ?? 'claude-sonnet-4-5',
    role: 'assistant',
    content: [{ type: 'text', text: 'SYNTHETIC-REPLY-TEXT-must-not-be-stored' }],
    usage: overrides.usage ?? {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 200,
    },
  },
});

const collect = (home: string, options: ConstructorParameters<typeof ClaudeCodeLocalCollector>[0] = {}) =>
  new ClaudeCodeLocalCollector({ recordedAt: RECORDED_AT, ...options }).collect({ home, timeZone: 'UTC' });

test('reports unavailable when no Claude Code directory exists', async () => {
  await withSyntheticHome(async ({ home }) => {
    const result = await collect(home);
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.data, []);
    assert.equal(result.diagnostics[0]?.code, 'claude_code_not_found');
  });
});

test('reads usage lines into daily and session records with hashed projects', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('.claude', 'projects', 'C--work-alpha-app', `${SESSION}.jsonl`), jsonl([
      { type: 'user', sessionId: SESSION, timestamp: '2026-02-10T09:00:00.000Z', message: { role: 'user', content: 'SYNTHETIC-PROMPT-must-not-be-stored' } },
      assistant({ id: 'msg_1', timestamp: '2026-02-10T09:00:05.000Z' }),
      // Streaming rewrites the same response; only one copy may count.
      assistant({ id: 'msg_1', timestamp: '2026-02-10T09:00:06.000Z' }),
      assistant({ id: 'msg_2', timestamp: '2026-02-10T23:59:59.000Z', usage: { input_tokens: 10, output_tokens: 5 } }),
      assistant({ id: 'msg_3', timestamp: '2026-02-11T00:00:01.000Z', model: 'claude-opus-4-1' }),
      assistant({ id: 'msg_4', timestamp: '2026-02-11T00:00:02.000Z', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } }),
    ]));

    const result = await collect(home);
    assert.equal(result.status, 'ok');
    assert.ok(result.diagnostics.some((entry) => entry.code === 'claude_code_duplicate_lines_skipped'));

    const daily = byGrain(result.data, 'daily');
    assert.deepEqual(daily.map((record) => [record.periodKey, valueOf(record.model)]), [
      ['2026-02-10', 'claude-sonnet-4-5'],
      ['2026-02-11', 'claude-opus-4-1'],
    ]);
    const sonnetDay = daily[0]!;
    assert.deepEqual(sonnetDay.tokens, tokenCounts({
      input: known(110),
      output: known(55),
      reasoning: notProvided(),
      cacheRead: known(1000),
      cacheWrite: known(200),
      total: known(1365),
    }));
    assert.equal(sonnetDay.agent, 'claude');
    assert.equal(sonnetDay.collectorPriority, 25);
    assert.equal(sonnetDay.estimatedCost, null);
    assert.equal(sonnetDay.project?.label, 'alpha-app');
    assert.match(sonnetDay.project?.projectId ?? '', /^p_[0-9a-f]{16}$/);

    const sessions = byGrain(result.data, 'session');
    assert.equal(sessions.length, 2);
    assert.ok(sessions.every((record) => record.periodKey === SESSION));
    const sonnetSession = sessions.find((record) => valueOf(record.model) === 'claude-sonnet-4-5')!;
    assert.equal(sonnetSession.timestamps.startedAt, '2026-02-10T09:00:05.000Z');
    assert.equal(sonnetSession.timestamps.endedAt, '2026-02-10T23:59:59.000Z');

    const stored = JSON.stringify(result.data);
    for (const forbidden of ['SYNTHETIC-PROMPT', 'SYNTHETIC-REPLY', 'C:/work', home, home.replace(/\\/g, '/')]) {
      assert.equal(stored.includes(forbidden), false, `${forbidden} leaked into records`);
    }
  });
});

test('respects the collection time zone for day keys', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('.claude', 'projects', 'p', `${SESSION}.jsonl`), jsonl([
      assistant({ id: 'msg_tz', timestamp: '2026-02-10T20:00:00.000Z' }),
    ]));
    const result = await new ClaudeCodeLocalCollector({ recordedAt: RECORDED_AT }).collect({ home, timeZone: 'Asia/Kolkata' });
    assert.deepEqual(byGrain(result.data, 'daily').map((record) => record.periodKey), ['2026-02-11']);
  });
});

test('skips malformed and invalid lines with a warning instead of failing', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    const valid = JSON.stringify(assistant({ id: 'msg_ok', timestamp: '2026-02-10T09:00:00.000Z' }));
    const negative = JSON.stringify(assistant({ id: 'msg_bad', timestamp: '2026-02-10T09:01:00.000Z', usage: { input_tokens: -5, output_tokens: 1 } }));
    const noTimestamp = JSON.stringify({ ...assistant({ id: 'msg_no_ts', timestamp: 'not-a-date' }) });
    write(path.join('.claude', 'projects', 'p', `${SESSION}.jsonl`), `${valid}\n{"message":{"usage": truncated\n${negative}\n${noTimestamp}\n`);

    const result = await collect(home);
    assert.equal(result.status, 'ok');
    assert.equal(byGrain(result.data, 'daily').length, 1);
    const warning = result.diagnostics.find((entry) => entry.code === 'claude_code_lines_skipped');
    assert.equal(warning?.level, 'warn');
    assert.match(warning?.message ?? '', /malformed=1, invalid_usage=2, oversized=0/);
  });
});

test('oversized lines are skipped and logs without usage are empty', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('.claude', 'projects', 'p', 'a.jsonl'), jsonl([
      assistant({ id: 'msg_big', timestamp: '2026-02-10T09:00:00.000Z', cwd: `C:/${'x'.repeat(4096)}` }),
      { type: 'summary', summary: 'no usage here' },
    ]));
    const result = await collect(home, { maxLineBytes: 1024 });
    assert.equal(result.status, 'empty');
    assert.match(result.diagnostics.find((entry) => entry.code === 'claude_code_lines_skipped')?.message ?? '', /oversized=1/);
  });
});

test('recorded costUSD is kept as an estimate; a partly priced bucket is unknown, never smaller', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('.claude', 'projects', 'p', `${SESSION}.jsonl`), jsonl([
      assistant({ id: 'msg_a', timestamp: '2026-02-10T09:00:00.000Z', costUSD: 0.25 }),
      assistant({ id: 'msg_b', timestamp: '2026-02-10T10:00:00.000Z', costUSD: 0.5 }),
      assistant({ id: 'msg_c', timestamp: '2026-02-11T10:00:00.000Z', costUSD: 0.5 }),
      assistant({ id: 'msg_d', timestamp: '2026-02-11T11:00:00.000Z' }),
    ]));
    const daily = byGrain((await collect(home)).data, 'daily');
    assert.deepEqual(daily[0]?.estimatedCost?.amount, known(0.75));
    assert.equal(daily[0]?.estimatedCost?.provenance, 'estimated');
    assert.deepEqual(daily[1]?.estimatedCost?.amount, unknown());
    assert.equal(daily[1]?.estimatedCost?.note, 'cost_partially_recorded');
  });
});

test('CLAUDE_CONFIG_DIR from an injected environment selects the roots', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('custom-claude', 'projects', 'p', `${SESSION}.jsonl`), jsonl([
      assistant({ id: 'msg_env', timestamp: '2026-02-10T09:00:00.000Z' }),
    ]));
    write(path.join('.claude', 'projects', 'p', 'ignored.jsonl'), jsonl([
      assistant({ id: 'msg_default', timestamp: '2026-02-12T09:00:00.000Z' }),
    ]));
    const result = await collect(home, { env: { CLAUDE_CONFIG_DIR: path.join(home, 'custom-claude') } });
    assert.deepEqual(byGrain(result.data, 'daily').map((record) => record.periodKey), ['2026-02-10']);
  });
});

test('ccusage keeps precedence for Claude; the native reader is the fallback', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('.claude', 'projects', 'p', `${SESSION}.jsonl`), jsonl([
      assistant({ id: 'msg_dedup', timestamp: '2026-02-10T09:00:00.000Z' }),
    ]));
    const native = (await collect(home)).data;
    const daily = byGrain(native, 'daily')[0]!;
    const ccusage: UsageRecord = {
      ...daily,
      sourceId: 'ccusage',
      collectorId: 'ccusage',
      collectorPriority: 20,
      provenance: 'reconstructed_local',
      rawHash: 'ccusage-synthetic',
    };
    assert.deepEqual(selectedSources([...native, ccusage]), { selected: ['ccusage'], skipped: ['claude-code-local'] });
    assert.deepEqual(selectedSources(native), { selected: ['claude-code-local'], skipped: [] });
  });
});
