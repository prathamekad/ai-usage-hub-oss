/**
 * D3 desktop lifecycle decisions.
 *
 * Pure: no Electron import at all, so close-to-tray, the `window-all-closed`
 * policy and the restore path shared by a tray click, `activate` and a second
 * launch are decided by tests instead of by watching a window disappear.
 */

/**
 * D3 fixed desktop defaults, from the frozen contract. D4 turns them into
 * persisted settings; D3 holds them in memory only.
 *
 * - runInBackground: the process keeps running (runtime, scheduler, tray) after
 *   the window is closed;
 * - minimizeToTray: closing the window hides it instead of destroying it.
 *
 * Start at login and a persistent pause are not D3.
 */
export const DESKTOP_D3_DEFAULTS = {
  runInBackground: true,
  minimizeToTray: true,
} as const;

/**
 * Closing the window hides it while the app is meant to keep running in the
 * background — and only while a usable tray exists to bring the window back.
 * An explicit quit must be able to destroy the window, so the `quitting` flag
 * always wins over the hide decision. With no usable tray (a rejected icon load,
 * an empty icon, or a close racing the asynchronous creation) hiding would leave
 * an unreachable window, so the close must proceed for real.
 */
export const shouldHideOnClose = (input: {
  readonly quitting: boolean;
  readonly runInBackground: boolean;
  readonly minimizeToTray: boolean;
  readonly trayAvailable: boolean;
}): boolean => !input.quitting && input.runInBackground && input.minimizeToTray && input.trayAvailable;

/**
 * `window-all-closed` policy. While run-in-background is active the process may
 * survive its last window — but only while a tray can reopen it: with the
 * background-reopen path gone, keeping the process alive would leave a headless
 * app with no Open/Quit UI, so it quits instead. Without run-in-background the
 * platform default applies, which quits everywhere except macOS.
 */
export const shouldQuitOnAllWindowsClosed = (input: {
  readonly platform: string;
  readonly runInBackground: boolean;
  readonly trayAvailable: boolean;
}): boolean => (input.runInBackground ? !input.trayAvailable : input.platform !== 'darwin');

/**
 * Asynchronous tray-creation guard. `app.getFileIcon` resolves on a later tick,
 * and a quit can begin before that continuation runs: once `quitting` is set or
 * the shutdown has completed, the continuation must build nothing — a Tray
 * constructed after `before-quit` disposal would outlive the very resources it
 * was meant to reopen.
 */
export const canCreateTray = (input: {
  readonly quitting: boolean;
  readonly shutdownCompleted: boolean;
}): boolean => !(input.quitting || input.shutdownCompleted);

export type WindowRestoreStep = 'recreate' | 'restore' | 'show' | 'focus';

/**
 * How to bring the dashboard back, in order. A genuinely destroyed window is
 * recreated through the existing secure factory; anything less is un-minimised,
 * unhidden and focused. There is never a second window — and no step here
 * touches the runtime or the database.
 */
export const windowRestorePlan = (state: {
  readonly exists: boolean;
  readonly minimized: boolean;
  readonly visible: boolean;
}): readonly WindowRestoreStep[] => {
  if (!state.exists) return ['recreate'];
  const steps: WindowRestoreStep[] = [];
  if (state.minimized) steps.push('restore');
  if (state.minimized || !state.visible) steps.push('show');
  steps.push('focus');
  return steps;
};

/**
 * Explicit quit (the tray's Quit item): mark the process as quitting so window
 * close interception cannot turn a real quit into a hide, then quit for real.
 * Hiding the window is not quitting.
 */
export const createExplicitQuit = (host: {
  readonly setQuitting: () => void;
  readonly quit: () => void;
}): (() => void) => () => {
  host.setQuitting();
  host.quit();
};
