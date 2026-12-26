import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { known, notProvided } from '../../src/domain/availability.ts';
import { KiroLocalCollector } from '../../src/collectors/kiro/collector.ts';
import { KiroCreditsQuotaCollector } from '../../src/collectors/kiro/quota.ts';
import { readKiroSessions } from '../../src/collectors/kiro/reader.ts';
import { emptyTokenCounts } from '../../src/domain/tokens.ts';
import { RECORDED_AT, byGrain, jsonl, withSyntheticHome } from './helpers.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROMPT_SENTINEL = 'SYNTHETIC-PROMPT-must-never-be-read';
const SIGN_IN_SENTINEL = 'SYNTHETIC-SIGN-IN-VALUE-must-never-be-read';
const WORKSPACE = 'C:\\Projects\\SYNTHETIC-private-workspace';

const usageSummary = (executionId: string, timestamp: string, credits: number) => ({
  id: `${executionId}-usage`,
  timestamp,
  payload: {
    type: 'usage_summary',
    promptTurnSummaries: [{ unit: 'credit', unitPlural: 'credits', usage: credits }],
    elapsedTime: 2268,
    status: 'success',
    executionId,
    requestIds: ['r1'],
  },
});

const creditSplit = (timestamp: string, main: number, delegated: number, auxiliary: number) => ({
  id: `split-${timestamp}`,
  timestamp,
  payload: { type: 'session_metadata', key: 'creditSplit', value: { main, delegated, auxiliary } },
});

interface SessionOptions {
  readonly model?: string;
  readonly workspace?: string;
}

const writeSession = (
  write: (relative: string, content: string) => string,
  sessionId: string,
  events: readonly unknown[],
  options: SessionOptions = {},
): void => {
  const directory = path.join('.kiro', 'sessions', '58f3ffb5b0e602ae', sessionId);
  write(path.join(directory, 'session.json'), JSON.stringify({
    id: sessionId,
    title: PROMPT_SENTINEL,
    modelId: options.model ?? 'claude-sonnet-4.5',
    workspacePaths: [options.workspace ?? WORKSPACE],
    effortLevel: 'high',
    createdAt: '2026-02-01T08:00:00.000Z',
    lastModifiedAt: '2026-02-01T09:30:00.000Z',
  }));
  write(path.join(directory, 'messages.jsonl'), jsonl(events));
};

test('reports unavailable when no Kiro sessions directory exists', async () => {
  await withSyntheticHome(async ({ home }) => {
    const result = await new KiroLocalCollector().collect({ home });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.diagnostics[0]?.code, 'kiro_not_found');
    const quota = await new KiroCreditsQuotaCollector().collect({ home });
    assert.equal(quota.status, 'unavailable');
  });
});

test('emits daily and session rows with CREDITS actual cost, hashed project and no tokens', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeSession(write, 'sess_5a834751-7391-4978-ab88-c7dfc626eb0a', [
      { id: 'u1', timestamp: '2026-02-01T08:00:01.000Z', payload: { type: 'user', content: PROMPT_SENTINEL } },
      { id: 'e1-turn-start', timestamp: '2026-02-01T08:00:01.100Z', payload: { type: 'turn_start', executionId: 'e1' } },
      usageSummary('e1', '2026-02-01T08:00:05.000Z', 0.04380804825870647),
      usageSummary('e1', '2026-02-01T08:00:05.000Z', 0.04380804825870647),
      usageSummary('e2', '2026-02-01T08:01:05.000Z', 0.04),
      { id: 'e2-turn-end', timestamp: '2026-02-01T08:01:05.100Z', payload: { type: 'turn_end', stopReason: 'end_turn', executionId: 'e2' } },
    ]);

    const read = await readKiroSessions(path.join(home, '.kiro', 'sessions'));
    assert.deepEqual(read.turns.map((turn) => [turn.executionId, turn.model, turn.credits, turn.live]), [
      ['e1', 'claude-sonnet-4.5', 0.04380804825870647, false],
      ['e2', 'claude-sonnet-4.5', 0.04, false],
    ]);

    const result = await new KiroLocalCollector({ recordedAt: RECORDED_AT }).collect({ home, timeZone: 'UTC' });
    assert.equal(result.status, 'ok');
    const daily = byGrain(result.data, 'daily');
    const session = byGrain(result.data, 'session');
    assert.equal(daily.length, 1);
    assert.equal(session.length, 1);
    for (const record of result.data) {
      assert.equal(record.agent, 'kiro');
      assert.equal(record.sourceId, 'kiro-local');
      assert.deepEqual(record.model, known('claude-sonnet-4.5'));
      assert.deepEqual(record.provider, known('anthropic'), 'resolved from the model name');
      assert.deepEqual(record.tokens, emptyTokenCounts());
      assert.equal(record.estimatedCost, null);
      assert.equal(record.actualCost?.currency, 'CREDITS');
      assert.equal(record.actualCost?.kind, 'actual');
      assert.equal(record.actualCost?.note, 'kiro_credits');
      assert.equal(record.actualCost?.amount.state, 'known');
      assert.ok(Math.abs((record.actualCost?.amount as { value: number }).value - 0.08380804825870647) < 1e-12);
      assert.match(record.project?.projectId ?? '', /^p_[0-9a-f]{16}$/);
      assert.equal(record.project?.label, 'SYNTHETIC-private-workspace');
      assert.equal(record.project?.basis, 'working_directory');
    }
    assert.equal(daily[0]?.periodKey, '2026-02-01');
    assert.equal(session[0]?.periodKey, 'sess_5a834751-7391-4978-ab88-c7dfc626eb0a');
    assert.deepEqual(session[0]?.sessionId, known('sess_5a834751-7391-4978-ab88-c7dfc626eb0a'));
    assert.equal(session[0]?.timestamps.startedAt, '2026-02-01T08:00:05.000Z');
    assert.equal(session[0]?.timestamps.endedAt, '2026-02-01T08:01:05.000Z');

    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(PROMPT_SENTINEL), false);
    assert.equal(serialized.includes('C:\\\\Projects'), false, 'the raw workspace path is never emitted');
    assert.match(result.diagnostics.find((entry) => entry.code === 'kiro_token_counters_not_recorded')?.message ?? '', /0\.0838 credit\(s\) over 2 turn\(s\)/);
  });
});

test('an active session with no usage_summary is captured from its latest creditSplit', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeSession(write, 'sess_live', [
      { id: 'u1', timestamp: '2026-02-01T08:00:01.000Z', payload: { type: 'user', content: PROMPT_SENTINEL } },
      creditSplit('2026-02-01T08:00:10.000Z', 0.5, 0, 0),
      creditSplit('2026-02-01T08:00:20.000Z', 1.25, 0.5, 0.25),
    ]);
    const result = await new KiroLocalCollector({ recordedAt: RECORDED_AT }).collect({ home, timeZone: 'UTC' });
    assert.equal(result.status, 'ok');
    assert.equal(result.data.length, 2);
    for (const record of result.data) {
      assert.deepEqual(record.actualCost?.amount, known(2), 'main + delegated + auxiliary of the latest split');
      assert.equal(record.actualCost?.currency, 'CREDITS');
    }
    assert.equal(byGrain(result.data, 'session')[0]?.timestamps.endedAt, '2026-02-01T08:00:20.000Z');
    assert.equal(result.diagnostics.some((entry) => entry.code === 'kiro_live_credits'), true);
  });
});

test('a creditSplit is ignored once the session has a usage_summary, so turns are never double counted', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeSession(write, 'sess_done', [
      creditSplit('2026-02-01T08:00:10.000Z', 0.75, 0, 0),
      usageSummary('e1', '2026-02-01T08:00:15.000Z', 0.75),
      creditSplit('2026-02-01T08:00:30.000Z', 1.5, 0, 0),
    ]);
    const read = await readKiroSessions(path.join(home, '.kiro', 'sessions'));
    assert.deepEqual(read.turns.map((turn) => [turn.executionId, turn.credits, turn.live]), [['e1', 0.75, false]]);
    assert.equal(read.liveSessions, 0);
    const result = await new KiroLocalCollector().collect({ home, timeZone: 'UTC' });
    for (const record of result.data) assert.deepEqual(record.actualCost?.amount, known(0.75));
  });
});

test('an unreadable credit amount makes the bucket unknown instead of a smaller total', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeSession(write, 'sess_bad', [
      usageSummary('e1', '2026-02-01T08:00:05.000Z', 1),
      { ...usageSummary('e2', '2026-02-01T08:00:06.000Z', 1), payload: { ...usageSummary('e2', '2026-02-01T08:00:06.000Z', 1).payload, promptTurnSummaries: [{ unit: 'credit', usage: -3 }] } },
      { ...usageSummary('e3', '2026-02-01T08:00:07.000Z', 1), payload: { ...usageSummary('e3', '2026-02-01T08:00:07.000Z', 1).payload, promptTurnSummaries: [] } },
    ]);
    const result = await new KiroLocalCollector().collect({ home, timeZone: 'UTC' });
    for (const record of result.data) {
      assert.equal(record.actualCost?.amount.state, 'unknown');
      assert.equal(record.actualCost?.currency, 'CREDITS');
    }
    assert.equal(result.diagnostics.some((entry) => entry.code === 'kiro_credits_unreadable'), true);
    assert.match(result.diagnostics.find((entry) => entry.code === 'kiro_turns_unmetered')?.message ?? '', /^1 Kiro turn/);

    const quota = await new KiroCreditsQuotaCollector().collect({ home });
    assert.equal(quota.status, 'partial');
    assert.equal(quota.data[0]?.consumed.state, 'unknown');
  });
});

test('KiroCreditsQuotaCollector reports locally observed credits without inventing an allowance', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeSession(write, 'sess_a', [usageSummary('e1', '2026-02-01T08:00:05.000Z', 1.5), usageSummary('e2', '2026-02-01T08:01:05.000Z', 0.25)]);
    writeSession(write, 'sess_b', [creditSplit('2026-02-02T08:00:05.000Z', 2, 0.5, 0)], { model: 'auto' });
    const observedAt = new Date('2026-02-03T00:00:00.000Z');
    const result = await new KiroCreditsQuotaCollector({ now: () => observedAt }).collect({ home });
    assert.equal(result.status, 'ok');
    assert.equal(result.data.length, 1);
    const snapshot = result.data[0]!;
    assert.equal(snapshot.sourceId, 'kiro-credits');
    assert.deepEqual(snapshot.provider, known('kiro'));
    assert.equal(snapshot.unit, 'credits');
    assert.equal(snapshot.windowKind, 'local-observed-credits');
    assert.deepEqual(snapshot.consumed, known(4.25));
    assert.deepEqual(snapshot.allowance, notProvided());
    assert.deepEqual(snapshot.remaining, notProvided());
    assert.deepEqual(snapshot.resetAt, notProvided());
    assert.equal(snapshot.observedAt, observedAt.toISOString());
    assert.match(snapshot.rawHash, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(result).includes('SYNTHETIC-private-workspace'), false);

    await withSyntheticHome(async ({ home: emptyHome, write: writeEmpty }) => {
      writeEmpty(path.join('.kiro', 'sessions', 'h', 'sess_x', 'messages.jsonl'), jsonl([{ payload: { type: 'user' } }]));
      const empty = await new KiroCreditsQuotaCollector().collect({ home: emptyHome });
      assert.equal(empty.status, 'empty');
    });
  });
});

test('never opens Kiro sign-in storage or credential-like files', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeSession(write, 'sess_one', [usageSummary('e1', '2026-02-01T08:00:05.000Z', 0.5)]);
    write(path.join('.kiro', 'sessions', '58f3ffb5b0e602ae', 'sess_auth', 'messages.jsonl.auth'), SIGN_IN_SENTINEL);
    write(path.join('.kiro', 'sessions', 'cli', 'auth-token.json'), JSON.stringify({ value: SIGN_IN_SENTINEL }));
    const dataDirectory = path.join(home, '.local', 'share', 'kiro-cli');
    mkdirSync(dataDirectory, { recursive: true });
    const auth = new DatabaseSync(path.join(dataDirectory, 'data.sqlite3'));
    auth.exec('CREATE TABLE auth_kv (key TEXT, value TEXT)');
    auth.prepare('INSERT INTO auth_kv VALUES (?, ?)').run('kirocli:social:token', SIGN_IN_SENTINEL);
    auth.close();

    const result = await new KiroLocalCollector().collect({ home });
    assert.equal(result.status, 'ok');
    assert.match(result.diagnostics[0]?.message ?? '', /Read 1 Kiro session\(s\) with 1 metered turn/);
    assert.equal(JSON.stringify(result).includes(SIGN_IN_SENTINEL), false);
    const quota = await new KiroCreditsQuotaCollector().collect({ home });
    assert.equal(JSON.stringify(quota).includes(SIGN_IN_SENTINEL), false);

    for (const file of ['collector.ts', 'reader.ts', 'quota.ts']) {
      const source = readFileSync(path.join(appRoot, 'src', 'collectors', 'kiro', file), 'utf8');
      for (const banned of ['node:sqlite', 'DatabaseSync', 'data.sqlite3', 'kiro-cli', 'auth_kv']) {
        assert.equal(source.includes(banned), false, `kiro/${file} mentions ${banned}`);
      }
    }
  });
});

test('KIRO_HOME from an injected environment relocates the sessions root', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('alt-kiro', 'sessions', 'h', 'sess_alt', 'messages.jsonl'), jsonl([usageSummary('e1', '2026-02-01T08:00:05.000Z', 1)]));
    const result = await new KiroLocalCollector({ env: { KIRO_HOME: path.join(home, 'alt-kiro') } }).collect({ home });
    assert.equal(result.status, 'ok');
    assert.match(result.diagnostics[0]?.message ?? '', /1 metered turn/);
    assert.equal(result.data[0]?.project, null, 'no session.json means no project attribution');
  });
});

test('a broken session metadata file only hides the model; hitting the session cap is incomplete', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    writeSession(write, 'sess_a', [usageSummary('e1', '2026-02-01T08:00:05.000Z', 1)]);
    writeSession(write, 'sess_b', [usageSummary('e1', '2026-02-01T09:00:05.000Z', 1)]);
    write(path.join('.kiro', 'sessions', '58f3ffb5b0e602ae', 'sess_a', 'session.json'), '{"modelId":');
    const complete = await new KiroLocalCollector().collect({ home });
    assert.equal(complete.status, 'ok');
    assert.match(complete.diagnostics[0]?.message ?? '', /2 metered turn\(s\) across 1 model/);

    const capped = await new KiroLocalCollector({ maxSessions: 1 }).collect({ home });
    assert.equal(capped.status, 'partial');
    assert.match(capped.diagnostics.find((entry) => entry.code === 'kiro_inputs_incomplete')?.message ?? '', /capped=1/);
  });
});
