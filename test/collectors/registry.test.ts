import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProductionRegistry } from '../../src/application/collector-registry.ts';
import { runCollection } from '../../src/application/collect.ts';
import { LOCAL_COLLECTOR_IDS, LOCAL_COLLECTORS_ENABLED_BY_DEFAULT, loadConfig } from '../../src/config.ts';
import { COLLECTOR_PRIORITY } from '../../src/domain/records.ts';
import { openDatabase } from '../../src/storage/db.ts';
import { CollectorRegistry } from '../../src/collectors/registry.ts';
import path from 'node:path';
import { jsonl, withSyntheticHome } from './helpers.ts';

const allOn = Object.fromEntries(LOCAL_COLLECTOR_IDS.map((id) => [id, true]));
const historyIds = (env: NodeJS.ProcessEnv, overrides: Parameters<typeof loadConfig>[1] = {}): string[] =>
  createProductionRegistry(loadConfig({ env, home: 'synthetic-home' }, { ccusageEnabled: false, hermesEnabled: false, ...overrides }))
    .history()
    .map((collector) => collector.id);

test('every local collector has an explicit dedup priority that yields Claude to ccusage', () => {
  assert.deepEqual(
    LOCAL_COLLECTOR_IDS.map((id) => [id, COLLECTOR_PRIORITY[id]]),
    [['claude-code-local', 25], ['cursor-local', 15], ['kiro-local', 15], ['opencode-local', 15], ['cline-local', 15]],
  );
  assert.ok(COLLECTOR_PRIORITY['claude-code-local'] > COLLECTOR_PRIORITY.ccusage);
  assert.ok(COLLECTOR_PRIORITY['opencode-local'] < COLLECTOR_PRIORITY.ccusage);
});

test('local collectors register after the existing history collectors, each switchable by id', () => {
  const base = ['t3code-antigravity', 't3code-grok-usage', 'antigravity-native'];
  assert.deepEqual(historyIds({}, { localCollectors: allOn }), [...base, ...LOCAL_COLLECTOR_IDS]);
  assert.deepEqual(
    historyIds({}, { localCollectors: { ...allOn, 'cursor-local': false, 'kiro-local': false } }),
    [...base, 'claude-code-local', 'opencode-local', 'cline-local'],
  );
  assert.deepEqual(historyIds({}), LOCAL_COLLECTORS_ENABLED_BY_DEFAULT ? [...base, ...LOCAL_COLLECTOR_IDS] : base);
});

test('environment lists enable and disable collectors; disable wins and overrides win over both', () => {
  const env = {
    AI_USAGE_HUB_ENABLE_COLLECTORS: ' claude-code-local, OPENCODE-LOCAL ,cline-local,not-a-collector',
    AI_USAGE_HUB_DISABLE_COLLECTORS: 'cline-local',
  };
  const configured = loadConfig({ env, home: 'synthetic-home' }).localCollectors;
  assert.equal(configured?.['claude-code-local'], true);
  assert.equal(configured?.['opencode-local'], true);
  assert.equal(configured?.['cline-local'], false);
  assert.equal(configured?.['cursor-local'], LOCAL_COLLECTORS_ENABLED_BY_DEFAULT);
  const overridden = loadConfig({ env, home: 'synthetic-home' }, { localCollectors: { 'cline-local': true, 'claude-code-local': false } });
  assert.equal(overridden.localCollectors?.['cline-local'], true);
  assert.equal(overridden.localCollectors?.['claude-code-local'], false);
});

test('a configuration without local toggles uses the default for every collector', () => {
  const config = { ...loadConfig({ env: {}, home: 'synthetic-home' }, { ccusageEnabled: false, hermesEnabled: false }), localCollectors: undefined };
  const ids = createProductionRegistry(config).history().map((collector) => collector.id);
  assert.equal(LOCAL_COLLECTOR_IDS.every((id) => ids.includes(id) === LOCAL_COLLECTORS_ENABLED_BY_DEFAULT), true);
});

test('a full collection over a synthetic home fails soft for absent tools and stores present ones', async () => {
  await withSyntheticHome(async ({ home, write }) => {
    write(path.join('.claude', 'projects', 'p', 's.jsonl'), jsonl([{
      type: 'assistant',
      sessionId: 's',
      timestamp: '2026-02-10T09:00:00.000Z',
      requestId: 'req_1',
      message: { id: 'msg_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 5 } },
    }]));
    const config = loadConfig({ env: {}, home }, {
      dataDir: home,
      dbPath: path.join(home, 'usage.db'),
      ccusageEnabled: false,
      hermesEnabled: false,
      localCollectors: allOn,
    });
    const local = createProductionRegistry(config).history().filter((collector) => (LOCAL_COLLECTOR_IDS as readonly string[]).includes(collector.id));
    const handle = openDatabase({ file: config.dbPath });
    try {
      const result = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ history: local }),
        context: { home, timeZone: 'UTC' },
      });
      const statuses = Object.fromEntries(result.report
        .filter((entry) => (LOCAL_COLLECTOR_IDS as readonly string[]).includes(entry.collector))
        .map((entry) => [entry.collector, entry.status]));
      assert.deepEqual(statuses, {
        'claude-code-local': 'ok',
        'cursor-local': 'unavailable',
        'kiro-local': 'unavailable',
        'opencode-local': 'unavailable',
        'cline-local': 'unavailable',
      });
      assert.equal(result.summary.byAgent.find((row) => row.key === 'claude')?.tokens.total.value, 15);
    } finally {
      handle.close();
    }
  });
});
