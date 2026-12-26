import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { createProductionRegistry } from '../src/application/collector-registry.ts';
import { BAI_QUOTA_SOURCE_ID, BAI_BALANCE_SOURCE_ID } from '../src/collectors/bai/map.ts';
import { XAI_BALANCE_SOURCE_ID, XAI_BILLING_SOURCE_ID } from '../src/collectors/xai/map.ts';
import { XAI_HISTORICAL_COST_SOURCE_ID } from '../src/collectors/xai/historical-map.ts';
import { OPENAI_COSTS_SOURCE_ID } from '../src/collectors/openai/map.ts';
import { OPENAI_USAGE_SOURCE_ID } from '../src/collectors/openai/usage-map.ts';
import { ANTHROPIC_COSTS_SOURCE_ID } from '../src/collectors/anthropic/map.ts';
import { ANTHROPIC_USAGE_SOURCE_ID } from '../src/collectors/anthropic/usage-map.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ids = (collectors: readonly { id: string }[]): string[] => collectors.map((collector) => collector.id);

test('production registry contains the same collectors as the existing CLI wiring', () => {
  const registry = createProductionRegistry(loadConfig({}, {}));
  assert.deepEqual(ids(registry.history()), ['ccusage', 'hermes-statedb', 't3code-antigravity', 't3code-grok-usage', 'antigravity-native']);
  assert.deepEqual(ids(registry.quota()), [
    BAI_QUOTA_SOURCE_ID,
    'antigravity-quota-statusline',
    'hermes-auth-pool',
    'chatgpt-subscription',
    'claude-subscription',
    'grok-subscription',
  ]);
  assert.deepEqual(ids(registry.balance()), [BAI_BALANCE_SOURCE_ID, XAI_BALANCE_SOURCE_ID]);
  assert.deepEqual(ids(registry.billing()), [
    XAI_BILLING_SOURCE_ID,
    XAI_HISTORICAL_COST_SOURCE_ID,
    OPENAI_COSTS_SOURCE_ID,
    ANTHROPIC_COSTS_SOURCE_ID,
  ]);
  assert.deepEqual(ids(registry.providerUsage()), [OPENAI_USAGE_SOURCE_ID, ANTHROPIC_USAGE_SOURCE_ID]);
  assert.equal(
    registry.all().every((collector) => collector.kind !== undefined),
    true,
  );
});

test('ccusage and hermes flags do not disable automatic T3 Code discovery', () => {
  const none = createProductionRegistry(loadConfig({}, { ccusageEnabled: false, hermesEnabled: false }));
  assert.deepEqual(ids(none.history()), ['t3code-antigravity', 't3code-grok-usage', 'antigravity-native']);
  const ccusageOnly = createProductionRegistry(loadConfig({}, { hermesEnabled: false }));
  assert.deepEqual(ids(ccusageOnly.history()), ['ccusage', 't3code-antigravity', 't3code-grok-usage', 'antigravity-native']);
  const hermesOnly = createProductionRegistry(loadConfig({}, { ccusageEnabled: false }));
  assert.deepEqual(ids(hermesOnly.history()), ['hermes-statedb', 't3code-antigravity', 't3code-grok-usage', 'antigravity-native']);
});

test('production registry shares one B.AI probe and one xAI client across lanes', () => {
  const source = readFileSync(path.join(appRoot, 'src', 'application', 'collector-registry.ts'), 'utf8');
  assert.match(source, /const baiProbe = dependencies\.baiProbe \?\? new BaiStateProbe\(\)/);
  assert.match(source, /const xaiClient = dependencies\.xaiClient \?\? new XaiManagementClient\(\)/);
  assert.match(source, /new BaiQuotaCollector\(baiProbe\)/);
  assert.match(source, /new BaiBalanceCollector\(baiProbe\)/);
  assert.match(source, /new XaiBalanceCollector\(xaiClient\)/);
  assert.match(source, /new XaiBillingCollector\(xaiClient\)/);
  assert.match(source, /new XaiHistoricalCostCollector\(xaiClient\)/);
  assert.equal(source.includes('new BaiStateProbe();\n    const xaiClient'), false);
});

test('CLI collect entry uses the shared production registry and collection service', () => {
  const collectSrc = readFileSync(path.join(appRoot, 'src', 'cli', 'collect.ts'), 'utf8');
  assert.match(collectSrc, /createProductionRegistry/);
  assert.match(collectSrc, /runCollection/);
  assert.match(collectSrc, /createProductionCollectorContext/);
  assert.equal(collectSrc.includes('new CollectorRegistry'), false);
  assert.equal(collectSrc.includes('new CcusageHistoryCollector'), false);
  assert.equal(collectSrc.includes('new BaiStateProbe'), false);
});
