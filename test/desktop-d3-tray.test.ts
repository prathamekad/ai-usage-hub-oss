/**
 * D3 tray model: conservative status wording, the fixed menu order, the
 * Pause/Resume toggle and the explicit Quit handler. Pure — the tray model is
 * plain data, so no notification-area icon is needed to prove it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRAY_LABELS,
  TRAY_MENU_IDS,
  TRAY_TOOLTIP,
  trayMenuTemplate,
  trayStatusLine,
} from '../src/desktop/tray.ts';
import type { TrayHandlers, TrayMenuItem, TrayRefreshState } from '../src/desktop/tray.ts';
import { formatSystemStamp } from '../src/desktop/shared/common.ts';

const STAMP = '2026-09-29T12:00:00.000Z';
const STAMP_TEXT = formatSystemStamp(STAMP);

const handlers = (seen: string[]): TrayHandlers => ({
  openWindow: () => seen.push('open'),
  refreshNow: () => seen.push('refresh'),
  togglePause: () => seen.push('togglePause'),
  quit: () => seen.push('quit'),
});

const shape = (template: readonly TrayMenuItem[]): string[] =>
  template.map((item) => (item.type === 'separator' ? 'separator' : item.id));

test('the tray tooltip is the product name', () => {
  assert.equal(TRAY_TOOLTIP, 'AI Usage Hub');
});

test('the status line never claims every provider succeeded', () => {
  assert.equal(trayStatusLine({ paused: false, status: 'idle' }), 'No refresh yet');
  assert.equal(trayStatusLine({ paused: false, status: 'running' }), 'Refreshing…');
  assert.equal(trayStatusLine({ paused: false, status: 'ok', lastFinishedAt: STAMP }), `Last refresh: ${STAMP_TEXT}`);
  assert.equal(
    trayStatusLine({ paused: false, status: 'error', lastFinishedAt: STAMP }),
    `Last refresh failed: ${STAMP_TEXT}`,
  );
  assert.equal(trayStatusLine({ paused: false, status: 'error' }), 'Last refresh failed');

  for (const state of [
    { paused: false, status: 'ok', lastFinishedAt: STAMP } as TrayRefreshState,
    { paused: false, status: 'running' } as TrayRefreshState,
  ]) {
    const line = trayStatusLine(state).toLowerCase();
    for (const claim of ['success', 'succeeded', 'healthy', 'up to date', 'up-to-date', 'all providers', 'complete']) {
      assert.equal(line.includes(claim), false, `${line} must not claim ${claim}`);
    }
  }
});

test('the status line shows the paused state, not a success claim', () => {
  assert.equal(trayStatusLine({ paused: true, status: 'idle' }), 'Background refresh paused');
  assert.equal(
    trayStatusLine({ paused: true, status: 'ok', lastFinishedAt: STAMP }),
    `Background refresh paused — last refresh: ${STAMP_TEXT}`,
  );
  assert.equal(
    trayStatusLine({ paused: true, status: 'error', lastFinishedAt: STAMP }),
    `Background refresh paused — last refresh failed: ${STAMP_TEXT}`,
  );
  assert.equal(trayStatusLine({ paused: true, status: 'running' }), 'Refreshing…', 'a manual run stays visible');
});

test('no runtime or provider error text can reach the tray', () => {
  const leaking = {
    paused: false,
    status: 'error',
    lastFinishedAt: STAMP,
    errorMessage: 'SQLITE_BUSY: database is locked at C:\\Users\\example\\usage.db',
    nextScheduledAt: STAMP,
    lastTrigger: 'scheduled',
  } as unknown as TrayRefreshState;
  const line = trayStatusLine(leaking);
  assert.equal(line, `Last refresh failed: ${STAMP_TEXT}`);
  assert.equal(line.includes('SQLITE'), false);
  assert.equal(line.includes('Users'), false);
  assert.equal(line.includes('database'), false);
});

test('the menu keeps the contract order and labels', () => {
  const template = trayMenuTemplate({
    state: { paused: false, status: 'idle' },
    handlers: handlers([]),
  });
  assert.deepEqual(shape(template), [
    TRAY_MENU_IDS.open,
    TRAY_MENU_IDS.refresh,
    TRAY_MENU_IDS.status,
    'separator',
    TRAY_MENU_IDS.pauseResume,
    'separator',
    TRAY_MENU_IDS.quit,
  ]);
  const labels = template.filter((item) => item.type !== 'separator').map((item) => item.label);
  assert.deepEqual(labels, [
    'Open AI Usage Hub',
    'Refresh now',
    'No refresh yet',
    'Pause background refresh',
    'Quit',
  ]);
});

test('the status item is disabled and the actions stay enabled', () => {
  for (const state of [
    { paused: false, status: 'idle' } as TrayRefreshState,
    { paused: true, status: 'error', lastFinishedAt: STAMP } as TrayRefreshState,
    { paused: false, status: 'running' } as TrayRefreshState,
  ]) {
    const template = trayMenuTemplate({ state, handlers: handlers([]) });
    const byId = new Map(template.map((item) => [item.id, item]));
    assert.equal(byId.get(TRAY_MENU_IDS.status)?.enabled, false, 'the status line is not clickable');
    assert.equal(byId.get(TRAY_MENU_IDS.open)?.enabled, true);
    assert.equal(byId.get(TRAY_MENU_IDS.refresh)?.enabled, true, 'Refresh now works in every state, including paused');
    assert.equal(byId.get(TRAY_MENU_IDS.pauseResume)?.enabled, true);
    assert.equal(byId.get(TRAY_MENU_IDS.quit)?.enabled, true);
  }
});

test('the Pause/Resume item follows the process-local state', () => {
  const paused = trayMenuTemplate({ state: { paused: true, status: 'ok' }, handlers: handlers([]) });
  const running = trayMenuTemplate({ state: { paused: false, status: 'ok' }, handlers: handlers([]) });
  const label = (template: readonly TrayMenuItem[]): string | undefined =>
    template.find((item) => item.id === TRAY_MENU_IDS.pauseResume)?.label;
  assert.equal(label(paused), TRAY_LABELS.resume);
  assert.equal(label(running), TRAY_LABELS.pause);
  assert.equal(label(paused), 'Resume background refresh');
  assert.equal(label(running), 'Pause background refresh');
});

test('each action reaches its own handler exactly once', () => {
  const seen: string[] = [];
  const template = trayMenuTemplate({ state: { paused: false, status: 'idle' }, handlers: handlers(seen) });
  for (const item of template) item.click?.();
  assert.deepEqual(seen, ['open', 'refresh', 'togglePause', 'quit']);
  assert.equal(TRAY_MENU_IDS.status, 'aiuh-tray-status');
});
