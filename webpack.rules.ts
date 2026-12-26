import type { ModuleOptions } from 'webpack';

type Rules = Required<ModuleOptions>['rules'];

/** Loads relocated `.node` native addons. Only meaningful in Node contexts. */
export const nativeAddonRule: Rules[number] = {
  test: /native_modules[/\\].+\.node$/,
  use: 'node-loader',
};

/**
 * Webpack asset relocation copies native modules and their assets next to the
 * packaged bundle, which only matters for the main process: it is the one bundle
 * that runs in a Node context, where `__dirname` exists.
 *
 * Do not use it in the renderer or preload bundles. The relocator (1.11.x) adds
 * a runtime preamble that reads `__dirname`, and the Electron Forge patch meant
 * to rewrite that preamble (AssetRelocatorPatch) only matches the older
 * relocator API. Those bundles run with `node: { __dirname: false }` in a browser
 * or sandboxed-preload context, so the preamble throws
 * `ReferenceError: __dirname is not defined` before any application code runs.
 */
export const assetRelocatorRule: Rules[number] = {
  test: /[/\\]node_modules[/\\].+\.(m?js|node)$/,
  parser: { amd: false },
  use: {
    loader: '@vercel/webpack-asset-relocator-loader',
    options: {
      outputAssetBase: 'native_modules',
    },
  },
};

export const typescriptRule: Rules[number] = {
  test: /\.tsx?$/,
  exclude: /(node_modules|\.webpack)/,
  use: {
    loader: 'ts-loader',
    options: {
      transpileOnly: true,
      compilerOptions: {
        module: 'esnext',
        moduleResolution: 'bundler',
        jsx: 'react-jsx',
        isolatedModules: true,
        esModuleInterop: true,
        skipLibCheck: true,
        noEmit: false,
        allowImportingTsExtensions: false,
      },
    },
  },
};

/** Rules for Node-context bundles (the main process). */
export const rules: Rules = [nativeAddonRule, assetRelocatorRule, typescriptRule];
