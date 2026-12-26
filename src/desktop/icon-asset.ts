/**
 * D5 final-artwork seam.
 *
 * The branded icon is supplied separately, so this module is the whole wiring
 * for it and nothing else: it resolves the two stable asset paths, and every
 * consumer of an icon (the packager, the app window, the tray) asks it instead
 * of hard-coding a path.
 *
 * The rule for the missing asset: a build must not fail because the artwork has
 * not been dropped in yet. The packager simply gets no custom icon (Electron's
 * default stays), and the tray keeps its D3 fallback — the icon of the running
 * executable, which is a real local native image and never a node_modules or
 * network icon. Nothing here fabricates, downloads or substitutes artwork.
 */

import path from 'node:path';

/** Stable repo-relative paths. A `.ico` for Windows metadata/installer, a `.png` for runtime surfaces. */
export const APP_ICON_ASSET_PATHS = {
  windows: 'assets/app-icon.ico',
  png: 'assets/app-icon.png',
} as const;

export interface ResolvedIconAssets {
  /** Absolute path to `assets/app-icon.ico`, when the supplied artwork is present. */
  readonly windowsIcon?: string;
  /** Absolute path to the runtime PNG, when the supplied artwork is present. */
  readonly pngIcon?: string;
  /** True while the final artwork has not been supplied yet. */
  readonly usingFallback: boolean;
}

export interface IconAssetInputs {
  /** Application root directory the build reads from. */
  readonly root: string;
  /**
   * Directory the running app looks in for the PNG. Development is the
   * repository `assets` directory; a packaged app is its resources directory,
   * which is where the extra resource below lands.
   */
  readonly runtimeDirectory: string;
  readonly exists: (absolutePath: string) => boolean;
}

/** The name the runtime PNG gets next to app.asar once it is shipped as an extra resource. */
export const PACKAGED_PNG_ASSET_NAME = 'app-icon.png';

export const resolveIconAssets = (inputs: IconAssetInputs): ResolvedIconAssets => {
  const windows = path.join(inputs.root, APP_ICON_ASSET_PATHS.windows);
  const png = path.join(inputs.runtimeDirectory, PACKAGED_PNG_ASSET_NAME);
  const devPng = path.join(inputs.root, APP_ICON_ASSET_PATHS.png);
  const windowsIcon = inputs.exists(windows) ? windows : undefined;
  const pngCandidate = inputs.exists(png) ? png : devPng;
  const pngIcon = inputs.exists(pngCandidate) ? pngCandidate : undefined;
  return {
    ...(windowsIcon === undefined ? {} : { windowsIcon }),
    ...(pngIcon === undefined ? {} : { pngIcon }),
    usingFallback: windowsIcon === undefined && pngIcon === undefined,
  };
};

/**
 * The packager's `icon` option: undefined means "leave Electron's default in
 * place", which is what an unsigned local package without artwork must do.
 */
export const packagerIconOption = (assets: ResolvedIconAssets): string | undefined => assets.windowsIcon;

/**
 * Extra resources: the runtime PNG is copied next to app.asar rather than into
 * it, so the tray can load it as an ordinary file without the app tree having
 * to escape ASAR. Absent artwork means no extra resource, and the tray keeps
 * its fallback.
 */
export const extraResourceOption = (assets: ResolvedIconAssets): string[] | undefined =>
  assets.pngIcon === undefined ? undefined : [assets.pngIcon];

export type TrayIconSource =
  | { readonly kind: 'file'; readonly path: string }
  /** D3 fallback: the icon of the running executable. */
  | { readonly kind: 'executable' };

/** The tray prefers the bundled PNG; without it the D3 executable-icon path is unchanged. */
export const trayIconSource = (assets: ResolvedIconAssets): TrayIconSource =>
  assets.pngIcon === undefined ? { kind: 'executable' } : { kind: 'file', path: assets.pngIcon };
