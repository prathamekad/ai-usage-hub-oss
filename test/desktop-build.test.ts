import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import webpack from 'webpack';
import HtmlWebpackPlugin from 'html-webpack-plugin';
import { DevelopmentCspPlugin, rendererConfig } from '../webpack.renderer.config.ts';
import { mainConfig } from '../webpack.main.config.ts';
import { DESKTOP_CSP, DESKTOP_DEV_CSP } from '../src/desktop/security.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererTemplate = path.join(appRoot, 'src', 'desktop', 'renderer', 'index.html');

const withTempDir = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-usage-hub-build-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runWebpack = async (config: webpack.Configuration): Promise<webpack.Stats> => {
  const compiler = webpack(config);
  try {
    const stats = await new Promise<webpack.Stats | undefined>((resolve, reject) => {
      compiler.run((error, result) => (error ? reject(error) : resolve(result)));
    });
    assert.ok(stats);
    assert.equal(stats.hasErrors(), false, stats.toString({ all: false, errors: true, errorDetails: true }));
    return stats;
  } finally {
    await new Promise<void>((resolve) => compiler.close(() => resolve()));
  }
};

const buildRendererHtml = async (
  mode: 'development' | 'production',
  dir: string,
  template: string,
): Promise<string> => {
  const dist = path.join(dir, mode);
  await mkdir(dist, { recursive: true });
  await writeFile(path.join(dir, `entry-${mode}.js`), 'globalThis.AI_USAGE_HUB_BUILD_PROBE = true;\n', 'utf8');
  await runWebpack({
    mode,
    devtool: false,
    target: 'web',
    context: dir,
    entry: `./entry-${mode}.js`,
    output: { path: dist, filename: 'main_window/index.js' },
    plugins: [
      new HtmlWebpackPlugin({ template, filename: 'main_window/index.html' }),
      new DevelopmentCspPlugin(),
    ],
  });
  return readFile(path.join(dist, 'main_window', 'index.html'), 'utf8');
};

const loaderNames = (config: webpack.Configuration): string[] => {
  const names: string[] = [];
  for (const rule of config.module?.rules ?? []) {
    if (!rule || typeof rule !== 'object') continue;
    const uses = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
    for (const use of uses) {
      const loader = typeof use === 'string' ? use : (use as { loader?: unknown } | null)?.loader;
      if (typeof loader === 'string') names.push(loader);
    }
  }
  return names;
};

test('a development renderer build ships the development policy, a packaged build keeps the production policy', async () => {
  await withTempDir(async (dir) => {
    const development = await buildRendererHtml('development', dir, rendererTemplate);
    assert.equal(development.includes(`content="${DESKTOP_DEV_CSP}"`), true);
    assert.equal(development.includes(`content="${DESKTOP_CSP}"`), false);
    assert.equal(development.includes('unsafe-eval'), false);

    const production = await buildRendererHtml('production', dir, rendererTemplate);
    assert.equal(production.includes(`content="${DESKTOP_CSP}"`), true);
    assert.equal(production.includes(DESKTOP_DEV_CSP), false);
    assert.equal(production.includes('localhost'), false);
    assert.equal(production.includes('unsafe-eval'), false);
  });
});

test('renderer and preload bundles never load the native-module relocator, the main process keeps it', () => {
  const renderer = loaderNames(rendererConfig);
  assert.equal(renderer.includes('@vercel/webpack-asset-relocator-loader'), false);
  assert.deepEqual(renderer, ['node-loader', 'ts-loader', 'style-loader', 'css-loader', 'postcss-loader']);
  assert.equal(rendererConfig.devtool, 'source-map');
  assert.equal(JSON.stringify(rendererConfig).includes('unsafe-eval'), false);

  const main = loaderNames(mainConfig);
  assert.equal(main.includes('@vercel/webpack-asset-relocator-loader'), true);
});

test('Forge 8 uses an explicit CommonJS main entry with no marker or repair shim', async () => {
  const packageJson = JSON.parse(await readFile(path.join(appRoot, 'package.json'), 'utf8')) as { main?: string };
  assert.equal(packageJson.main, '.webpack/main/index.cjs');

  const webpackSource = await readFile(path.join(appRoot, 'webpack.main.config.ts'), 'utf8');
  assert.equal(webpackSource.includes('CommonJsMainPackagePlugin'), false);
  assert.equal(webpackSource.includes("emitAsset('package.json'"), false);

  const forgeSource = await readFile(path.join(appRoot, 'forge.config.ts'), 'utf8');
  assert.equal(forgeSource.includes('beforeAsarMainEntryRepair'), false);
  assert.equal(forgeSource.includes('packaged-main'), false);
});
