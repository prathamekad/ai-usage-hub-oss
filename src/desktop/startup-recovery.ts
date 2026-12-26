/**
 * D5 startup / local-data failure UX.
 *
 * When the database cannot be opened, migrated or read safely, there is no
 * application to show: a renderer created against a failed runtime, a scheduler
 * started against a closed handle or a collection started over a broken file
 * are all worse than stopping. So the failure path is short and fixed:
 *
 * - the runtime that failed to open is disposed, so the process ends up with no
 *   SQLite owner at all rather than a half-open one;
 * - nothing else on the startup path runs — no window, no tray, no scheduler,
 *   no collection;
 * - the user sees one sanitized native dialog, never the SQLite message, the
 *   database path, a SQL statement, provider data or a stack;
 * - the only actions are "Open data folder" and "Quit", and Quit is always
 *   reachable even when opening the folder fails.
 *
 * The data is never touched: this module has no delete, rename, truncate or
 * replace path and must never grow one. It cannot repair, and it does not try —
 * it stops, says what happened and leaves the file exactly as it found it.
 *
 * Everything except the dialog itself is a pure function or an injected
 * callback, so the decision is unit-tested without Electron: only main.ts binds
 * `dialog.showMessageBox`, `shell.openPath` and `app.quit`.
 */

export const STARTUP_FAILURE_MESSAGE =
  'AI Usage Hub could not open its local data safely. Your existing data was left unchanged.';

export const STARTUP_FAILURE_DETAIL =
  'The app stopped before it collected or displayed anything. Nothing was deleted, renamed or replaced.';

export const STARTUP_FOLDER_FAILURE_MESSAGE = 'AI Usage Hub could not open the data folder.';

export const STARTUP_FOLDER_FAILURE_DETAIL = 'Your local data is still exactly where it was. You can close the app now.';

export const STARTUP_ACTIONS = {
  openDataFolder: 'Open data folder',
  quit: 'Quit',
} as const;

export type StartupRecoveryAction = 'open-data-folder' | 'quit';

export interface StartupDialogPlan {
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly string[];
  readonly defaultId: number;
  readonly cancelId: number;
}

const dialog = (message: string, detail: string, buttons: readonly string[]): StartupDialogPlan => ({
  message,
  detail,
  buttons,
  defaultId: 0,
  cancelId: buttons.length - 1,
});

/** The one dialog a startup failure may show. Title is the product name; text is fixed. */
export const startupFailureDialog = (): StartupDialogPlan =>
  dialog(STARTUP_FAILURE_MESSAGE, STARTUP_FAILURE_DETAIL, [STARTUP_ACTIONS.openDataFolder, STARTUP_ACTIONS.quit]);

/** Shown only when opening the data folder failed, so Quit stays reachable. */
export const startupFolderFailureDialog = (): StartupDialogPlan =>
  dialog(STARTUP_FOLDER_FAILURE_MESSAGE, STARTUP_FOLDER_FAILURE_DETAIL, [STARTUP_ACTIONS.quit]);

/** Anything that is not the explicit "open data folder" answer quits. */
export const startupActionForResponse = (response: number): StartupRecoveryAction =>
  response === 0 ? 'open-data-folder' : 'quit';

/** The only thing a startup failure may ever write to a log: fixed text, no diagnostic detail. */
export const STARTUP_FAILURE_LOG_LINE = 'AI Usage Hub startup stopped: the local data could not be opened safely.';

export interface StartupFailureHost {
  readonly showDialog: (plan: StartupDialogPlan) => Promise<number>;
  /** Resolves true only when the data folder was actually opened. */
  readonly openDataFolder: () => Promise<boolean>;
  readonly quit: () => void;
}

/**
 * Runs the recovery dialogs until the process quits. Always ends in Quit: the
 * failed runtime is never retried, and the folder action cannot wedge the app
 * shut — a rejected or false open still leads to the Quit-only dialog.
 */
export const presentStartupFailure = async (host: StartupFailureHost): Promise<StartupRecoveryAction> => {
  const response = await host.showDialog(startupFailureDialog());
  if (startupActionForResponse(response) === 'quit') {
    host.quit();
    return 'quit';
  }
  let opened = false;
  try {
    opened = await host.openDataFolder();
  } catch {
    opened = false;
  }
  if (opened) {
    // The folder is open in the shell; the app still ends, because it cannot
    // run without its data. Quit here keeps the shutdown sequence one-shot.
    host.quit();
    return 'quit';
  }
  await host.showDialog(startupFolderFailureDialog());
  host.quit();
  return 'quit';
};

export type StartupOutcome =
  | { readonly status: 'started' }
  | { readonly status: 'failed'; readonly recovery: StartupRecoveryAction };

/**
 * The whole startup decision: open the runtime, or dispose it and report
 * failure. `openRuntime` is the only step that may throw, and disposing happens
 * before recovery so a dialog can never run while a half-open handle exists.
 */
export const attemptRuntimeStartup = async (input: {
  readonly openRuntime: () => void;
  readonly disposeRuntime: () => void;
  readonly recover: () => Promise<StartupRecoveryAction>;
}): Promise<StartupOutcome> => {
  try {
    input.openRuntime();
    return { status: 'started' };
  } catch {
    input.disposeRuntime();
    return { status: 'failed', recovery: await input.recover() };
  }
};
