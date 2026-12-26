/**
 * D4 scheduler integration: live interval and offline changes against the D3
 * controller, plus the settings-driven window decisions.
 *
 * The clock and timer host are driven by hand, so "no second timer", "no extra
 * startup refresh" and "the schedule re-anchors on the last completed refresh"
 * are deterministic assertions rather than timing hopes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BackgroundRefreshController } from '../src/desktop/background.ts';
import type { BackgroundRefreshState, RefreshTrigger } from '../src/desktop/background.ts';
import { DESKTOP_D3_DEFAULTS, shouldHideOnClose, shouldQuitOnAllWindowsClosed } from '../src/desktop/lifecycle.ts';
import { MIN_REFRESH_INTERVAL_MS } from '../src/desktop/scheduling.ts';
import { defaultDesktopSettings } from '../src/desktop/settings.ts';
import { FakeRefreshAuthority, FakeSchedulerClock, FIFTEEN_MINUTES_MS, settle } from './helpers/background.ts';

const THIRTY_MINUTES_MS = 30 * 60_000;

const createHarness = (options: { intervalMs?: number; offline?: () => boolean; refreshOnLaunch?: boolean } = {}) => {
  const clock = new FakeSchedulerClock();
  const runtime = new FakeRefreshAuthority(clock);
  const triggers: RefreshTrigger[] = [];
  const states: BackgroundRefreshState[] = [];
  const controller = new BackgroundRefreshController({
    runtime,
    intervalMs: options.intervalMs ?? FIFTEEN_MINUTES_MS,
    refreshOnLaunch: options.refreshOnLaunch ?? true,
    isOffline: options.offline ?? (() => false),
    now: clock.now,
    timers: clock,
    onChange: (state) => states.push(state),
    onRunStart: (trigger) => triggers.push(trigger),
  });
  return { clock, runtime, controller, triggers, states };
};

test('an interval change is live, re-anchored on the last completed refresh, with no extra run', async () => {
  const { clock, runtime, controller, triggers } = createHarness();
  controller.start();
  await settle();
  assert.deepEqual(triggers, ['startup'], 'the startup refresh happened once');
  assert.equal(runtime.calls, 1);

  // Five minutes in, the user moves from 15 to 30 minutes.
  clock.advance(5 * 60_000);
  const before = clock.delays.length;
  const applied = controller.setIntervalMs(THIRTY_MINUTES_MS);
  assert.deepEqual(applied, { intervalMs: THIRTY_MINUTES_MS });
  assert.equal(runtime.calls, 1, 'changing the interval never triggers a refresh');
  assert.deepEqual(triggers, ['startup']);
  assert.equal(clock.activeCount, 1, 'exactly one timer exists');
  const delay = clock.delays[clock.delays.length - 1];
  assert.equal(clock.delays.length, before + 1);
  assert.equal(delay, THIRTY_MINUTES_MS - 5 * 60_000, 'next due is the last completion plus the new interval');

  clock.advance(THIRTY_MINUTES_MS - 5 * 60_000 - 1);
  await settle();
  assert.equal(runtime.calls, 1, 'nothing runs early');
  clock.advance(1);
  await settle();
  assert.equal(runtime.calls, 2, 'the scheduled run fires at the new cadence');
  assert.deepEqual(triggers, ['startup', 'scheduled']);
  assert.equal(clock.activeCount, 1, 'and one timer is rescheduled');
});

test('the five minute floor still applies to a live change', () => {
  const { controller } = createHarness();
  controller.start();
  const applied = controller.setIntervalMs(60_000);
  assert.equal(applied.intervalMs, MIN_REFRESH_INTERVAL_MS);
  assert.equal(applied.clampedFromMs, 60_000);
  assert.equal(controller.clampedIntervalFromMs, 60_000);
});

test('offline parks the schedule; manual refresh keeps working', async () => {
  let offline = false;
  const { clock, runtime, controller, triggers } = createHarness({ offline: () => offline });
  controller.start();
  await settle();
  assert.equal(runtime.calls, 1, 'the deliberate startup run is allowed while offline');

  offline = true;
  controller.syncSchedule();
  assert.equal(clock.activeCount, 0, 'no timer while offline');
  clock.advance(60 * 60_000);
  await settle();
  assert.equal(runtime.calls, 1, 'scheduled timing is parked, not fired');

  controller.refreshNow();
  await settle();
  assert.equal(runtime.calls, 2, 'manual refresh remains usable offline');
  assert.deepEqual(triggers, ['startup', 'manual']);
  assert.equal(clock.activeCount, 0, 'a manual run does not un-park the schedule');
});

test('going online re-evaluates staleness and never double-refreshes', async () => {
  let offline = true;
  const { clock, runtime, controller, triggers } = createHarness({ offline: () => offline });
  controller.start();
  await settle();
  assert.equal(runtime.calls, 1);

  // Fresh data: coming online waits out the remainder of the interval.
  offline = false;
  controller.syncSchedule();
  assert.equal(clock.activeCount, 1);
  const remaining = clock.delays[clock.delays.length - 1] ?? 0;
  assert.equal(remaining > 0, true, 'a fresh schedule waits instead of firing');
  clock.advance(remaining);
  await settle();
  assert.equal(runtime.calls, 2, 'exactly one catch-up run when it comes due');
  assert.deepEqual(triggers, ['startup', 'scheduled']);

  // Stale data: the next eligible schedule is now, and it fires once.
  offline = true;
  controller.syncSchedule();
  assert.equal(clock.activeCount, 0);
  clock.advance(FIFTEEN_MINUTES_MS * 3);
  offline = false;
  controller.syncSchedule();
  assert.equal(clock.activeCount, 1, 'a fresh timer carries the immediate due time');
  assert.equal(clock.delays[clock.delays.length - 1], 0);
  clock.advance(1);
  await settle();
  assert.equal(runtime.calls, 3, 'the stale schedule fired once');
  assert.deepEqual(triggers, ['startup', 'scheduled', 'scheduled']);
  clock.advance(FIFTEEN_MINUTES_MS);
  await settle();
  assert.equal(runtime.calls, 4, 'no duplicate refresh was created by the change');
});

test('repeated schedule syncs never multiply timers', async () => {
  const { clock, controller } = createHarness();
  controller.start();
  await settle();
  for (let index = 0; index < 5; index += 1) controller.syncSchedule();
  assert.equal(clock.activeCount, 1);
  controller.setIntervalMs(THIRTY_MINUTES_MS);
  controller.syncSchedule();
  controller.syncSchedule();
  assert.equal(clock.activeCount, 1);
});

test('setIntervalMs before start only stores the cadence', () => {
  const { clock, runtime, controller } = createHarness();
  controller.setIntervalMs(THIRTY_MINUTES_MS);
  assert.equal(runtime.calls, 0);
  assert.equal(clock.activeCount, 0);
});

test('changing refreshOnLaunch mid-run cannot replay the startup refresh', async () => {
  const { runtime, controller, triggers } = createHarness({ refreshOnLaunch: true });
  controller.start();
  await settle();
  assert.deepEqual(triggers, ['startup']);
  controller.syncSchedule();
  await settle();
  assert.deepEqual(triggers, ['startup'], 'resync is not a startup');
  assert.equal(runtime.calls, 1);
});

test('the settings values drive the window decisions, and match the D3 defaults', () => {
  const defaults = defaultDesktopSettings({ offline: false });
  assert.equal(defaults.runInBackground, DESKTOP_D3_DEFAULTS.runInBackground);
  assert.equal(defaults.minimizeToTray, DESKTOP_D3_DEFAULTS.minimizeToTray);

  const base = { quitting: false, trayAvailable: true };
  assert.equal(
    shouldHideOnClose({ ...base, runInBackground: defaults.runInBackground, minimizeToTray: defaults.minimizeToTray }),
    true,
    'defaults still hide to the tray',
  );
  assert.equal(
    shouldHideOnClose({ ...base, runInBackground: false, minimizeToTray: true }),
    false,
    'run in background off: the close really closes',
  );
  assert.equal(
    shouldHideOnClose({ ...base, runInBackground: true, minimizeToTray: false }),
    false,
    'minimize to tray off: the close really closes',
  );
  assert.equal(
    shouldHideOnClose({ ...base, trayAvailable: false, runInBackground: true, minimizeToTray: true }),
    false,
    'the D3 no-tray fail-safe still wins',
  );
  assert.equal(
    shouldHideOnClose({ ...base, quitting: true, runInBackground: true, minimizeToTray: true }),
    false,
    'a real quit is never a hide',
  );

  assert.equal(
    shouldQuitOnAllWindowsClosed({ platform: 'win32', runInBackground: true, trayAvailable: true }),
    false,
    'background survival requires the setting and a tray',
  );
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'win32', runInBackground: false, trayAvailable: true }), true);
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'win32', runInBackground: true, trayAvailable: false }), true);
});
