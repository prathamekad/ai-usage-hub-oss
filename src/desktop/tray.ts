/**
 * Tray presentation model (D3).
 *
 * Pure: the menu is plain data with injected handlers, so menu order, labels,
 * the disabled status line and the pause/resume toggle are proven by tests
 * instead of by clicking a notification-area icon. main.ts only maps these
 * entries onto Menu.buildFromTemplate / Tray.setContextMenu.
 *
 * Wording stays conservative on purpose. A completed runtime collection means
 * the run returned, not that every provider reported healthy, so the status line
 * never claims success. This module cannot carry a rising error message either:
 * TrayRefreshState has no field for one, and nothing here reads provider or
 * runtime diagnostics, paths or credentials.
 */

import type { RefreshStatus } from '../application/snapshot.ts';
import { formatSystemStamp } from './shared/common.ts';

export const TRAY_TOOLTIP = 'AI Usage Hub';

export const TRAY_MENU_IDS = {
  open: 'aiuh-tray-open',
  refresh: 'aiuh-tray-refresh',
  status: 'aiuh-tray-status',
  separatorBeforePause: 'aiuh-tray-separator-1',
  pauseResume: 'aiuh-tray-pause-resume',
  separatorBeforeQuit: 'aiuh-tray-separator-2',
  quit: 'aiuh-tray-quit',
} as const;

export const TRAY_LABELS = {
  open: 'Open AI Usage Hub',
  refresh: 'Refresh now',
  pause: 'Pause background refresh',
  resume: 'Resume background refresh',
  quit: 'Quit',
  noRefresh: 'No refresh yet',
  refreshing: 'Refreshing…',
  paused: 'Background refresh paused',
  failed: 'Last refresh failed',
} as const;

/** Everything the tray is allowed to know about refresh state. */
export interface TrayRefreshState {
  readonly paused: boolean;
  readonly status: RefreshStatus;
  readonly lastFinishedAt?: string;
}

export interface TrayMenuItem {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly type?: 'normal' | 'separator';
  readonly click?: () => void;
}

export interface TrayHandlers {
  readonly openWindow: () => void;
  readonly refreshNow: () => void;
  readonly togglePause: () => void;
  readonly quit: () => void;
}

/**
 * The one disabled status line. What it may say, and all it may say:
 *
 * - `Refreshing…`                     a run is in flight right now
 * - `Last refresh: <stamp>`           a run finished; when, not how each provider did
 * - `Last refresh failed: <stamp>`    the run itself did not complete
 * - `No refresh yet`                  nothing has completed in this process
 * - `Background refresh paused`       scheduling is off (process-local, D3)
 *
 * Timestamps are stored in UTC and shown in the host's local time zone by
 * formatSystemStamp (IST on the Home PC). A running refresh outranks the paused line: a manual or tray refresh
 * stays visible while background scheduling is paused.
 */
export const trayStatusLine = (state: TrayRefreshState): string => {
  const stamp = state.lastFinishedAt === undefined ? undefined : formatSystemStamp(state.lastFinishedAt);
  if (state.status === 'running') return TRAY_LABELS.refreshing;
  if (state.paused) {
    if (stamp === undefined) return TRAY_LABELS.paused;
    return state.status === 'error'
      ? `${TRAY_LABELS.paused} — ${TRAY_LABELS.failed.toLowerCase()}: ${stamp}`
      : `${TRAY_LABELS.paused} — last refresh: ${stamp}`;
  }
  if (state.status === 'error') return stamp === undefined ? TRAY_LABELS.failed : `${TRAY_LABELS.failed}: ${stamp}`;
  if (stamp !== undefined) return `Last refresh: ${stamp}`;
  return TRAY_LABELS.noRefresh;
};

/** Menu order is fixed by the D3 contract: open, refresh, status, pause/resume, quit. */
export const trayMenuTemplate = (input: {
  readonly state: TrayRefreshState;
  readonly handlers: TrayHandlers;
}): readonly TrayMenuItem[] => [
  { id: TRAY_MENU_IDS.open, label: TRAY_LABELS.open, enabled: true, click: input.handlers.openWindow },
  // Refresh now stays enabled in every state: it is the same runtime.refreshNow()
  // the renderer uses, it works while background refresh is paused, and a click
  // during a run joins that run instead of starting a second collection.
  { id: TRAY_MENU_IDS.refresh, label: TRAY_LABELS.refresh, enabled: true, click: input.handlers.refreshNow },
  { id: TRAY_MENU_IDS.status, label: trayStatusLine(input.state), enabled: false },
  { id: TRAY_MENU_IDS.separatorBeforePause, label: '', enabled: false, type: 'separator' },
  {
    id: TRAY_MENU_IDS.pauseResume,
    label: input.state.paused ? TRAY_LABELS.resume : TRAY_LABELS.pause,
    enabled: true,
    click: input.handlers.togglePause,
  },
  { id: TRAY_MENU_IDS.separatorBeforeQuit, label: '', enabled: false, type: 'separator' },
  { id: TRAY_MENU_IDS.quit, label: TRAY_LABELS.quit, enabled: true, click: input.handlers.quit },
];
