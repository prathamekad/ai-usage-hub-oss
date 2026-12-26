/**
 * Desktop shutdown sequencing.
 *
 * The quit path must dispose exactly the D3 resources the process owns, in an
 * order that cannot skip the database close: the background controller (its
 * timer and its runtime subscription), the powerMonitor listeners, the renderer
 * refresh subscription, the tray, and finally the runtime — the single SQLite
 * owner — which is closed exactly once.
 *
 * Pure apart from the injected callbacks, and idempotent: a second `before-quit`
 * cannot close the runtime twice or run a step whose resource is already gone. A
 * step that throws does not stop the steps after it, so a failing tray destroy
 * can never keep the database open.
 */

export const SHUTDOWN_STEPS = [
  'disposeBackgroundRefresh',
  'removePowerMonitorListeners',
  'unsubscribeRefresh',
  'destroyTray',
  'closeRuntime',
] as const;

export type ShutdownStep = (typeof SHUTDOWN_STEPS)[number];

export interface DesktopShutdownResources {
  readonly disposeBackgroundRefresh: () => void;
  readonly removePowerMonitorListeners: () => void;
  readonly unsubscribeRefresh: () => void;
  readonly destroyTray: () => void;
  readonly closeRuntime: () => void;
}

export interface DesktopShutdown {
  /** Runs every disposal step once. Returns the steps that threw. */
  run(): readonly ShutdownStep[];
  readonly completed: boolean;
}

export const createDesktopShutdown = (resources: DesktopShutdownResources): DesktopShutdown => {
  let completed = false;
  return {
    get completed(): boolean {
      return completed;
    },
    run(): readonly ShutdownStep[] {
      if (completed) return [];
      completed = true;
      const failed: ShutdownStep[] = [];
      for (const step of SHUTDOWN_STEPS) {
        try {
          resources[step]();
        } catch {
          failed.push(step);
        }
      }
      return failed;
    },
  };
};
