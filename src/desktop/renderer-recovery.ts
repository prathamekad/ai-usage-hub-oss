/**
 * D5 renderer failure UX.
 *
 * A packaged renderer can fail in three bounded ways: the main frame does not
 * load, the render process dies, or the window stops responding. Each one gets
 * a fixed dialog with a user-directed action. There is no automatic recovery
 * anywhere in this module — a reload happens only because the user asked for
 * one, so a renderer that fails on every load can never turn into a reload
 * loop.
 *
 * Text is fixed and sanitized: the load error code and description, the crash
 * reason and the exit status are all deliberately dropped, because they are
 * diagnostics for a developer, not for the person looking at the window, and
 * they can name paths and URLs. Nothing here writes crash telemetry or reports
 * anywhere.
 *
 * Recovery never builds an application: the reload action is bound by main.ts
 * to the existing window factory and the existing runtime, so a recovered
 * window is the same window over the same single SQLite owner.
 */

export type RendererFailureKind = 'did-fail-load' | 'render-process-gone' | 'unresponsive';

export const RENDERER_RECOVERY_ACTIONS = {
  reload: 'reload',
  quit: 'quit',
} as const;

export type RendererRecoveryAction = (typeof RENDERER_RECOVERY_ACTIONS)[keyof typeof RENDERER_RECOVERY_ACTIONS];

export interface RendererDialogPlan {
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly string[];
  readonly defaultId: number;
  readonly cancelId: number;
}

export const RENDERER_RECOVERY_TEXT: Readonly<
  Record<RendererFailureKind, { readonly message: string; readonly detail: string; readonly reloadLabel: string }>
> = {
  'did-fail-load': {
    message: 'AI Usage Hub could not display its window.',
    detail: 'The background service is still running and your local data is unaffected. Reload the window to try again.',
    reloadLabel: 'Reload window',
  },
  'render-process-gone': {
    message: 'AI Usage Hub window stopped unexpectedly.',
    detail: 'The background service is still running and your local data is unaffected. Reopen the window to try again.',
    reloadLabel: 'Reopen window',
  },
  unresponsive: {
    message: 'AI Usage Hub window is not responding.',
    detail: 'You can reload the window, or quit and start the app again.',
    reloadLabel: 'Reload window',
  },
};

export const rendererRecoveryDialog = (kind: RendererFailureKind): RendererDialogPlan => {
  const text = RENDERER_RECOVERY_TEXT[kind];
  return {
    message: text.message,
    detail: text.detail,
    buttons: [text.reloadLabel, 'Quit'],
    defaultId: 0,
    cancelId: 1,
  };
};

/** Anything that is not the first (reload/reopen) answer quits. */
export const rendererActionForResponse = (response: number): RendererRecoveryAction =>
  response === 0 ? RENDERER_RECOVERY_ACTIONS.reload : RENDERER_RECOVERY_ACTIONS.quit;

/** Electron's ERR_ABORTED: a cancelled navigation, which is not a failure to report. */
export const ERR_ABORTED = -3;

/**
 * A `did-fail-load` payload filtered down to the failures worth interrupting
 * the user for. Sub-frame failures and aborted loads are ignored: neither
 * leaves the user without a window.
 */
export const mainFrameLoadFailure = (event: {
  readonly isMainFrame?: boolean;
  readonly errorCode?: number;
  readonly errorDescription?: string;
}): { readonly failed: true } | undefined =>
  event.isMainFrame === false || event.errorCode === ERR_ABORTED ? undefined : { failed: true };

export interface RendererRecoveryHost {
  readonly showDialog: (plan: RendererDialogPlan) => Promise<number>;
  /** User-directed only, and bound to the existing window/runtime in main.ts. */
  readonly reload: () => void;
  /** The same explicit one-shot shutdown the tray's Quit uses. */
  readonly quit: () => void;
}

export interface RendererRecoveryController {
  readonly handleDidFailLoad: (event: {
    readonly isMainFrame?: boolean;
    readonly errorCode?: number;
    readonly errorDescription?: string;
  }) => void;
  readonly handleRenderProcessGone: () => void;
  readonly handleUnresponsive: () => void;
  /** True while a recovery dialog is open. */
  readonly prompting: () => boolean;
  /** Number of dialogs actually shown, for tests and for nothing else. */
  readonly prompts: () => number;
}

/**
 * One dialog at a time. A second failure that arrives while a dialog is open is
 * dropped rather than queued: an app that is failing repeatedly must not build
 * a stack of dialogs the user has to click through, and dropping the event
 * cannot lose the ability to recover, because the open dialog already offers
 * reload and quit.
 */
export const createRendererRecoveryController = (host: RendererRecoveryHost): RendererRecoveryController => {
  let prompting = false;
  let prompts = 0;

  const present = (kind: RendererFailureKind): void => {
    if (prompting) return;
    prompting = true;
    prompts += 1;
    void host
      .showDialog(rendererRecoveryDialog(kind))
      .then((response) => {
        if (rendererActionForResponse(response) === RENDERER_RECOVERY_ACTIONS.reload) host.reload();
        else host.quit();
      })
      // A dialog that cannot be shown must not leave the guard stuck, and must
      // not trigger a retry: the window keeps whatever state it had.
      .catch(() => undefined)
      .finally(() => {
        prompting = false;
      });
  };

  return {
    handleDidFailLoad: (event) => {
      if (mainFrameLoadFailure(event) === undefined) return;
      present('did-fail-load');
    },
    handleRenderProcessGone: () => present('render-process-gone'),
    handleUnresponsive: () => present('unresponsive'),
    prompting: () => prompting,
    prompts: () => prompts,
  };
};
