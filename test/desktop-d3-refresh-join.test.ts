/**
 * D3 single-refresh invariant, proven against the real ApplicationRuntime: the
 * scheduler, the tray's `Refresh now` and the renderer's IPC path all resolve to
 * one runtime collection when they overlap, and the runtime's join behaviour is
 * untouched.
 */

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
import { BackgroundRefreshController } from '../src/desktop/background.ts';
import { parseReport } from '../src/collectors/ccusage/parse.ts';
import { normalizeReport } from '../src/collectors/ccusage/normalize.ts';
import { readFixtureJson } from './helpers/fixtures.ts';
import { FakeSchedulerClock, settle } from './helpers/background.ts';

const fixtureRecords = () =>
  normalizeReport(parseReport(readFixtureJson('ccusage/unified-daily.json')), {
    agent: 'claude',
    recordedAt: '2026-09-26T00:00:00.000Z',
  }).records;

/**
 * A real runtime whose one collector is held open until `release()`, so the
 * window in which other callers arrive is exact — no sleeping.
 */
const createGatedDesktop = (options: { refreshOnLaunch?: boolean } = {}) => {
  let collectCalls = 0;
  let releaseCollection: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseCollection = resolve;
  });
  const history: HistoryCollector = {
    kind: 'history',
    id: 'ccusage',
    description: 'gated',
    version: '1',
    collect: async () => {
      collectCalls += 1;
      await gate;
      return collectResult('ok', fixtureRecords(), []);
    },
  };
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-d3-join-'));
  const clock = new FakeSchedulerClock();
  const runtime = new ApplicationRuntime({
    config: loadConfig({}, { dbPath: path.join(directory, 'usage.db'), dataDir: directory, hermesEnabled: false, ccusageEnabled: false }),
    registry: new CollectorRegistry({ history: [history] }),
    context: {},
    now: () => new Date(clock.now()),
  });
  runtime.open();
  const controller = new BackgroundRefreshController({
    runtime,
    now: clock.now,
    timers: clock,
    ...(options.refreshOnLaunch === undefined ? {} : { refreshOnLaunch: options.refreshOnLaunch }),
  });
  return {
    runtime,
    controller,
    clock,
    collectCalls: () => collectCalls,
    release: () => releaseCollection?.(),
    dispose: () => {
      controller.dispose();
      runtime.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
};

test('scheduled, tray and renderer refreshes converge on one runtime collection', async () => {
  const desktop = createGatedDesktop({ refreshOnLaunch: false });
  try {
    desktop.controller.start();
    desktop.clock.advance(900_000); // the periodic wake-up
    await settle();
    assert.equal(desktop.collectCalls(), 1, 'the scheduled run is in flight');
    const scheduledStartedAt = desktop.runtime.getRefreshState().startedAt;
    assert.equal(typeof scheduledStartedAt, 'string');

    const trayRefresh = desktop.controller.refreshNow();
    const rendererRefresh = desktop.runtime.refreshNow();
    desktop.release();
    const [trayState, rendererState] = await Promise.all([trayRefresh, rendererRefresh]);

    assert.equal(desktop.collectCalls(), 1, 'only one underlying collection ran');
    assert.equal(trayState?.startedAt, scheduledStartedAt, 'the tray refresh joined the scheduled run');
    assert.equal(rendererState.startedAt, scheduledStartedAt, 'the renderer refresh joined the same run');
    assert.equal(trayState?.finishedAt, rendererState.finishedAt);
    assert.equal(trayState?.status, 'ok');
    assert.equal(desktop.runtime.getRefreshState().finishedAt, trayState?.finishedAt);
    assert.equal(desktop.controller.getState().lastFinishedAt, trayState?.finishedAt);
    assert.equal(desktop.runtime.getSnapshot().collection.runs.length, 1, 'one recorded run, one writer');
  } finally {
    desktop.dispose();
  }
});

test('the startup refresh and a renderer refresh share the same collection', async () => {
  const desktop = createGatedDesktop();
  try {
    desktop.controller.start();
    assert.equal(desktop.collectCalls(), 1, 'the startup refresh starts immediately');
    const startedAt = desktop.runtime.getRefreshState().startedAt;

    const rendererRefresh = desktop.runtime.refreshNow();
    desktop.release();
    const rendererState = await rendererRefresh;

    assert.equal(desktop.collectCalls(), 1, 'no second collection was started');
    assert.equal(rendererState.startedAt, startedAt);
    await settle();
    assert.equal(desktop.controller.getState().status, 'ok');
    assert.equal(desktop.controller.getState().lastFinishedAt, rendererState.finishedAt);
    assert.equal(desktop.controller.getState().nextScheduledAt, desktop.clock.iso(desktop.clock.currentMs + 900_000));
    assert.equal(desktop.runtime.getSnapshot().collection.runs.length, 1);
  } finally {
    desktop.dispose();
  }
});

test('the schedule starts a new collection only after the interval', async () => {
  const desktop = createGatedDesktop({ refreshOnLaunch: false });
  try {
    desktop.controller.start();
    desktop.clock.advance(900_000);
    await settle();
    desktop.release();
    await settle();
    assert.equal(desktop.collectCalls(), 1);

    desktop.clock.advance(899_999);
    await settle();
    assert.equal(desktop.collectCalls(), 1, 'not due yet');
    desktop.clock.advance(1);
    await settle();
    assert.equal(desktop.collectCalls(), 2, 'the next interval starts a new collection');
    assert.equal(desktop.runtime.getSnapshot().collection.runs.length, 2);
  } finally {
    desktop.dispose();
  }
});

test('a refresh request refused by a closed runtime is reported, not thrown', async () => {
  const desktop = createGatedDesktop({ refreshOnLaunch: false });
  try {
    desktop.controller.start();
    desktop.runtime.close();
    assert.equal(await desktop.controller.refreshNow(), undefined, 'a refused request resolves, never throws');
    assert.equal(desktop.collectCalls(), 0);
    assert.equal(desktop.controller.getState().status, 'error');
    assert.equal(desktop.controller.getState().lastFinishedAt, undefined, 'no completion time is invented');
  } finally {
    desktop.dispose();
  }
});
