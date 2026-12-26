import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {ingestPerformanceEvents, loadPerformanceEvents} from './src/storage/perf-store.ts';
import {attributeProvenance, observationFromStoredAttribution, COLLECTOR_PARSER_PINS} from './src/desktop/shared/model-provenance.ts';

test('synthetic Codex ingestion admits segment settings and does not promote them', () => {
  const db = new DatabaseSync(':memory:');
  ingestPerformanceEvents(db, [{
    sourceId: 'codex-perf', agent: 'codex', provider: 'openai', account: null, projectId: null,
    sessionKey: 's', eventSeq: 'seg:1', model: 'gpt-test', reasoningEffort: 'high', periodKey: '2026-09-28',
    startedAt: '2026-09-28T12:00:00.000Z', completedAt: '2026-09-28T12:00:02.000Z', measurementKind: 'streaming_generation',
    ttftMs: 10, reasoningDurationMs: null, generationDurationMs: 20, e2eLatencyMs: 30,
    visibleOutputTokens: 4, reasoningTokens: 9000, inputTokens: 3, cacheReadTokens: 0,
    contextUsedTokens: 3, contextWindowTokens: 100, compactedCount: null, apiCallCount: 1,
    provenance: 'local_jsonl', confidence: 'high',
    attribution: {parserId: 'codex-segment', parserVersion: '2.0.0', evidenceClass: 'segment_setting', role: null},
  }]);
  const [stored] = loadPerformanceEvents(db);
  assert.equal(stored.attribution?.evidenceClass, 'segment_setting');
  assert.equal(stored.reasoningTokens, 9000);
  const observed = observationFromStoredAttribution(stored);
  const report = attributeProvenance(observed ? [observed] : [], COLLECTOR_PARSER_PINS, []);
  assert.equal(report.evidenceClasses.segment_setting.rows, 1);
  assert.equal(report.evidenceClasses.effective_request.rows, 0);
  assert.equal(report.combinations[0]?.effort, 'high');
  db.close();
});

test('Hermes and Antigravity stamps without an evidence class are not effective requests', () => {
  assert.equal(observationFromStoredAttribution({
    naturalKey: 'hermes-perf|s|1', provider: null, model: 'm', reasoningEffort: null, reasoningTokens: 50,
    completedAt: '2026-09-28T12:00:00.000Z', startedAt: null,
    attribution: {parserId: 'hermes-turn', parserVersion: '1.0.0', evidenceClass: null, role: null},
  }), null);
});
