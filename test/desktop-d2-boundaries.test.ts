/**
 * D2 architecture boundaries: the renderer stays bridge-only, the shared read
 * models stay Node-free, Settings is a real D4 page built only on the typed
 * bridge, and the refresh action cannot run twice concurrently.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { refreshActionDisabled, refreshActionLabel } from '../src/desktop/shared/common.ts';
import { PRELOAD_BRIDGE_METHODS } from '../src/desktop/shared/protocol.ts';
import { SETTINGS_SECTIONS } from '../src/desktop/shared/display.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const walk = (directory: string, files: string[] = []): string[] => {
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) walk(full, files);
    else files.push(full);
  }
  return files;
};

const sourceFiles = (directory: string): readonly string[] =>
  walk(path.join(appRoot, directory)).filter((file) => /\.(ts|tsx)$/.test(file));

test('renderer sources import only react and the shared bridge modules', () => {
  const files = sourceFiles('src/desktop/renderer');
  const rendererRoot = path.join(appRoot, 'src', 'desktop', 'renderer');
  const sharedRoot = path.join(appRoot, 'src', 'desktop', 'shared');
  assert.equal(files.length > 5, true, 'the D2 renderer is more than the D1 shell');
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const specifiers = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1] ?? '');
    const cssImports = [...text.matchAll(/import\s+['"]([^'"]+)['"]/g)].map((match) => match[1] ?? '');
    for (const specifier of [...specifiers, ...cssImports]) {
      if (
        specifier === 'react' ||
        specifier === 'react-dom/client' ||
        specifier === 'lucide-react' ||
        specifier === 'recharts' ||
        specifier.startsWith('@fontsource/ibm-plex-sans/') ||
        specifier.startsWith('@fontsource/ibm-plex-mono/')
      ) {
        continue;
      }
      const resolved = path.resolve(path.dirname(file), specifier);
      const insideRendererOrShared = resolved.startsWith(rendererRoot) || resolved.startsWith(sharedRoot);
      assert.equal(insideRendererOrShared, true, `${path.relative(appRoot, file)} imports ${specifier}`);
    }
    for (const banned of ['node:', 'electron', '/storage/', '/collectors/', '/application/', '/net/', '/secrets', 'ipcRenderer']) {
      assert.equal(text.includes(banned), false, `${path.relative(appRoot, file)} mentions ${banned}`);
    }
    for (const banned of ['fetch(', 'XMLHttpRequest', 'require(', 'process.env', 'http://', 'https://']) {
      assert.equal(text.includes(banned), false, `${path.relative(appRoot, file)} uses ${banned}`);
    }
  }
});

test('shared read models are pure: no runtime imports from the backend tree', () => {
  const files = sourceFiles('src/desktop/shared');
  assert.equal(files.length > 3, true);
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    // `import type` statements are erased at compile time; only value imports matter.
    const runtimeText = text.replace(/import\s+type\s+\{[^}]*\}\s+from\s+['"][^'"]+['"];/gs, '');
    assert.equal(/from\s+['"]node:/.test(runtimeText), false, file);
    assert.equal(/from\s+['"]electron['"]/.test(runtimeText), false, file);
    assert.equal(/from\s+['"][^'"]*\/storage\//.test(runtimeText), false, file);
    assert.equal(/from\s+['"][^'"]*\/collectors\//.test(runtimeText), false, file);
    assert.equal(/from\s+['"][^'"]*\/application\//.test(runtimeText), false, file);
    assert.equal(/from\s+['"][^'"]*\/(net|secrets)\//.test(runtimeText), false, file);
    assert.equal(/from\s+['"][^'"]*\/storage/.test(runtimeText), false, file);
  }
});

test('the renderer only calls bridge methods that the preload exposes', () => {
  const exposed = new Set<string>(PRELOAD_BRIDGE_METHODS);
  const files = sourceFiles('src/desktop/renderer');
  const used = new Set<string>();
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/window\.aiUsageHub\.(\w+)/g)) {
      if (match[1] !== undefined) used.add(match[1]);
    }
  }
  assert.equal(used.size > 0, true, 'the shell must actually use the bridge');
  for (const method of used) {
    assert.equal(exposed.has(method), true, `${method} is not in PRELOAD_BRIDGE_METHODS`);
  }
  for (const banned of ['invoke', 'send', 'on(', 'ipcRenderer']) {
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      assert.equal(text.includes(`aiUsageHub.${banned}`), false, file);
    }
  }
});

test('settings is a real D4 page: required sections, bridge-only, no placeholder copy', () => {
  const settings = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'pages', 'SettingsPage.tsx'), 'utf8');
  assert.equal(settings.includes('SETTINGS_PLACEHOLDER'), false, 'the D2 placeholder copy is gone');
  for (const section of SETTINGS_SECTIONS) {
    assert.equal(settings.includes(section), true, `settings page must include the ${section} section`);
  }
  // Every write goes through the typed bridge; nothing renders from browser storage.
  for (const banned of ['localStorage', 'sessionStorage', '<form']) {
    assert.equal(settings.includes(banned), false, `settings page must not contain ${banned}`);
  }
  // Credential material is never entered in the normal renderer.
  assert.equal(settings.includes('type="password"'), false, 'settings has no credential input');
  assert.equal(settings.includes('saveCredential'), false, 'settings cannot submit credential material');
  assert.match(settings, /window\.aiUsageHub\.openCredentialWindow\(/, 'secure entry is delegated to the native window');
  assert.match(settings, /window\.aiUsageHub\.updateSettings\(/, 'settings updates go through the bridge');
  // The bridge exposes exactly the D1/D2 refresh methods plus the D4 product methods.
  assert.deepEqual(
    [...PRELOAD_BRIDGE_METHODS],
    [
      'getSnapshot',
      'refreshNow',
      'getRefreshState',
      'subscribeRefreshState',
      'getAppInfo',
      'getSettings',
      'updateSettings',
      'getCredentialStatuses',
      'openCredentialWindow',
      'clearCredential',
      'openDataFolder',
      'getSubscriptionSnapshots',
      'addSubscriptionSnapshot',
      'getSubscriptionLedger',
      'createSubscriptionProfile',
      'addSubscriptionReading',
      'getConnectorCatalog',
      'getChatGptActivity',
      'importChatGptExport',
      'listApiAccounts',
      'createApiAccount',
      'setApiAccountEnabled',
      'openApiAccountCredentialWindow',
      'clearApiAccountCredential',
      'syncApiAccount',
      'getModelPricing',
      'refreshModelPricing',
      'getExchangeRate',
      'refreshExchangeRate',
      'getT3CodeGrokActivity',
      'listHistoricalPins',
      'addHistoricalPin',
    ],
  );
});

test('the refresh action is disabled while busy or while a run is in flight', () => {
  assert.equal(refreshActionDisabled({ busy: true, refreshStatus: 'idle' }), true);
  assert.equal(refreshActionDisabled({ busy: false, refreshStatus: 'running' }), true);
  assert.equal(refreshActionDisabled({ busy: true, refreshStatus: 'running' }), true);
  assert.equal(refreshActionDisabled({ busy: false, refreshStatus: 'ok' }), false);
  assert.equal(refreshActionDisabled({ busy: false, refreshStatus: 'error' }), false);
  assert.equal(refreshActionLabel({ busy: false, refreshStatus: 'running' }), 'Refreshing…');
  assert.equal(refreshActionLabel({ busy: false, refreshStatus: 'ok' }), 'Refresh now');
});

test('the shell wires range changes and refresh through the typed bridge only', () => {
  const app = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'App.tsx'), 'utf8');
  assert.match(app, /getSnapshot\(\{\s*from:/, 'a range change must send an explicit inclusive range');
  assert.match(app, /refreshNow\(\)/);
  assert.match(app, /advanceLocalDay\(/, 'today advances when the local date changes');
  assert.doesNotMatch(app, /rolling24h:\s*true/);
  assert.match(app, /load\(requestedRange\.current\)/, 'refresh reloads the currently selected range');
  assert.match(app, /subscribeRefreshState/);
  assert.equal(app.includes('aiUsageHub.getSnapshot()'), false, 'the shell never loads an implicit default range');
});

test('the Neon stylesheet and theme tokens keep light/dark support and zero remote assets', () => {
  const css = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'styles', 'neon.css'), 'utf8');
  const themeTs = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'neon', 'theme.ts'), 'utf8');
  const app = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'App.tsx'), 'utf8');
  assert.match(app, /prefers-color-scheme:\s*dark/);
  assert.match(themeTs, /#121316/);
  assert.match(themeTs, /#ECE9E2/);
  assert.match(css, /IBM Plex Sans/);
  assert.match(css, /IBM Plex Mono/);
  assert.equal(/https?:\/\//i.test(css), false);
  assert.equal(/url\(\s*['"]?https?:/i.test(css), false);
  assert.match(app, /lg:hidden/, 'narrow/mobile responsive drawer breakpoint exists');
});

test('Neon renderer exposes all 11 workspaces and honest unavailable telemetry contracts', () => {
  const app = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'App.tsx'), 'utf8');
  const perf = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'workspaces', 'PerformanceWorkspace.tsx'), 'utf8');
  const models = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'workspaces', 'ModelsWorkspace.tsx'), 'utf8');
  const cost = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'workspaces', 'CostWorkspace.tsx'), 'utf8');
  assert.match(app, /id:\s*'overview'/);
  assert.match(app, /id:\s*'usage'/);
  assert.match(app, /id:\s*'performance'/);
  assert.match(app, /id:\s*'models'/);
  assert.match(app, /id:\s*'providers'/);
  assert.match(app, /id:\s*'projects'/);
  assert.match(app, /id:\s*'cost'/);
  assert.match(app, /id:\s*'subscriptions'/);
  assert.match(app, /id:\s*'accounts'/);
  assert.match(app, /id:\s*'collectors'/);
  assert.match(app, /id:\s*'settings'/);
  assert.match(perf, /Streaming Performance Telemetry Unavailable/);
  assert.match(models, /Pricing Unknown/);
  assert.match(cost, /FinOps Lane Isolation/);
});
