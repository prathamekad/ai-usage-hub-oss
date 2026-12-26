/**
 * D3 background refresh controller: the 15 minute cadence, startup refresh,
 * offline skipping, pause/resume, suspend/resume and disposal.
 *
 * Clock and timer host are injected, so every cadence assertion is exact and no
 * test waits for a real interval.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BackgroundRefreshController } from '../src/desktop/background.ts';
import type { BackgroundRefreshState } from '../src/desktop/background.ts';
import { MIN_REFRESH_INTERVAL_MS } from '../src/desktop/scheduling.ts';
import { D3_START_MS, FakeRefreshAuthority, FakeSchedulerClock, settle } from './helpers/background.ts';

const createHarness = (options: { intervalMs?: number; refreshOnLaunch?: boolean; offline?: boolean } = {}) => {
  const clock = new FakeSchedulerClock();
  const authority = new FakeRefreshAuthority(clock);
  const states: BackgroundRefreshState[] = [];
  const offline = { value: options.offline ?? false };
  const controller = new BackgroundRefreshController({
    runtime: authority,
    now: clock.now,
    timers: clock,
    isOffline: () => offline.value,
    onChange: (state) => states.push(state),
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
    ...(options.refreshOnLaunch === undefined ? {} : { refreshOnLaunch: options.refreshOnLaunch }),
  });
  return { clock, authority, controller, states, offline };
};

test('the periodic schedule runs on the 15 minute default and owns one timer', async () => {
  const h = createHarness({ refreshOnLaunch: false });
  h.controller.start();
  assert.equal(h.controller.intervalMs, 900_000);
  assert.equal(h.clock.activeCount, 1);
  assert.deepEqual(h.clock.delays, [900_000]);
  assert.equal(h.controller.getState().nextScheduledAt, h.clock.iso(D3_START_MS + 900_000));

  h.clock.advance(899_999);
  await settle();
  assert.equal(h.authority.calls, 0, 'not due yet');
  assert.equal(h.clock.activeCount, 1);

  h.clock.advance(1);
  await settle();
  assert.equal(h.authority.calls, 1);
  assert.equal(h.controller.getState().lastTrigger, 'scheduled');
  assert.equal(h.controller.getState().status, 'ok');
  assert.equal(h.controller.getState().lastFinishedAt, h.clock.iso(D3_START_MS + 900_000));
  assert.equal(h.clock.activeCount, 1, 'exactly one timer is pending');
  assert.equal(h.controller.getState().nextScheduledAt, h.clock.iso(D3_START_MS + 1_800_000));
});

test('a cadence below 5 minutes is clamped to the floor explicitly', async () => {
  const h = createHarness({ intervalMs: 60_000, refreshOnLaunch: false });
  assert.equal(h.controller.intervalMs, MIN_REFRESH_INTERVAL_MS);
  assert.equal(h.controller.clampedIntervalFromMs, 60_000);
  h.controller.start();
  assert.deepEqual(h.clock.delays, [MIN_REFRESH_INTERVAL_MS]);
  h.clock.advance(299_999);
  await settle();
  assert.equal(h.authority.calls, 0, 'the requested 1 minute cadence is never used');
  h.clock.advance(1);
  await settle();
  assert.equal(h.authority.calls, 1);
});

test('the startup refresh starts in the background and runs even while offline', async () => {
  const h = createHarness({ offline: true });
  h.controller.start();
  assert.equal(h.authority.calls, 1, 'start() does not wait for the collection');
  assert.equal(h.authority.subscriberCountsAtCall[0], 1, 'the runtime is observed before the first run');
  assert.equal(h.controller.getState().status, 'running');
  assert.equal(h.controller.getState().lastTrigger, 'startup');
  await settle();
  assert.equal(h.controller.getState().status, 'ok');
  assert.equal(h.controller.getState().lastFinishedAt, h.clock.iso(D3_START_MS));
  assert.equal(h.clock.activeCount, 0, 'offline: no periodic wake-up is scheduled');
  assert.equal(h.controller.getState().nextScheduledAt, undefined);
});

test('a scheduled wake-up is skipped while offline; a manual refresh is not', async () => {
  const h = createHarness({ refreshOnLaunch: false });
  h.controller.start();
  assert.equal(h.clock.activeCount, 1);
  h.offline.value = true;
  h.clock.advance(900_000);
  await settle();
  assert.equal(h.authority.calls, 0, 'the scheduled run was skipped, not queued');
  assert.equal(h.clock.activeCount, 0);
  assert.equal(h.controller.getState().nextScheduledAt, undefined);
  const manual = await h.controller.refreshNow();
  assert.equal(h.authority.calls, 1, 'a manual refresh still runs while offline');
  assert.equal(manual?.status, 'ok');
  assert.equal(h.clock.activeCount, 0, 'and does not restart the offline schedule');
});

test('pausing cancels the scheduled refresh and leaves manual refresh working', async () => {
  const h = createHarness({ refreshOnLaunch: false });
  h.controller.start();
  h.controller.pause();
  assert.equal(h.controller.getState().paused, true);
  assert.equal(h.clock.activeCount, 0);
  assert.equal(h.controller.getState().nextScheduledAt, undefined);
  h.clock.advance(3_600_000);
  await settle();
  assert.equal(h.authority.calls, 0, 'no background refresh runs while paused');
  const manual = await h.controller.refreshNow();
  assert.equal(h.authority.calls, 1, 'the tray and renderer refresh still work while paused');
  assert.equal(manual?.status, 'ok');
  assert.equal(h.controller.getState().paused, true);
  assert.equal(h.clock.activeCount, 0, 'a manual refresh does not silently resume scheduling');
});

test('resuming stale data refreshes once; resuming fresh data keeps the remaining interval', async () => {
  const stale = createHarness();
  stale.controller.start();
  await settle();
  stale.controller.pause();
  stale.clock.advance(3_600_000);
  assert.equal(stale.authority.calls, 1);
  stale.controller.resume();
  assert.equal(stale.authority.calls, 2, 'one catch-up refresh after a long pause');
  await settle();
  assert.equal(stale.controller.getState().lastTrigger, 'resume');
  assert.equal(stale.controller.getState().lastFinishedAt, stale.clock.iso(stale.clock.currentMs));
  assert.equal(stale.controller.getState().nextScheduledAt, stale.clock.iso(stale.clock.currentMs + 900_000));
  assert.equal(stale.clock.activeCount, 1);

  const fresh = createHarness();
  fresh.controller.start();
  await settle();
  fresh.controller.pause();
  fresh.clock.advance(60_000);
  fresh.controller.resume();
  await settle();
  assert.equal(fresh.authority.calls, 1, 'a minute-old refresh is not stale');
  assert.equal(fresh.clock.activeCount, 1);
  assert.equal(fresh.controller.getState().nextScheduledAt, fresh.clock.iso(D3_START_MS + 900_000));
});

test('a refresh that finishes outside the scheduler resets the periodic due time', async () => {
  const h = createHarness({ refreshOnLaunch: false });
  h.controller.start();
  h.clock.advance(300_000);
  assert.equal(h.controller.getState().nextScheduledAt, h.clock.iso(D3_START_MS + 900_000));

  // The renderer's own Refresh through IPC, observed through the subscription.
  h.authority.externalRefresh();
  await settle();
  assert.equal(h.clock.activeCount, 1);
  assert.equal(h.controller.getState().lastFinishedAt, h.clock.iso(h.clock.currentMs));
  assert.equal(h.controller.getState().nextScheduledAt, h.clock.iso(h.clock.currentMs + 900_000));

  h.clock.advance(899_999);
  await settle();
  assert.equal(h.authority.calls, 0, 'no scheduled run immediately follows a manual one');
  h.clock.advance(1);
  await settle();
  assert.equal(h.authority.calls, 1);
});

test('a failed refresh still schedules the next attempt', async () => {
  const h = createHarness();
  h.authority.deferred = true;
  h.controller.start();
  await settle();
  assert.equal(h.authority.inFlight, true, 'the run is held open');
  h.authority.failRun();
  await settle();
  assert.equal(h.controller.getState().status, 'error');
  assert.equal(h.controller.getState().lastFinishedAt, h.clock.iso(D3_START_MS));
  assert.equal(h.clock.activeCount, 1);
  assert.equal(h.controller.getState().nextScheduledAt, h.clock.iso(D3_START_MS + 900_000));
  h.clock.advance(900_000);
  await settle();
  assert.equal(h.authority.calls, 2, 'the next attempt is made');
});

test('a refused refresh request keeps the schedule and invents no completion time', async () => {
  const h = createHarness();
  h.controller.start();
  await settle();
  const finishedAt = h.controller.getState().lastFinishedAt;
  h.authority.rejectNext = true;
  assert.equal(await h.controller.refreshNow(), undefined);
  assert.equal(h.controller.getState().status, 'error');
  assert.equal(h.controller.getState().lastFinishedAt, finishedAt);
  assert.equal(h.clock.activeCount, 1);
  assert.equal(h.controller.getState().nextScheduledAt, h.clock.iso(D3_START_MS + 900_000));
});

test('suspend parks the schedule without collecting, resume re-evaluates staleness', async () => {
  const h = createHarness();
  h.controller.start();
  await settle();
  assert.equal(h.clock.activeCount, 1);

  h.controller.suspend();
  assert.equal(h.clock.activeCount, 0, 'the pending wake-up is dropped');
  assert.equal(h.controller.getState().nextScheduledAt, undefined);
  assert.equal(h.authority.calls, 1, 'suspend starts no collection and cancels none');

  h.clock.advance(3_600_000);
  await settle();
  assert.equal(h.authority.calls, 1, 'a parked schedule does not fire after a long sleep');
  assert.equal(h.controller.resumeFromSuspend(), 'refresh');
  await settle();
  assert.equal(h.authority.calls, 2, 'one refresh, because the data is stale');
  assert.equal(h.controller.getState().lastTrigger, 'resume');
  assert.equal(h.clock.activeCount, 1);
});

test('a wake-up on fresh data only schedules the remaining interval', async () => {
  const h = createHarness();
  h.controller.start();
  await settle();
  h.clock.advance(120_000);
  assert.equal(h.controller.resumeFromSuspend(), 'schedule');
  await settle();
  assert.equal(h.authority.calls, 1, 'not stale: no refresh on wake');
  assert.equal(h.clock.activeCount, 1);
  assert.equal(h.controller.getState().nextScheduledAt, h.clock.iso(D3_START_MS + 900_000));
});

test('a wake-up does nothing while paused or offline', async () => {
  const paused = createHarness();
  paused.controller.start();
  await settle();
  paused.controller.pause();
  assert.equal(paused.controller.resumeFromSuspend(), 'skip');
  await settle();
  assert.equal(paused.authority.calls, 1, 'a paused schedule stays paused across a wake-up');
  assert.equal(paused.clock.activeCount, 0);

  const offline = createHarness({ offline: true });
  offline.controller.start();
  await settle();
  assert.equal(offline.controller.resumeFromSuspend(), 'skip');
  await settle();
  assert.equal(offline.authority.calls, 1, 'offline stays offline across a wake-up');
  assert.equal(offline.clock.activeCount, 0);
});

test('every scheduling event replaces the timer instead of accumulating callbacks', async () => {
  const h = createHarness({ refreshOnLaunch: false });
  h.controller.start();
  for (let index = 0; index < 5; index += 1) {
    h.authority.externalRefresh();
    await settle();
    assert.equal(h.clock.activeCount, 1, `one timer after scheduling event ${index}`);
  }
  h.controller.pause();
  h.controller.resume();
  assert.equal(h.clock.activeCount, 1);
  h.clock.advance(900_000);
  await settle();
  assert.equal(h.authority.calls, 1, 'accumulated callbacks would have collected more than once');
});

test('dispose cancels the timer and the subscription, and nothing runs afterwards', async () => {
  const h = createHarness({ refreshOnLaunch: false });
  h.controller.start();
  assert.equal(h.authority.subscriberCount, 1);
  assert.equal(h.clock.activeCount, 1);

  h.controller.dispose();
  assert.equal(h.clock.activeCount, 0);
  assert.equal(h.authority.subscriberCount, 0);
  const seenAtDispose = h.states.length;

  h.clock.advance(3_600_000);
  await settle();
  assert.equal(h.authority.calls, 0, 'a disposed controller never refreshes again');
  h.authority.externalRefresh();
  assert.equal(h.states.length, seenAtDispose, 'no callback after disposal');
  assert.equal(await h.controller.refreshNow(), undefined);
  assert.equal(h.authority.calls, 0);

  h.controller.dispose();
  assert.equal(h.clock.activeCount, 0, 'dispose is idempotent');
});
