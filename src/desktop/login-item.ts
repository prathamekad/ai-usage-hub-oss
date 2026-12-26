/**
 * D4 start-at-login adapter.
 *
 * Applying a login item touches the real operating system, so it happens only
 * where it is meaningful and testable: a packaged Windows build. Development and
 * test runs are inert by construction — `active` is false for them, `apply()`
 * reports `skipped`, and the user's real login startup state is never modified.
 *
 * The adapter is a plain object around the injected Electron login-item API, so
 * the packaged behaviour is proven with a fake and the app's start-up path only
 * has to reconcile the saved desired value.
 */

export interface LoginItemApi {
  getLoginItemSettings(options?: { readonly path?: string }): { readonly openAtLogin: boolean };
  setLoginItemSettings(settings: { readonly openAtLogin: boolean }): void;
}

export type StartAtLoginOutcome = 'applied' | 'skipped';

export interface StartAtLoginAdapter {
  /** True only when this process may actually touch the OS login items. */
  readonly active: boolean;
  apply(desired: boolean): StartAtLoginOutcome;
  /** The current OS value when active; undefined when not active or unreadable. */
  read(): boolean | undefined;
}

export const createStartAtLoginAdapter = (input: {
  readonly platform: string;
  readonly packaged: boolean;
  readonly loginItems: LoginItemApi;
}): StartAtLoginAdapter => {
  const active = input.platform === 'win32' && input.packaged;
  return {
    get active(): boolean {
      return active;
    },
    apply(desired: boolean): StartAtLoginOutcome {
      if (!active) return 'skipped';
      try {
        input.loginItems.setLoginItemSettings({ openAtLogin: desired });
        return 'applied';
      } catch {
        // A refused login-item change must never fail a start-up or a save.
        return 'skipped';
      }
    },
    read(): boolean | undefined {
      if (!active) return undefined;
      try {
        return input.loginItems.getLoginItemSettings().openAtLogin;
      } catch {
        return undefined;
      }
    },
  };
};

/**
 * Start-up reconciliation: the saved desired value is applied once the settings
 * are loaded, so the OS state follows the file even if the user changed it
 * outside the app. Inert when the adapter is inactive.
 */
export const reconcileStartAtLogin = (
  desired: boolean,
  adapter: StartAtLoginAdapter,
): StartAtLoginOutcome => adapter.apply(desired);
