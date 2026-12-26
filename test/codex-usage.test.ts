import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCollection } from '../src/application/collect.ts';
import { loadDashboardSnapshot } from '../src/application/dashboard.ts';
import { CodexUsageCollector } from '../src/collectors/perf/codex-perf.ts';
import { CollectorRegistry } from '../src/collectors/registry.ts';
import { known, notProvided } from '../src/domain/availability.ts';
import { normalizeTokensToExclusive } from '../src/desktop/shared/token-semantics.ts';
import { openDatabase } from '../src/storage/db.ts';
import { loadObservations } from '../src/storage/query.ts';

const first = '2026-12-01T18:20:00.000Z';
const second = '2026-12-01T18:40:00.000Z'; // Next calendar day in Asia/Kolkata.
const usage = (input: number, cached: number, output: number, reasoning: number) => ({
  input_tokens: input, cached_input_tokens: cached, output_tokens: output,
  reasoning_output_tokens: reasoning, total_tokens: input + output,
});
const one = usage(100, 30, 20, 5);
const two = usage(100, 30, 20, 5); // Equal-sized API calls are not duplicates.
const cumulative = usage(200, 60, 40, 10);
const meta = (id: string, extra: object = {}) => ({ timestamp: first, type: 'session_meta', payload: { id,
  model_provider: 'openai', cwd: 'C:/synthetic-private-parent/sample-project', ...extra,
} });
const context = (model?: string) => ({ timestamp: first, type: 'turn_context', payload: { turn_id: 'turn', model } });
const count = (timestamp: string, total: unknown, last: unknown) => ({ timestamp, type: 'event_msg', payload: {
  type: 'token_count', info: { total_token_usage: total, last_token_usage: last },
} });
const fixture = (t: { after(fn: () => void): void }) => {
  const root = mkdtempSync(path.join(tmpdir(), 'aiuh-codex-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessions = path.join(root, 'sessions');
  const day = path.join(sessions, '2026', '12', '01');
  mkdirSync(day, { recursive: true });
  return { sessions, root, put: (name: string, rows: readonly unknown[]) => {
    const file = path.join(day, `rollout-${name}.jsonl`);
    const text = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    writeFileSync(file, text);
    return { file, text };
  } };
};

test('measured Codex counters flow through history with local-day and model partitions', async (t) => {
  const { sessions, put } = fixture(t);
  const source = put('single', [meta('opaque-source-session'), context('gpt-5'),
    count(first, one, one), context('gpt-5-mini'), count(second, one, one), count(second, cumulative, two),
    { type: 'response_item', payload: { text: 'not telemetry' } },
  ]);
  const handle = openDatabase({ file: ':memory:' });
  try {
    const options = { db: handle.db, registry: new CollectorRegistry({ history: [new CodexUsageCollector(sessions)] }),
      context: { timeZone: 'Asia/Kolkata' } };
    const result = await runCollection(options);
    assert.deepEqual(result.report.map(r => [r.collector, r.status, r.inserted]), [['codex-usage', 'ok', 4]]);
    assert.deepEqual(result.summary.byAgent.map(row => [row.key, row.tokens.total]), [['codex', known(240)]]);
    assert.deepEqual(result.summary.byDay.map(row => [row.key, row.tokens.total]), [
      ['2026-12-01', known(120)], ['2026-12-02', known(120)],
    ]);
    const rows = loadObservations(handle.db, { from: '2026-12-02', to: '2026-12-02' });
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.deepEqual(row.model, known('gpt-5-mini'));
    assert.deepEqual(row.provider, known('openai'));
    assert.equal(row.project?.label, 'sample-project');
    assert.deepEqual(normalizeTokensToExclusive(row.sourceId, row.agent, row.tokens).tokens, {
      input: known(70), cacheRead: known(30), output: known(15), reasoning: known(5),
      cacheWrite: notProvided(), total: known(120),
    });
    assert.equal(row.actualCost, null);
    assert.equal(row.estimatedCost, null);
    assert.doesNotMatch(JSON.stringify(loadObservations(handle.db)), /opaque-source-session|synthetic-private-parent|not telemetry/);
    assert.deepEqual((await runCollection(options)).report.map(r => [r.inserted, r.updated, r.unchanged]), [[0, 0, 4]]);
    assert.equal(readFileSync(source.file, 'utf8'), source.text);
  } finally { handle.close(); }
});

test('same-session rollout copies and a strictly extended copy count each request once', async (t) => {
  const { sessions, root, put } = fixture(t);
  const prefix = [meta('copied-session'), context('gpt-5'), count(first, one, one)];
  put('a-copy', prefix);
  put('b-original', prefix);
  put('c-extended', [...prefix, count(second, cumulative, two)]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'UTC' });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.data.filter(r => r.grain === 'daily').map(r => r.tokens.total), [known(240)]);
});

test('divergent same-session copies are refused without feeding conflicting totals to storage', async (t) => {
  const { sessions, root, put } = fixture(t);
  put('a', [meta('conflicting-session'), context('gpt-5'), count(first, one, one)]);
  put('b', [meta('conflicting-session'), context('gpt-5-mini'), count(first, one, one)]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'UTC' });
  assert.equal(result.status, 'error');
  assert.deepEqual(result.data, []);
  assert.equal(result.diagnostics[0]?.code, 'codex_usage_duplicate_conflict');
});

const response = (threadId: string, responseId: string, timestamp: string, model?: string) => ({
  timestamp, type: 'token_usage_record', payload: { thread_id: threadId, turn_id: 'turn', response_id: responseId,
    model, usage: { ...one, cache_write_input_tokens: 10 } },
});

const task = (type: 'task_started' | 'task_complete', timestamp: string) => ({
  timestamp, type: 'event_msg', payload: { type, turn_id: 'turn' },
});

test('legacy 24H Codex request matches that local calendar day and leaves yesterday out', async (t) => {
  const { sessions, put } = fixture(t);
  const lower = '2026-12-01T18:00:00.000Z';
  const upper = '2026-12-02T18:00:00.000Z';
  for (const [id, model, start, end] of [
    ['lower-edge', 'codex-test-included', lower, second],
    ['too-early', 'codex-test-early', '2026-12-01T17:59:59.999Z', second],
    ['too-late', 'codex-test-late', lower, '2026-12-02T18:00:00.001Z'],
    ['open', 'codex-test-open', lower, null],
  ] as const) {
    put(id, [meta(id), task('task_started', start), context(model), response(id, `${id}-response`, first),
      ...(end === null ? [] : [task('task_complete', end)])]);
  }
  put('upper-edge', [meta('upper-edge'), task('task_started', '2026-12-02T17:58:00.000Z'),
    context('codex-test-legacy'), count('2026-12-02T17:59:00.000Z', one, one), task('task_complete', upper)]);
  const handle = openDatabase({ file: ':memory:' });
  try {
    const clock = () => new Date(upper);
    const snapshotOptions = { now: clock, timeZone: 'UTC' };
    const options = { db: handle.db, registry: new CollectorRegistry({ history: [new CodexUsageCollector(sessions)] }),
      context: { timeZone: 'UTC' }, now: clock };
    const result = await runCollection(options);
    assert.equal(result.report[0]?.inserted, 10);
    const rows = loadObservations(handle.db);
    const included = rows.find(row => row.grain === 'session' && row.model.state === 'known' && row.model.value === 'codex-test-included');
    assert.deepEqual([included?.startedAt, included?.endedAt, included?.recordedAt], [lower, second, first]);
    const calendar = loadDashboardSnapshot(handle.db, { from: '2026-12-01', to: '2026-12-02' }, snapshotOptions).localUsage;
    assert.deepEqual(calendar.byAgent.map(r => [r.key, r.tokens.total, r.observations]), [['codex', known(600), 5]]);
    const today = loadDashboardSnapshot(handle.db, { rolling24h: true }, snapshotOptions).localUsage;
    const localDay = loadDashboardSnapshot(handle.db, { from: '2026-12-02', to: '2026-12-02' }, snapshotOptions).localUsage;
    assert.deepEqual(today.byAgent, localDay.byAgent);
    assert.deepEqual(today.byModel, localDay.byModel);
    assert.notDeepEqual(today.byAgent, calendar.byAgent, 'yesterday stays out of the local day');
    assert.deepEqual((await runCollection(options)).report.map(r => [r.inserted, r.updated, r.unchanged]), [[0, 0, 10]]);
  } finally { handle.close(); }
});

test('complete Codex replay replaces old model-NULL keys without duplicating persisted usage', async (t) => {
  const { sessions, put } = fixture(t);
  const id = 'replayed';
  const measurement = response(id, 'answer', first);
  put(id, [meta(id), measurement]);
  const handle = openDatabase({ file: ':memory:' });
  try {
    const options = { db: handle.db, registry: new CollectorRegistry({ history: [new CodexUsageCollector(sessions)] }),
      context: { timeZone: 'UTC' } };
    await runCollection(options);
    assert.deepEqual(loadObservations(handle.db).map(r => [r.model, r.startedAt, r.endedAt]), [
      [notProvided(), null, null], [notProvided(), null, null],
    ]);
    put(id, [meta(id), task('task_started', first), context('gpt-5'), measurement, task('task_complete', second)]);
    const replay = await runCollection(options);
    assert.deepEqual(replay.report.map(r => [r.status, r.inserted, r.deleted]), [['ok', 2, 2]]);
    assert.deepEqual(loadObservations(handle.db).map(r => [r.grain, r.model, r.startedAt, r.endedAt]), [
      ['daily', known('gpt-5'), null, null], ['session', known('gpt-5'), first, second],
    ]);
    assert.deepEqual(replay.summary.byAgent.map(r => [r.tokens.total, r.observations]), [[known(120), 1]]);
    assert.deepEqual((await runCollection(options)).report.map(r => [r.inserted, r.updated, r.deleted]), [[0, 0, 0]]);
  } finally { handle.close(); }
});

test('partial Codex replay preserves the old snapshot until model keys can be replaced safely', async (t) => {
  const { sessions, put } = fixture(t);
  const id = 'partial-replay';
  const measurement = response(id, 'answer', first);
  put(id, [meta(id), measurement]);
  const handle = openDatabase({ file: ':memory:' });
  try {
    const options = { db: handle.db, registry: new CollectorRegistry({ history: [new CodexUsageCollector(sessions)] }),
      context: { timeZone: 'UTC' } };
    await runCollection(options);
    put(id, [meta(id), task('task_started', first), context('gpt-5'), measurement, task('task_complete', second)]);
    const blocked = put('unavailable', [meta('unavailable')]);
    truncateSync(blocked.file, 64 * 1024 * 1024 + 1);
    const partial = await runCollection(options);
    assert.equal(partial.report[0]?.status, 'partial');
    assert.deepEqual(partial.summary.byAgent.map(r => [r.tokens.total, r.observations]), [[known(120), 1]]);
    assert.deepEqual(loadObservations(handle.db).map(r => r.model), [notProvided(), notProvided()]);
  } finally { handle.close(); }
});

test('an untagged legacy counter cannot use bounds from a different model context turn', async (t) => {
  const { sessions, root, put } = fixture(t);
  put('other-context', [meta('other-context'), task('task_started', first), {
    timestamp: first, type: 'turn_context', payload: { turn_id: 'other', model: 'gpt-5-mini' },
  }, count(first, one, one), task('task_complete', second)]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'UTC' });
  assert.deepEqual(result.data.filter(r => r.grain === 'session').map(r => [r.timestamps, r.tokens.total]), [
    [{ recordedAt: first }, known(120)],
  ]);
});

test('a rollout copy that has only appended completion supplies the closed bounds', async (t) => {
  const { sessions, root, put } = fixture(t);
  const prefix = [meta('extended-turn'), task('task_started', first), context('gpt-5'),
    response('extended-turn', 'answer', first)];
  put('a-open-copy', prefix);
  put('b-closed-copy', [...prefix, task('task_complete', second)]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'UTC' });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.data.filter(r => r.grain === 'session').map(r => [r.timestamps, r.tokens.total]), [
    [{ startedAt: first, endedAt: second, recordedAt: first }, known(120)],
  ]);
});

test('responses without a model use only their own active turn context', async (t) => {
  const { sessions, root, put } = fixture(t);
  const otherTurn = response('response-context', 'other-turn', second);
  put('response-context', [meta('response-context'), context('gpt-5'),
    response('response-context', 'answer', first),
    response('response-context', 'explicit', first, 'gpt-5-mini'),
    { ...otherTurn, payload: { ...otherTurn.payload, turn_id: 'different-turn' } },
    { timestamp: second, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
    response('response-context', 'after-close', second),
  ]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'UTC' });
  const models = result.data.filter(r => r.grain === 'daily').map(r => [r.model, r.tokens.total]);
  assert.deepEqual(models, [[known('gpt-5'), known(120)], [known('gpt-5-mini'), known(120)], [notProvided(), known(240)]]);
});

test('per-response accounting retains the legacy prefix but does not add overlapping token snapshots', async (t) => {
  const { sessions, root, put } = fixture(t);
  const measured = response('upgraded', 'upgraded-response-1', second, 'gpt-5-mini');
  put('upgraded', [meta('upgraded'), context('gpt-5'), count(first, one, one), measured, measured,
    count(second, cumulative, two)]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'Asia/Kolkata' });
  assert.equal(result.status, 'ok');
  const rows = result.data.filter(r => r.grain === 'daily');
  assert.deepEqual(rows.map(r => [r.periodKey, r.model, r.tokens.total]), [
    ['2026-12-01', known('gpt-5'), known(120)], ['2026-12-02', known('gpt-5-mini'), known(120)],
  ]);
  assert.deepEqual(rows[1]?.tokens.input, known(60));
  assert.deepEqual(rows[1]?.tokens.cacheWrite, known(10));
});

test('forks cannot claim copied parent snapshots or per-response records', async (t) => {
  const { sessions, root, put } = fixture(t);
  const inherited = [meta('parent'), context('gpt-5'), count(first, one, one), response('parent', 'parent-response', second, 'gpt-5')];
  put('parent', inherited);
  put('fork', [meta('child', { forked_from_id: 'parent' }), ...inherited,
    response('child', 'child-response', second)]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'Asia/Kolkata' });
  const rows = result.data.filter(r => r.grain === 'daily').map(r => [r.periodKey, r.model, r.tokens.total]);
  assert.equal(rows.length, 3);
  assert.deepEqual(new Set(rows.map(row => JSON.stringify(row))), new Set([
    ['2026-12-01', known('gpt-5'), known(120)],
    ['2026-12-02', known('gpt-5'), known(120)],
    ['2026-12-02', notProvided(), known(120)],
  ].map(row => JSON.stringify(row))));
  assert.equal(result.status, 'partial'); // Copied legacy checkpoints are withheld.
});

test('a token snapshot after turn completion does not inherit a stale model', async (t) => {
  const { sessions, root, put } = fixture(t);
  put('stale-model', [meta('stale-model'), context('gpt-5'), count(first, one, one),
    { timestamp: first, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
    { timestamp: second, type: 'event_msg', payload: { type: 'task_started', turn_id: 'different' } },
    count(second, cumulative, two)]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'Asia/Kolkata' });
  assert.deepEqual(result.data.filter(r => r.grain === 'daily').map(r => [r.model, r.tokens.total]), [
    [known('gpt-5'), known(120)], [notProvided(), known(120)],
  ]);
});

test('same-turn task start can follow the persisted model context', async (t) => {
  const { sessions, root, put } = fixture(t);
  put('same-turn', [meta('same-turn'), context('gpt-5'),
    { timestamp: first, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
    count(first, one, one)]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'UTC' });
  assert.deepEqual(result.data.filter(r => r.grain === 'daily').map(r => r.model), [known('gpt-5')]);
});

test('impossible calendar dates are not normalized into a different day', async (t) => {
  const { sessions, root, put } = fixture(t);
  put('impossible-date', [meta('impossible-date'), context('gpt-5'),
    count('2026-02-31T18:20:00.000Z', one, one), count(second, cumulative, two)]);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'Asia/Kolkata' });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.data.filter(r => r.grain === 'daily').map(r => [r.periodKey, r.tokens.total]), [['2026-12-02', known(120)]]);
});

test('oversized rollouts are excluded without dropping valid siblings', async (t) => {
  const { sessions, root, put } = fixture(t);
  put('normal', [meta('normal'), context('gpt-5'), count(first, one, one)]);
  const { file } = put('oversized', [meta('oversized'), context('gpt-5'), count(first, one, one)]);
  truncateSync(file, 64 * 1024 * 1024 + 1);
  const result = await new CodexUsageCollector(sessions).collect({ home: root, timeZone: 'UTC' });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.data.filter(r => r.grain === 'daily').map(r => r.tokens.total), [known(120)]);
  assert.equal(result.diagnostics[0]?.code, 'codex_usage_incomplete');
});
