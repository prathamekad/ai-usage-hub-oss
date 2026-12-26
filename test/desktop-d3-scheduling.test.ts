/**
 * D3 scheduling decisions: the frozen 15 minute cadence, the 5 minute floor, the
 * staleness rule shared by the pause/resume and suspend/resume paths, and the
 * close-to-tray / restore / quit decisions. All pure — no desktop session.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REFRESH_INTERVAL_MINUTES,
  DEFAULT_REFRESH_INTERVAL_MS,
  DEFAULT_REFRESH_ON_LAUNCH,
  MIN_REFRESH_INTERVAL_MINUTES,
  MIN_REFRESH_INTERVAL_MS,
  refreshStaleness,
  resolveRefreshIntervalMs,
  resumeRefreshAction,
} from '../src/desktop/scheduling.ts';
import {
  createExplicitQuit,
  DESKTOP_D3_DEFAULTS,
  shouldHideOnClose,
  shouldQuitOnAllWindowsClosed,
  windowRestorePlan,
} from '../src/desktop/lifecycle.ts';

const NOW = Date.UTC(2026, 8, 29, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();

test('D3 uses the frozen desktop cadence defaults', () => {
  assert.equal(DEFAULT_REFRESH_INTERVAL_MINUTES, 15);
  assert.equal(MIN_REFRESH_INTERVAL_MINUTES, 5);
  assert.equal(DEFAULT_REFRESH_INTERVAL_MS, 900_000);
  assert.equal(MIN_REFRESH_INTERVAL_MS, 300_000);
  assert.equal(DEFAULT_REFRESH_ON_LAUNCH, true);
  assert.deepEqual(DESKTOP_D3_DEFAULTS, { runInBackground: true, minimizeToTray: true });
});

test('a cadence below the 5 minute floor is clamped explicitly', () => {
  assert.deepEqual(resolveRefreshIntervalMs(undefined), { intervalMs: DEFAULT_REFRESH_INTERVAL_MS });
  assert.deepEqual(resolveRefreshIntervalMs(900_000), { intervalMs: 900_000 });
  assert.deepEqual(resolveRefreshIntervalMs(MIN_REFRESH_INTERVAL_MS), { intervalMs: MIN_REFRESH_INTERVAL_MS });
  assert.deepEqual(resolveRefreshIntervalMs(60_000), {
    intervalMs: MIN_REFRESH_INTERVAL_MS,
    clampedFromMs: 60_000,
  });
  assert.deepEqual(resolveRefreshIntervalMs(299_999), {
    intervalMs: MIN_REFRESH_INTERVAL_MS,
    clampedFromMs: 299_999,
  });
  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
    assert.deepEqual(resolveRefreshIntervalMs(invalid), { intervalMs: DEFAULT_REFRESH_INTERVAL_MS }, String(invalid));
  }
});

test('staleness is measured from the last completed refresh, one whole interval back', () => {
  assert.deepEqual(refreshStaleness({ now: NOW, intervalMs: 900_000 }), { stale: true, remainingMs: 0 });
  assert.deepEqual(refreshStaleness({ lastFinishedAt: 'not a timestamp', now: NOW, intervalMs: 900_000 }), {
    stale: true,
    remainingMs: 0,
  });

  const fresh = refreshStaleness({ lastFinishedAt: iso(NOW - 300_000), now: NOW, intervalMs: 900_000 });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.remainingMs, 600_000);
  assert.equal(fresh.dueAt, iso(NOW + 600_000));

  const exactlyOneInterval = refreshStaleness({ lastFinishedAt: iso(NOW - 900_000), now: NOW, intervalMs: 900_000 });
  assert.equal(exactlyOneInterval.stale, true, 'stale by at least one interval');
  assert.equal(exactlyOneInterval.remainingMs, 0);

  const long = refreshStaleness({ lastFinishedAt: iso(NOW - 3 * 900_000), now: NOW, intervalMs: 900_000 });
  assert.equal(long.stale, true);
  assert.equal(long.remainingMs, 0, 'a long-stale schedule never reports negative time');
});

test('a wake-up or resume never overrides pause or offline', () => {
  const base = { lastFinishedAt: iso(NOW - 3 * 900_000), now: NOW, intervalMs: 900_000 };
  assert.equal(resumeRefreshAction({ ...base, paused: true, offline: false }), 'skip');
  assert.equal(resumeRefreshAction({ ...base, paused: false, offline: true }), 'skip');
  assert.equal(resumeRefreshAction({ ...base, paused: true, offline: true }), 'skip');
  assert.equal(resumeRefreshAction({ ...base, paused: false, offline: false }), 'refresh');
  assert.equal(resumeRefreshAction({ now: NOW, intervalMs: 900_000, paused: false, offline: false }), 'refresh');
  assert.equal(
    resumeRefreshAction({ ...base, lastFinishedAt: iso(NOW - 60_000), paused: false, offline: false }),
    'schedule',
  );
});

test('closing the window hides it unless the app is really quitting', () => {
  assert.equal(shouldHideOnClose({ quitting: false, ...DESKTOP_D3_DEFAULTS, trayAvailable: true }), true);
  assert.equal(
    shouldHideOnClose({ quitting: true, ...DESKTOP_D3_DEFAULTS, trayAvailable: true }),
    false,
    'an explicit quit may destroy it',
  );
  assert.equal(
    shouldHideOnClose({ quitting: false, runInBackground: false, minimizeToTray: false, trayAvailable: true }),
    false,
    'without run-in-background the platform default applies',
  );
  assert.equal(
    shouldHideOnClose({ quitting: false, runInBackground: true, minimizeToTray: false, trayAvailable: true }),
    false,
  );
});

test('a normal close hides the window only while a usable tray can bring it back', () => {
  // A: tray available + normal close => hide to tray.
  assert.equal(shouldHideOnClose({ quitting: false, ...DESKTOP_D3_DEFAULTS, trayAvailable: true }), true);
  // B: tray unavailable + normal close => do not hide; the window closes for real.
  assert.equal(shouldHideOnClose({ quitting: false, ...DESKTOP_D3_DEFAULTS, trayAvailable: false }), false);
  // quitting=true => never hide, with or without a tray.
  assert.equal(shouldHideOnClose({ quitting: true, ...DESKTOP_D3_DEFAULTS, trayAvailable: true }), false);
  assert.equal(shouldHideOnClose({ quitting: true, ...DESKTOP_D3_DEFAULTS, trayAvailable: false }), false);
});

test('losing the last window does not quit while run-in-background is active and a tray exists', () => {
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'win32', runInBackground: true, trayAvailable: true }), false);
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'darwin', runInBackground: true, trayAvailable: true }), false);
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'win32', runInBackground: false, trayAvailable: true }), true);
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'darwin', runInBackground: false, trayAvailable: true }), false);
});

test('window-all-closed quits instead of keeping a headless process when no tray exists', () => {
  // D: run-in-background + tray unavailable => quit (icon load rejected, empty
  // icon, or a close raced the asynchronous tray creation).
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'win32', runInBackground: true, trayAvailable: false }), true);
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'darwin', runInBackground: true, trayAvailable: false }), true);
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'win32', runInBackground: false, trayAvailable: false }), true);
  assert.equal(shouldQuitOnAllWindowsClosed({ platform: 'darwin', runInBackground: false, trayAvailable: false }), false);
});

test('the audited fail-safe chain: no tray means a real close and a real quit', () => {
  const closing = { quitting: false, ...DESKTOP_D3_DEFAULTS, trayAvailable: false } as const;
  assert.equal(shouldHideOnClose(closing), false, 'the window X must not hide the only window');
  assert.equal(
    shouldQuitOnAllWindowsClosed({
      platform: 'win32',
      runInBackground: closing.runInBackground,
      trayAvailable: closing.trayAvailable,
    }),
    true,
    'the last window closing must end the process rather than strand it',
  );
});

test('the restore plan unhides, un-minimises, focuses, and recreates only what is gone', () => {
  assert.deepEqual(windowRestorePlan({ exists: false, minimized: false, visible: false }), ['recreate']);
  assert.deepEqual(windowRestorePlan({ exists: true, minimized: true, visible: false }), ['restore', 'show', 'focus']);
  assert.deepEqual(windowRestorePlan({ exists: true, minimized: true, visible: true }), ['restore', 'show', 'focus']);
  assert.deepEqual(windowRestorePlan({ exists: true, minimized: false, visible: false }), ['show', 'focus']);
  assert.deepEqual(windowRestorePlan({ exists: true, minimized: false, visible: true }), ['focus']);
});

test('an explicit quit marks the process as quitting before it quits', () => {
  const order: string[] = [];
  const quit = createExplicitQuit({
    setQuitting: () => order.push('quitting'),
    quit: () => order.push('quit'),
  });
  quit();
  assert.deepEqual(order, ['quitting', 'quit']);
});
