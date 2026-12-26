import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { WebpackPlugin } from '@electron-forge/plugin-webpack';
import { mainConfig } from './webpack.main.config';
import { rendererConfig } from './webpack.renderer.config';
import { DESKTOP_DEV_CSP, DESKTOP_DEV_SERVER_PORT } from './src/desktop/security.ts';
import { extraResourceOption, packagerIconOption, resolveIconAssets } from './src/desktop/icon-asset.ts';
import { releaseMetadata, windowsInstallerMetadata, windowsVersionMetadata } from './src/desktop/release-metadata.ts';

/**
 * Forge evaluates this file with the project directory as the working directory
 * (`npm run package`, `npm run make` and scripts/package-desktop.mjs all run
 * from here), which is how it resolves the app tree it packages. The only thing
 * that depends on it is the existence probe for the final icon assets.
 */
const appRoot = process.cwd();

/** package.json is the single source of the product version. Nothing here bumps it. */
const { version } = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8')) as { version: string };
const release = releaseMetadata(version);
const installer = windowsInstallerMetadata(version);
const icons = resolveIconAssets({
  root: appRoot,
  runtimeDirectory: path.join(appRoot, 'assets'),
  exists: (file) => existsSync(file),
});
const iconOption = packagerIconOption(icons);
const extraResources = extraResourceOption(icons);
const squirrelNuspecTemplate = path.join(appRoot, 'assets', 'squirrel.nuspectemplate');

const config: ForgeConfig = {
  packagerConfig: {
    /**
     * D5 turns ASAR on. The Forge webpack plugin copies only `.webpack` into the
     * build tree, so there is no native module and no runtime asset that has to
     * stay a real file on disk: no asar unpack pattern is configured, and the
     * packaged verification fails if an app.asar.unpacked tree ever appears.
     */
    asar: true,
    name: release.productName,
    executableName: release.executableName,
    appVersion: release.version,
    appCopyright: release.copyrightNotice,
    win32metadata: windowsVersionMetadata(release.executableFile),
    ...(iconOption === undefined ? {} : { icon: iconOption }),
    ...(extraResources === undefined ? {} : { extraResource: extraResources }),
    /** Forge 8 emits the main process at the explicit package.json .cjs entry. */
  },
  rebuildConfig: {},
  makers: [
    /**
     * The D5 Windows installer. `setupExe` pins the artifact name instead of
     * Forge's `<appName>-<version> Setup.exe`; title, executable and version come
     * from the same release metadata as the packaged binary.
     */
    new MakerSquirrel({
      title: installer.title,
      version: installer.version,
      exe: installer.exe,
      setupExe: installer.setupExe,
      // electron-winstaller otherwise inserts Electron's remote iconUrl. This
      // local template omits iconUrl entirely, so Programs & Features metadata
      // performs no icon download and uses installed executable artwork.
      nuspecTemplate: squirrelNuspecTemplate,
      ...(iconOption === undefined ? {} : { setupIcon: iconOption }),
    }),
    /** Kept as the secondary portable artifact: a plain zipped app directory. */
    new MakerZIP({}, ['win32']),
  ],
  plugins: [
    new WebpackPlugin({
      mainConfig,
      port: DESKTOP_DEV_SERVER_PORT,
      devContentSecurityPolicy: DESKTOP_DEV_CSP,
      renderer: {
        config: rendererConfig,
        entryPoints: [
          {
            html: './src/desktop/renderer/index.html',
            js: './src/desktop/renderer/index.tsx',
            name: 'main_window',
            preload: {
              js: './src/desktop/preload.ts',
            },
          },
          {
            html: './src/desktop/credential-window/index.html',
            js: './src/desktop/credential-window/index.ts',
            name: 'credential_window',
            preload: {
              js: './src/desktop/credential-window/preload.ts',
            },
          },
        ],
      },
    }),
    /**
     * Fuses last: Forge runs plugin hooks in registration order, so the fuses
     * plugin flips the packaged executable after every other plugin has had its
     * say about the build tree. The flip happens after packaging and before any
     * maker runs, which is why the installer ships a fused binary.
     *
     * The five options below are the D5 contract; the three fuses D5 does not
     * need to move stay unset, which @electron/fuses writes as "inherit" and
     * Electron resolves to its own default.
     * Packager embeds the ELECTRONASAR resource whenever it creates app.asar;
     * EnableEmbeddedAsarIntegrityValidation makes Electron enforce that resource
     * at runtime. OnlyLoadAppFromAsar makes the packaged loader read app code
     * from app.asar and nothing else.
     *
     * RunAsNode=false removes ELECTRON_RUN_AS_NODE. Collectors are never launched
     * through the packaged Electron binary — ccusage and the Hermes CLI are
     * resolved as external executables — so this cannot affect them.
     */
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
