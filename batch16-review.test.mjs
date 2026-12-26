import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {loadPerformanceEvents, ingestPerformanceEvents} from './src/storage/perf-store.ts';
import {syncCodexPerformance} from './src/collectors/perf/codex-perf.ts';
import {T3CodeGrokUsageCollector} from './src/collectors/t3code-grok-usage.ts';
import {attributeProvenance, observationsFromStoredEvent, observationFromUsageRecord, COLLECTOR_PARSER_PINS} from './src/desktop/shared/model-provenance.ts';
import {openHistoricalValuation} from './src/metrics/historical-valuation.ts';
import {known} from './src/domain/availability.ts';
import {tokenCounts} from './src/domain/tokens.ts';
import {openDatabase} from './src/storage/db.ts';
import {CollectorRegistry} from './src/collectors/registry.ts';
import {collectResult} from './src/collectors/types.ts';
import {runCollection} from './src/application/collect.ts';

const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name);

test('loadPerformanceEvents does not create schema on a legacy database', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE performance_events (
    id INTEGER PRIMARY KEY, natural_key TEXT, source_id TEXT, agent TEXT, provider TEXT, account TEXT,
    project_id TEXT, session_key TEXT, event_seq TEXT, model TEXT, reasoning_effort TEXT, period_key TEXT,
    started_at TEXT, completed_at TEXT, measurement_kind TEXT, ttft_ms REAL, reasoning_duration_ms REAL,
    generation_duration_ms REAL, e2e_latency_ms REAL, visible_output_tokens INTEGER, reasoning_tokens INTEGER,
    input_tokens INTEGER, cache_read_tokens INTEGER, context_used_tokens INTEGER, context_window_tokens INTEGER,
    compacted_count INTEGER, api_call_count INTEGER, provenance TEXT, confidence TEXT, raw_hash TEXT, updated_at TEXT)`);
  db.prepare(`INSERT INTO performance_events VALUES (1,'codex-perf|s|seg:1','codex-perf','codex','openai',NULL,NULL,'s','seg:1','m','high','2026-11-20',
    '2026-11-20T10:00:00.000Z','2026-11-20T10:00:02.000Z','streaming_generation',1,NULL,2,3,4,5,6,0,7,8,NULL,1,'local_jsonl','high','abc','2026-11-20T10:00:02.000Z')`).run();
  const before = tables(db);
  const [row] = loadPerformanceEvents(db);
  assert.equal(row.reasoningEffort, 'high');
  assert.equal(row.attribution, undefined);
  assert.deepEqual(tables(db), before);
  assert.equal(before.includes('performance_attribution'), false);
  db.close();
});

test('Codex synthetic file ingestion keeps the first observation and shows the conflict to provenance', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-b16-codex-'));
  const sess = path.join(dir, '2026', '11', '20');
  mkdirSync(sess, {recursive: true});
  const file = path.join(sess, 'rollout-1.jsonl');
  const line = (effort) => [
    JSON.stringify({timestamp: '2026-11-20T10:00:00.000Z', type: 'session_meta', payload: {id: 'sess-1', cwd: 'C:\\\\Work\\\\alpha-repo', model_provider: 'openai'}}),
    JSON.stringify({timestamp: '2026-11-20T10:00:01.000Z', type: 'turn_context', payload: {turn_id: 'turn-1', model: 'gpt-fixture', effort}}),
    JSON.stringify({timestamp: '2026-11-20T10:00:02.000Z', type: 'event_msg', payload: {type: 'item_completed', turn_id: 'turn-1', started_at_ms: 1795168801500, completed_at_ms: 1795168802000, item: {type: 'AgentMessage'}}}),
    JSON.stringify({timestamp: '2026-11-20T10:00:02.100Z', type: 'token_usage_record', payload: {turn_id: 'turn-1', usage: {input_tokens: 10, cached_input_tokens: 0, output_tokens: 4, reasoning_output_tokens: 0, total_tokens: 14}}}),
  ].join('\n');
  const db = new DatabaseSync(':memory:');
  try {
    writeFileSync(file, line('high'));
    const first = syncCodexPerformance(db, {sessionsDir: dir, timeZone: 'UTC', home: dir});
    assert.equal(first.inserted, 1);
    writeFileSync(file, line('low'));
    const second = syncCodexPerformance(db, {sessionsDir: dir, timeZone: 'UTC', home: dir, forceRescan: true});
    assert.equal(second.conflicts, 1);
    const stored = loadPerformanceEvents(db);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].reasoningEffort, 'high');
    assert.equal(stored[0].attribution?.evidenceClass, 'segment_setting');
    assert.ok((stored[0].conflictPayloads ?? []).length >= 1);
    const report = attributeProvenance(observationsFromStoredEvent(stored[0]), COLLECTOR_PARSER_PINS, []);
    assert.equal(report.rejected.some(r => r.reason === 'conflicting_duplicate'), true);
    assert.equal(report.evidenceClasses.effective_request.rows, 0);
  } finally {
    db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('billing and monetary disagreement is a conflict, not an overwrite', () => {
  const db = new DatabaseSync(':memory:');
  const base = {
    sourceId: 'codex-perf', agent: 'codex', provider: 'openai', account: null, projectId: null,
    sessionKey: 's', eventSeq: 'seg:1', model: 'm', reasoningEffort: 'high', periodKey: '2026-11-20',
    startedAt: '2026-11-20T10:00:00.000Z', completedAt: '2026-11-20T10:00:02.000Z', measurementKind: 'streaming_generation',
    ttftMs: 1, reasoningDurationMs: null, generationDurationMs: 2, e2eLatencyMs: 3,
    visibleOutputTokens: 4, reasoningTokens: 0, inputTokens: 10, cacheReadTokens: 0,
    contextUsedTokens: 10, contextWindowTokens: 100, compactedCount: null, apiCallCount: 1,
    provenance: 'local_jsonl', confidence: 'high',
    attribution: {parserId: 'codex-segment', parserVersion: '2.0.0', evidenceClass: 'segment_setting', role: null},
    billingEvidenceId: 'bill-a',
    actualExpenditure: {currency: 'INR', numerator: '10', denominator: '1'},
  };
  ingestPerformanceEvents(db, [base]);
  const again = ingestPerformanceEvents(db, [{...base, billingEvidenceId: 'bill-b', actualExpenditure: {currency: 'INR', numerator: '99', denominator: '1'}}]);
  assert.equal(again.conflicts, 1);
  assert.equal(again.updated, 0);
  const [stored] = loadPerformanceEvents(db);
  assert.equal(stored.billingEvidenceId, 'bill-a');
  const report = attributeProvenance(observationsFromStoredEvent(stored), COLLECTOR_PARSER_PINS, []);
  assert.equal(report.rejected.some(r => r.reason === 'conflicting_duplicate'), true);
  db.close();
});

test('implicit-home performance failure is visible and is not a registered collector report', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-b16-implicit-'));
  const broken = path.join(dir, 'not-a-directory');
  writeFileSync(broken, 'x');
  const missing = path.join(dir, 'missing');
  const handle = openDatabase({file: ':memory:', createDirectories: false});
  try {
    const history = {kind: 'history', id: 'ccusage', description: 'synthetic', version: '0', async collect() { return collectResult('empty', [], []); }};
    const result = await runCollection({
      db: handle.db,
      registry: new CollectorRegistry({history: [history]}),
      context: {},
      performanceFixtures: {
        antigravityConversationsDir: missing,
        codexSessionsDir: broken,
        hermesDbPath: missing,
        t3StateDbPath: missing,
      },
    });
    assert.deepEqual(result.report.map(r => r.collector), ['ccusage']);
    assert.equal(handle.db.prepare('SELECT count(*) n FROM collect_runs WHERE source_id=?').get('codex-perf').n, 0);
    assert.equal(result.diagnostics.some(d => d.collector === 'codex-perf' && d.entries.some(e => e.code === 'perf_source_incomplete')), true);
  } finally {
    handle.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Grok cache records enter model usage and are priced only by the historical registry', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-b16-grok-'));
  const file = path.join(dir, 'cache.json');
  const stamp = Date.parse('2026-11-23T10:00:00Z');
  writeFileSync(file, JSON.stringify({version: 17, models: ['grok-fixture'], sessions: ['session-a'], files: {a: {p: 'grok', r: [[stamp, 0, 0, 1000000, 2000000, 0, 100000, 100000, 'same', 0, 0]]}}}));
  try {
    const collected = await new T3CodeGrokUsageCollector(file).collect({timeZone: 'Asia/Kolkata'});
    const daily = collected.data.find(r => r.grain === 'daily');
    assert.ok(daily);
    assert.equal(daily.actualCost, null);
    const observed = observationFromUsageRecord(daily);
    assert.equal(observed.evidenceClass, 'model_usage');
    assert.equal(observed.recordedEffort, null);
    assert.equal(observed.role, null);
    assert.equal(Object.hasOwn(observed, 'ttftMs'), false);
    const sku = {provider: 'xai', product: 'api', model: 'grok-fixture', tier: 'standard', region: 'global', mode: 'text', contextBand: 'short', cacheTtl: '30m'};
    const from = '2026-11-01T00:00:00.000Z', to = '2026-12-01T00:00:00.000Z';
    const db = new DatabaseSync(':memory:');
    const registry = openHistoricalValuation(db);
    const rateId = registry.addRate({sku, effectiveFrom: from, effectiveTo: to, recordedAt: from, sourceKind: 'official_reviewed', sourceRef: 'synthetic reviewed evidence', sourceDigest: 'a'.repeat(64), rates: {input: '2.5', cacheRead: '0.1', cacheWrite: '5', output: '10', reasoning: '10'}});
    assert.equal(registry.value(rateId, sku, from, to, daily.tokens), null);
    const uncovered = attributeProvenance([observed], COLLECTOR_PARSER_PINS, [], [], []);
    assert.equal(uncovered.effortSpecificEstimates.length, 0);
    assert.equal(uncovered.actualExpenditure.length, 0);
    assert.equal(uncovered.withheld.some(w => w.id === observed.id && w.reason === 'historical_rate_unpinned'), true);
    const consistent = tokenCounts({input: known(1000000), cacheRead: known(2000000), cacheWrite: known(0), output: known(100000), reasoning: known(100000), total: known(3200000)});
    const valued = registry.value(rateId, sku, from, to, consistent);
    assert.equal(valued.usdNumerator, '4700000000000');
    const report = attributeProvenance([observed], COLLECTOR_PARSER_PINS, [], [], [{observationId: observed.id, rateId, usdNumerator: valued.usdNumerator, usdDenominator: valued.usdDenominator}]);
    assert.equal(report.evidenceClasses.model_usage.rows, 1);
    assert.equal(report.effortSpecificEstimates.length, 0);
    assert.equal(report.actualExpenditure.length, 0);
    assert.equal(report.effortIndependentEstimates.length, 0);
    assert.equal(report.withheld.some(w => w.id === observed.id && w.reason === 'quote_substitution'), true);
    db.close();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
