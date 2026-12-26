import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { CollectorRegistry } from '../src/collectors/registry.ts';
import { collectResult } from '../src/collectors/types.ts';
import type { HistoryCollector } from '../src/collectors/types.ts';
import { ApplicationRuntime } from '../src/application/runtime.ts';
import { openDatabase } from '../src/storage/db.ts';
import { parseReport } from '../src/collectors/ccusage/parse.ts';
import { normalizeReport } from '../src/collectors/ccusage/normalize.ts';
import { readFixtureJson } from './helpers/fixtures.ts';

const withRuntime = async (run: (runtime: ApplicationRuntime, file: string) => Promise<void>): Promise<void> => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-runtime-'));
  const file = path.join(directory, 'usage.db');
  const runtime = new ApplicationRuntime({
    config: loadConfig({}, { dbPath: file, dataDir: directory, hermesEnabled: false, ccusageEnabled: false }),
  });
  try {
    await run(runtime, file);
  } finally {
    runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
};

const fixtureRecords = () =>
  normalizeReport(parseReport(readFixtureJson('ccusage/unified-daily.json')), {
    agent: 'claude',
    recordedAt: '2026-09-26T00:00:00.000Z',
  }).records;

test('simultaneous refresh requests join one active run', async () => {
  let collectCalls = 0;
  const history: HistoryCollector = {
    kind: 'history',
    id: 'ccusage',
    description: 'slow',
    version: '1',
    collect: async () => {
      collectCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return collectResult('ok', fixtureRecords(), []);
    },
  };
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-join-'));
  const file = path.join(directory, 'usage.db');
  const runtime = new ApplicationRuntime({
    config: loadConfig({}, { dbPath: file, dataDir: directory, hermesEnabled: false, ccusageEnabled: false }),
    registry: new CollectorRegistry({ history: [history] }),
    context: {},
  });
  try {
    runtime.open();
    const first = runtime.refreshNow();
    const second = runtime.refreshNow();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(collectCalls, 1);
    assert.equal(a.status, 'ok');
    assert.equal(b.status, 'ok');
    assert.equal(a.startedAt, b.startedAt);
    assert.equal(a.finishedAt, b.finishedAt);
    assert.equal(runtime.getRefreshState().status, 'ok');
  } finally {
    runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('runtime snapshot and refresh state stay available after a successful refresh', async () => {
  await withRuntime(async (runtime) => {
    runtime.open();
    assert.equal(runtime.getRefreshState().status, 'idle');
    const snapshot = runtime.getSnapshot();
    assert.equal('localUsage' in snapshot, true);
    assert.equal('providerUsage' in snapshot, true);
    const refreshed = await runtime.refreshNow();
    assert.equal(refreshed.status, 'ok');
    assert.equal(runtime.getSnapshot().collection.lastRefresh?.status, 'ok');
  });
});

test('operations fail closed after the runtime releases the database', async () => {
  await withRuntime(async (runtime) => {
    runtime.open();
    runtime.close();
    assert.throws(() => runtime.getSnapshot());
    await assert.rejects(() => runtime.refreshNow());
  });
});

test('a desktop refresh stamps each collector from the injected clock, not the run start', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-runtime-clock-'));
  const file = path.join(directory, 'usage.db');
  const refreshStart = '2026-09-27T12:00:00.000Z';
  const runStart = '2026-09-27T12:00:00.100Z';
  const firstFinish = '2026-09-27T12:00:01.000Z';
  const secondFinish = '2026-09-27T12:00:02.000Z';
  const runFinish = '2026-09-27T12:00:03.000Z';
  const refreshFinish = '2026-09-27T12:00:04.000Z';
  const times = [refreshStart, runStart, firstFinish, secondFinish, runFinish, refreshFinish];
  let calls = 0;
  const runtime = new ApplicationRuntime({
    config: loadConfig({}, { dbPath: file, dataDir: directory, hermesEnabled: false, ccusageEnabled: false }),
    registry: new CollectorRegistry({
      history: [
        {
          kind: 'history',
          id: 'first',
          description: 'first',
          version: '1',
          collect: async () => collectResult('ok', fixtureRecords(), []),
        },
        {
          kind: 'history',
          id: 'second',
          description: 'second',
          version: '1',
          collect: async () => collectResult('empty', [], []),
        },
      ],
    }),
    context: {},
    now: () => new Date(times[Math.min(calls++, times.length - 1)]!),
  });
  try {
    runtime.open();
    const state = await runtime.refreshNow();
    assert.equal(state.status, 'ok');
    assert.equal(state.startedAt, refreshStart);
    assert.equal(state.finishedAt, refreshFinish);
    const handle = openDatabase({ file });
    try {
      const runs = handle.db
        .prepare('SELECT source_id, started_at, finished_at FROM collect_runs ORDER BY id')
        .all() as Array<{ source_id: string; started_at: string; finished_at: string }>;
      assert.deepEqual(
        runs.map((run) => run.source_id),
        ['first', 'second'],
      );
      assert.deepEqual(
        runs.map((run) => run.started_at),
        [runStart, runStart],
      );
      assert.deepEqual(
        runs.map((run) => run.finished_at),
        [firstFinish, secondFinish],
      );
      for (const run of runs) {
        assert.equal(run.finished_at >= run.started_at, true);
        assert.notEqual(run.finished_at, runStart);
      }
    } finally {
      handle.close();
    }
  } finally {
    runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
