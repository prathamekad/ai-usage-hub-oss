import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CollectorRegistry } from '../src/collectors/registry.ts';
import { collectResult, diagnostic } from '../src/collectors/types.ts';
import type { HistoryCollector, QuotaCollector } from '../src/collectors/types.ts';
import { openDatabase } from '../src/storage/db.ts';
import { countObservations } from '../src/storage/ingest.ts';
import { loadObservations } from '../src/storage/query.ts';
import { parseReport } from '../src/collectors/ccusage/parse.ts';
import { normalizeReport } from '../src/collectors/ccusage/normalize.ts';
import { readFixtureJson } from './helpers/fixtures.ts';
import { runCollection } from '../src/application/collect.ts';
import { unavailableQuotaCollector } from '../src/collectors/unavailable.ts';

const withTempDb = async (run: (file: string) => Promise<void>): Promise<void> => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-collect-'));
  const file = path.join(directory, 'usage.db');
  try {
    await run(file);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const fixtureRecords = () =>
  normalizeReport(parseReport(readFixtureJson('ccusage/unified-daily.json')), {
    agent: 'claude',
    recordedAt: '2026-09-26T00:00:00.000Z',
  }).records;

const historyCollector = (
  status: 'ok' | 'partial' | 'empty' | 'error',
  records = fixtureRecords(),
): HistoryCollector => ({
  kind: 'history',
  id: 'ccusage',
  description: 'test history',
  version: '0.1.0',
  collect: async () => collectResult(status, status === 'empty' || status === 'error' ? [] : records, []),
});

test('collection ingests successful history and records collect_runs status', async () => {
  await withTempDb(async (file) => {
    const handle = openDatabase({ file });
    try {
      const records = fixtureRecords();
      const result = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ history: [historyCollector('ok', records)] }),
        context: {},
        now: () => new Date('2026-09-27T12:00:00.000Z'),
      });
      assert.equal(result.report.length, 1);
      assert.equal(result.report[0]!.collector, 'ccusage');
      assert.equal(result.report[0]!.status, 'ok');
      assert.equal(result.report[0]!.records, records.length);
      assert.equal(result.report[0]!.inserted, records.length);
      assert.equal(countObservations(handle.db), records.length);
      assert.equal(result.summary.byAgent.length > 0, true);
      const runs = handle.db.prepare('SELECT source_id, status, records FROM collect_runs').all() as Array<{
        source_id: string;
        status: string;
        records: number;
      }>;
      assert.equal(runs.length, 1);
      assert.equal(runs[0]!.source_id, 'ccusage');
      assert.equal(runs[0]!.status, 'ok');
    } finally {
      handle.close();
    }
  });
});

test('empty and error history results do not ingest or prune stored rows', async () => {
  await withTempDb(async (file) => {
    const handle = openDatabase({ file });
    try {
      const records = fixtureRecords();
      await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ history: [historyCollector('ok', records)] }),
        context: {},
      });
      const afterOk = countObservations(handle.db);
      const emptyResult = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ history: [historyCollector('empty')] }),
        context: {},
      });
      assert.equal(emptyResult.report[0]!.status, 'empty');
      assert.equal(emptyResult.report[0]!.inserted, 0);
      assert.equal(emptyResult.report[0]!.deleted, 0);
      assert.equal(countObservations(handle.db), afterOk);
      const errorResult = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ history: [historyCollector('error')] }),
        context: {},
      });
      assert.equal(errorResult.report[0]!.status, 'error');
      assert.equal(countObservations(handle.db), afterOk);
    } finally {
      handle.close();
    }
  });
});

test('partial history ingests without pruning missing observations', async () => {
  await withTempDb(async (file) => {
    const handle = openDatabase({ file });
    try {
      const records = fixtureRecords();
      await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ history: [historyCollector('ok', records)] }),
        context: {},
      });
      const subset = records.slice(0, 1);
      const partial = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ history: [historyCollector('partial', subset)] }),
        context: {},
      });
      assert.equal(partial.report[0]!.status, 'partial');
      assert.equal(partial.report[0]!.deleted, 0);
      assert.equal(loadObservations(handle.db).length >= subset.length, true);
      assert.equal(countObservations(handle.db), records.length);
    } finally {
      handle.close();
    }
  });
});

test('quota unavailable collectors record status and insert no snapshots', async () => {
  await withTempDb(async (file) => {
    const handle = openDatabase({ file });
    try {
      const quota: QuotaCollector = unavailableQuotaCollector(
        'chatgpt-subscription',
        'ChatGPT consumer subscription usage is not available until a documented programmatic source is integrated.',
      );
      const result = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ quota: [quota] }),
        context: {},
      });
      assert.equal(result.report[0]!.status, 'unavailable');
      assert.equal(result.report[0]!.records, 0);
      assert.equal(result.providerState.quotas.length, 0);
      const count = handle.db.prepare('SELECT COUNT(*) AS n FROM quota_snapshots').get() as { n: number };
      assert.equal(count.n, 0);
    } finally {
      handle.close();
    }
  });
});

test('collection result is JSON-serializable with the CLI report keys', async () => {
  await withTempDb(async (file) => {
    const handle = openDatabase({ file });
    try {
      const result = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({
          history: [historyCollector('ok')],
          quota: [unavailableQuotaCollector('grok-subscription', 'unavailable')],
        }),
        context: {},
      });
      const json = JSON.parse(
        JSON.stringify({
          report: result.report,
          summary: result.summary,
          providerState: result.providerState,
          billing: result.billing,
          providerUsage: result.providerUsage,
        }),
      ) as Record<string, unknown>;
      assert.deepEqual(Object.keys(json).sort(), ['billing', 'providerState', 'providerUsage', 'report', 'summary']);
      assert.equal('combinedTotal' in json, false);
      assert.equal(Array.isArray(json.report), true);
    } finally {
      handle.close();
    }
  });
});

test('collection service does not format console output', () => {
  const source = runCollection.toString();
  assert.equal(source.includes('console.log'), false);
  assert.equal(source.includes('console.error'), false);
});

test('diagnostics from collectors are preserved on the typed result', async () => {
  await withTempDb(async (file) => {
    const handle = openDatabase({ file });
    try {
      const collector: HistoryCollector = {
        kind: 'history',
        id: 'ccusage',
        description: 'test',
        version: '1',
        collect: async () =>
          collectResult('partial', fixtureRecords().slice(0, 1), [
            diagnostic('warn', 'ccusage_report_failed', 'focused report skipped'),
          ]),
      };
      const result = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ history: [collector] }),
        context: {},
      });
      assert.equal(result.diagnostics[0]!.collector, 'ccusage');
      assert.equal(result.diagnostics[0]!.entries[0]!.code, 'ccusage_report_failed');
    } finally {
      handle.close();
    }
  });
});

test('every collector records a fresh finishedAt at or after the shared run start', async () => {
  await withTempDb(async (file) => {
    const handle = openDatabase({ file });
    try {
      const runStart = '2026-09-27T12:00:00.000Z';
      const firstFinish = '2026-09-27T12:00:01.000Z';
      const secondFinish = '2026-09-27T12:00:02.000Z';
      const runFinish = '2026-09-27T12:00:03.000Z';
      const times = [runStart, firstFinish, secondFinish, runFinish];
      let calls = 0;
      const clock = () => new Date(times[Math.min(calls++, times.length - 1)]!);
      const result = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({
          history: [
            { ...historyCollector('ok'), id: 'first' },
            { ...historyCollector('ok'), id: 'second' },
          ],
        }),
        context: {},
        now: clock,
      });
      const runs = handle.db
        .prepare('SELECT source_id, started_at, finished_at FROM collect_runs ORDER BY id')
        .all() as Array<{ source_id: string; started_at: string; finished_at: string }>;
      assert.deepEqual(
        runs.map((run) => run.source_id),
        ['first', 'second'],
      );
      // One run-level start is shared by every collector row...
      assert.deepEqual(
        runs.map((run) => run.started_at),
        [runStart, runStart],
      );
      // ...and each row was finished when its own collector completed, not at the
      // run start (the pre-D1.1 regression wrote the initial timestamp everywhere).
      assert.deepEqual(
        runs.map((run) => run.finished_at),
        [firstFinish, secondFinish],
      );
      for (const run of runs) {
        assert.equal(run.finished_at >= run.started_at, true, 'finishedAt must never precede startedAt');
        assert.notEqual(run.finished_at, runStart);
      }
      assert.equal(result.startedAt, runStart);
      assert.equal(result.finishedAt, runFinish);
      assert.equal(result.finishedAt >= result.startedAt, true);
      assert.deepEqual(Object.keys(result).sort(), [
        'billing',
        'diagnostics',
        'finishedAt',
        'providerState',
        'providerUsage',
        'report',
        'startedAt',
        'summary',
      ]);
    } finally {
      handle.close();
    }
  });
});

test('a clock that moves backwards still cannot finish a collector before the run start', async () => {
  await withTempDb(async (file) => {
    const handle = openDatabase({ file });
    try {
      const runStart = '2026-09-27T12:00:05.000Z';
      const times = [runStart, '2026-09-27T11:59:00.000Z', '2026-09-27T12:00:06.000Z'];
      let calls = 0;
      await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({ history: [historyCollector('ok')] }),
        context: {},
        now: () => new Date(times[Math.min(calls++, times.length - 1)]!),
      });
      const run = handle.db.prepare('SELECT started_at, finished_at FROM collect_runs').get() as {
        started_at: string;
        finished_at: string;
      };
      assert.equal(run.started_at, runStart);
      assert.equal(run.finished_at, runStart);
      assert.equal(run.finished_at >= run.started_at, true);
    } finally {
      handle.close();
    }
  });
});

test('a fixed clock stamps one instant across run rows and result', async () => {
  await withTempDb(async (file) => {
    const handle = openDatabase({ file });
    try {
      const instant = '2026-09-27T12:00:00.000Z';
      const result = await runCollection({
        db: handle.db,
        registry: new CollectorRegistry({
          history: [historyCollector('ok'), { ...historyCollector('empty'), id: 'second' }],
        }),
        context: {},
        now: () => new Date(instant),
      });
      const runs = handle.db.prepare('SELECT started_at, finished_at FROM collect_runs ORDER BY id').all() as Array<{
        started_at: string;
        finished_at: string;
      }>;
      assert.equal(runs.length, 2);
      for (const run of runs) {
        assert.equal(run.started_at, instant);
        assert.equal(run.finished_at, instant);
      }
      assert.equal(result.startedAt, instant);
      assert.equal(result.finishedAt, instant);
    } finally {
      handle.close();
    }
  });
});
