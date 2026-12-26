import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ClineLocalCollector, clineTaskRoots } from '../../src/collectors/cline/collector.ts';
import { localEnvironment } from '../../src/collectors/local-fs.ts';
import { known, unknown, valueOf } from '../../src/domain/availability.ts';
import { RECORDED_AT, byGrain, withSyntheticHome } from './helpers.ts';

const PROMPT_SENTINEL = 'SYNTHETIC-TASK-PROMPT-must-never-be-stored';
const GLOBAL = path.join('AppData', 'Roaming', 'Code', 'User', 'globalStorage');
const CLINE_TASK = path.join(GLOBAL, 'saoudrizwan.claude-dev', 'tasks', '1770000000000');
const ROO_TASK = path.join(GLOBAL, 'rooveterinaryinc.roo-cline', 'tasks', 'roo-task-1');
const t = (iso: string): number => Date.parse(iso);

const apiRequest = (ts: number, info: Record<string, unknown>) => ({
  ts,
  type: 'say',
  say: 'api_req_started',
  text: JSON.stringify({ request: `<task>${PROMPT_SENTINEL}</task>`, ...info }),
});

const collect = (home: string) =>
  new ClineLocalCollector({ platform: 'win32', recordedAt: RECORDED_AT }).collect({ home, timeZone: 'UTC' });

test('reports unavailable when neither extension has task history', async () => {
  await withSyntheticHome(async ({ home }) => {
    const result = await collect(home);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.diagnostics[0]?.code, 'cline_not_found');
  });
});

test('reads Cline requests with the model in use at each request and drops request text', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join(CLINE_TASK, 'task_metadata.json'), JSON.stringify({
      files_in_context: [{ path: 'src/secret-file.ts' }],
      model_usage: [
        { ts: t('2026-02-04T12:00:00Z'), model_id: 'gpt-5', model_provider_id: 'openai', mode: 'act' },
        { ts: t('2026-02-04T09:00:00Z'), model_id: 'claude-sonnet-4-5', model_provider_id: 'anthropic', mode: 'plan' },
      ],
    }));
    write(path.join(CLINE_TASK, 'ui_messages.json'), JSON.stringify([
      { ts: t('2026-02-04T09:00:00Z'), type: 'say', say: 'task', text: PROMPT_SENTINEL },
      apiRequest(t('2026-02-04T09:00:10Z'), { tokensIn: 100, tokensOut: 50, cacheWrites: 200, cacheReads: 1000, cost: 0.02 }),
      apiRequest(t('2026-02-04T09:00:10Z'), { tokensIn: 100, tokensOut: 50, cacheWrites: 200, cacheReads: 1000, cost: 0.02 }),
      apiRequest(t('2026-02-04T09:05:00Z'), { tokensIn: 10, tokensOut: 5, cost: 0.01 }),
      apiRequest(t('2026-02-04T09:06:00Z'), {}),
      apiRequest(t('2026-02-04T13:00:00Z'), { tokensIn: 300, tokensOut: 30, cacheWrites: 0, cacheReads: 0, cost: 0.03 }),
      { ts: t('2026-02-04T13:00:30Z'), type: 'say', say: 'text', text: PROMPT_SENTINEL },
    ]));

    const result = await collect(home);
    assert.equal(result.status, 'ok');
    const daily = byGrain(result.data, 'daily');
    assert.deepEqual(daily.map((record) => [record.agent, valueOf(record.model), valueOf(record.provider)]), [
      ['cline', 'claude-sonnet-4-5', 'anthropic'],
      ['cline', 'gpt-5', 'openai'],
    ]);
    const sonnet = daily[0]!;
    assert.deepEqual(sonnet.tokens.input, known(110));
    assert.deepEqual(sonnet.tokens.output, known(55));
    assert.deepEqual(sonnet.tokens.cacheRead, known(1000));
    assert.deepEqual(sonnet.tokens.cacheWrite, known(200));
    assert.deepEqual(sonnet.tokens.total, known(1365));
    assert.deepEqual(sonnet.estimatedCost?.amount, known(0.03));
    assert.equal(sonnet.collectorPriority, 15);
    assert.deepEqual(byGrain(result.data, 'session').map((record) => record.periodKey), ['1770000000000', '1770000000000']);

    const output = JSON.stringify(result);
    assert.equal(output.includes(PROMPT_SENTINEL), false);
    assert.equal(output.includes('secret-file'), false);
  });
});

test('Roo Code requests on the OpenAI protocol keep input uncached; zero cost is unknown', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join(ROO_TASK, 'ui_messages.json'), JSON.stringify([
      apiRequest(t('2026-02-05T09:00:00Z'), { tokensIn: 1000, tokensOut: 100, cacheWrites: 0, cacheReads: 400, cost: 0, apiProtocol: 'openai' }),
      apiRequest(t('2026-02-05T09:01:00Z'), { tokensIn: 100, tokensOut: 10, cacheWrites: 0, cacheReads: 400, cost: 0.01, apiProtocol: 'openai' }),
    ]));
    const result = await collect(home);
    const day = byGrain(result.data, 'daily')[0]!;
    assert.equal(day.agent, 'roo-code');
    assert.deepEqual(day.model, unknown());
    assert.deepEqual(day.tokens.input, unknown(), 'a prompt total below its cache reads cannot yield an uncached input');
    assert.deepEqual(day.tokens.total, unknown());
    assert.deepEqual(day.estimatedCost?.amount, unknown());

    write(path.join(ROO_TASK, 'ui_messages.json'), JSON.stringify([
      apiRequest(t('2026-02-05T09:00:00Z'), { tokensIn: 1000, tokensOut: 100, cacheWrites: 0, cacheReads: 400, cost: 0.05, apiProtocol: 'openai' }),
    ]));
    const clean = byGrain((await collect(home)).data, 'daily')[0]!;
    assert.deepEqual(clean.tokens.input, known(600));
    assert.deepEqual(clean.tokens.total, known(1100));
  });
});

test('an unreadable task makes the result partial and keeps other tasks', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join(CLINE_TASK, 'ui_messages.json'), JSON.stringify([
      apiRequest(t('2026-02-04T09:00:10Z'), { tokensIn: 1, tokensOut: 1, cost: 0.001 }),
      apiRequest(t('2026-02-04T09:00:20Z'), { tokensIn: 'many', tokensOut: 1 }),
    ]));
    write(path.join(GLOBAL, 'saoudrizwan.claude-dev', 'tasks', 'broken', 'ui_messages.json'), '[{"ts":');
    const result = await collect(home);
    assert.equal(result.status, 'partial');
    assert.equal(byGrain(result.data, 'daily').length, 1);
    const codes = result.diagnostics.map((entry) => entry.code);
    assert.ok(codes.includes('cline_requests_skipped'));
    assert.ok(codes.includes('cline_inputs_incomplete'));
  });
});

test('discovers task roots in other VS Code-family editors and the standalone data directory', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks', 'x', 'ui_messages.json'), '[]');
    write(path.join('.cline', 'data', 'tasks', 'y', 'ui_messages.json'), '[]');
    write(path.join('Library', 'Application Support', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'tasks', 'z', 'ui_messages.json'), '[]');
    const windows = clineTaskRoots(localEnvironment({ home }, { platform: 'win32' }));
    assert.deepEqual(windows.map((root) => [root.agent, path.relative(home, root.directory)]), [
      ['cline', path.join('AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks')],
      ['cline', path.join('.cline', 'data', 'tasks')],
    ]);
    const mac = clineTaskRoots(localEnvironment({ home }, { platform: 'darwin' }));
    assert.deepEqual(mac.map((root) => root.agent), ['roo-code', 'cline']);
    const result = await new ClineLocalCollector({ platform: 'win32' }).collect({ home });
    assert.equal(result.status, 'empty');
  });
});
