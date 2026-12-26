import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadDashboardSnapshot } from '../src/application/dashboard.ts';
import { known, notProvided } from '../src/domain/availability.ts';
import type { UsageRecord } from '../src/domain/records.ts';
import { tokenCounts } from '../src/domain/tokens.ts';
import { openDatabase } from '../src/storage/db.ts';
import { ingestRecords } from '../src/storage/ingest.ts';
import { ingestPerformanceEvents, type PerformanceEventInput } from '../src/storage/perf-store.ts';

const rolling = { rolling24h: true } as const;

function event(eventSeq: string, completedAt: string | null, overrides: Partial<PerformanceEventInput> = {}): PerformanceEventInput {
  return {
    sourceId: 'hermes-perf', agent: 'hermes', provider: 'Anthropic', account: null, projectId: null,
    sessionKey: 'synthetic', eventSeq, model: 'claude-sonnet-4', reasoningEffort: null,
    periodKey: '2026-10-31', startedAt: null, completedAt, measurementKind: 'turn_completion',
    ttftMs: null, reasoningDurationMs: null, generationDurationMs: null, e2eLatencyMs: 1000,
    visibleOutputTokens: null, reasoningTokens: null, inputTokens: null, cacheReadTokens: null,
    contextUsedTokens: null, contextWindowTokens: null, compactedCount: 10, apiCallCount: 20,
    provenance: 'local_sqlite', confidence: 'medium', ...overrides,
  };
}

function usage(key: string, total: number, startedAt?: string, endedAt?: string, overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    sourceId: 'hermes-statedb', collectorId: 'hermes-statedb', collectorPriority: 10,
    agent: 'hermes', grain: 'session', periodKey: key, sessionId: known(key),
    provider: known('anthropic'), channel: notProvided(), model: known('claude-sonnet-4'), account: notProvided(),
    project: null, tokens: tokenCounts({ total: known(total) }), actualCost: null, estimatedCost: null,
    provenance: 'exact_local', confidence: 'high', rawHash: key,
    timestamps: { recordedAt: '2026-12-14T08:00:00.000Z', ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}) },
    ...overrides,
  };
}

test('legacy rolling24h request is the local calendar day and drops the previous local day at midnight', () => {
  const db = openDatabase({ file: ':memory:' });
  const zone = 'Asia/Kolkata';
  const during = '2026-12-14T08:00:00.000Z'; // 13:30 IST
  const yesterdayLate = '2026-12-13T18:29:00.000Z'; // 23:59 IST on 2026-12-13
  const todayMidnight = '2026-12-13T18:30:00.000Z'; // 00:00 IST on 2026-12-14
  try {
    ingestRecords(db.db, [
      usage('2026-12-13', 4, yesterdayLate, '2026-12-13T18:40:00.000Z', { grain: 'daily' }),
      usage('2026-12-14', 9, todayMidnight, during, { grain: 'daily' }),
      usage('2026-12-15', 3, '2026-12-14T18:30:00.000Z', '2026-12-14T19:00:00.000Z', { grain: 'daily' }),
      usage('yesterday-late', 11, yesterdayLate, '2026-12-13T18:40:00.000Z'),
      usage('today-midnight', 13, todayMidnight, '2026-12-14T03:00:00.000Z'),
    ]);
    ingestPerformanceEvents(db.db, [
      event('yesterday', yesterdayLate, { periodKey: '2026-12-13' }),
      event('today-midnight', todayMidnight, { periodKey: '2026-12-14' }),
      event('next-day', '2026-12-14T18:30:00.000Z', { periodKey: '2026-12-15' }),
    ]);
    const today = loadDashboardSnapshot(db.db, rolling, { now: () => new Date(during), timeZone: zone });
    assert.deepEqual(today.metadata.range, { from: '2026-12-14', to: '2026-12-14' });
    assert.equal(today.metadata.rolling24h, undefined);
    assert.equal(today.metadata.defaultRangeApplied, false);
    assert.doesNotMatch(today.historicalValuation?.coverage.text ?? '', /calendar-day evidence/i);
    assert.deepEqual(today.localUsage.byAgent[0]?.tokens.total, known(9));
    assert.deepEqual(today.localUsage.byDay.map(row => row.key), ['2026-12-14']);
    assert.deepEqual(today.localUsage.recentSessions?.map(row => row.sessionId), ['today-midnight']);
    assert.deepEqual(today.localUsage.performanceEvents?.map(row => row.eventSeq), ['today-midnight']);

    const rolled = loadDashboardSnapshot(db.db, rolling, { now: () => new Date('2026-12-14T18:30:00.000Z'), timeZone: zone });
    assert.deepEqual(rolled.metadata.range, { from: '2026-12-15', to: '2026-12-15' });
    assert.equal(rolled.metadata.rolling24h, undefined);
    assert.deepEqual(rolled.localUsage.byAgent[0]?.tokens.total, known(3));
    assert.deepEqual(rolled.localUsage.recentSessions ?? [], []);
    assert.deepEqual(rolled.localUsage.performanceEvents?.map(row => row.eventSeq), ['next-day']);
  } finally {
    db.close();
  }
});

test('a legacy rolling flag cannot be combined with calendar dates', () => {
  const db = openDatabase({ file: ':memory:' });
  try {
    assert.throws(() => loadDashboardSnapshot(db.db, { rolling24h: true, from: '2026-12-14', to: '2026-12-14' }), /calendar dates/i);
  } finally {
    db.close();
  }
});
