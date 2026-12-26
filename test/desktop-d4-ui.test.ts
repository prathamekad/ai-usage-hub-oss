/**
 * D4 Settings UI: the placeholder is gone and the page the contract asks for
 * exists. Renderer files are read as text, so "password inputs are never
 * prefilled", "nothing is stored outside the bridge" and "all sections exist"
 * are checked as facts, not screenshots. The D2 lane/bridge checks live in
 * desktop-d2-boundaries.test.ts; this file covers the D4 contract.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRELOAD_BRIDGE_METHODS } from '../src/desktop/shared/protocol.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...segments: string[]): string => readFileSync(path.join(appRoot, ...segments), 'utf8');

const settingsSource = read('src', 'desktop', 'renderer', 'pages', 'SettingsPage.tsx');
const appSource = read('src', 'desktop', 'renderer', 'App.tsx');
const stylesSource = read('src', 'desktop', 'renderer', 'styles.css');
const displaySource = read('src', 'desktop', 'shared', 'display.ts');

test('the D2 placeholder copy is gone from the renderer', () => {
  for (const [label, source] of [
    ['SettingsPage.tsx', settingsSource],
    ['App.tsx', appSource],
  ] as const) {
    assert.equal(/placeholder/i.test(source.replace(/placeholder="[^"]*"/g, '')), false, `${label} still mentions a placeholder`);
    assert.equal(source.includes('arrives later'), false, `${label} still promises a later arrival`);
    assert.equal(/\bD4\b/.test(source), false, `${label} still refers to the D4 milestone`);
    assert.equal(source.includes('SETTINGS_PLACEHOLDER'), false, `${label} still uses the placeholder component`);
  }
});

test('every required Settings section exists', () => {
  for (const title of ['General', 'Background refresh', 'Credentials', 'Alerts', 'Data & diagnostics', 'About']) {
    assert.equal(settingsSource.includes(`title="${title}"`), true, `the ${title} section is missing`);
  }
  for (const id of ['settings-general', 'settings-refresh', 'settings-credentials', 'settings-alerts', 'settings-data', 'settings-about']) {
    assert.equal(settingsSource.includes(`id="${id}"`), true, `${id} is missing`);
  }
});

test('General offers theme, offline mode and a read-only time zone', () => {
  assert.equal(settingsSource.includes('THEME_OPTIONS.map'), true);
  assert.equal(settingsSource.includes('applyPatch({ offline: event.target.checked })'), true);
  assert.equal(settingsSource.includes('Current time zone'), true);
  assert.equal(settingsSource.includes('The time zone is read-only here'), true);
  assert.equal(settingsSource.includes('applyPatch({ timeZone'), false, 'the time zone is never editable');
  const themeBlock = settingsSource.slice(settingsSource.indexOf('THEME_LABELS'));
  assert.equal(themeBlock.includes("auto: 'Auto"), true);
  assert.equal(themeBlock.includes("system: 'Follow Windows'"), true);
  assert.equal(themeBlock.includes("light: 'Light'"), true);
  assert.equal(themeBlock.includes("dark: 'Dark'"), true);
});

test('Background refresh exposes every setting and separates process-local pause', () => {
  assert.equal(settingsSource.includes('REFRESH_INTERVAL_OPTIONS.map'), true);
  for (const control of ['Refresh on launch', 'Run in the background', 'Minimize to tray', 'Start AI Usage Hub minimized to tray on Windows sign-in']) {
    assert.equal(settingsSource.includes(control), true, `the ${control} control is missing`);
  }
  for (const patch of [
    'applyPatch({ refreshOnLaunch: event.target.checked })',
    'applyPatch({ runInBackground: event.target.checked })',
    'applyPatch({ minimizeToTray: event.target.checked })',
    'applyPatch({ startAtLogin: event.target.checked })',
  ]) {
    assert.equal(settingsSource.includes(patch), true, `${patch} is missing`);
  }
  // Pause/Resume is current-process state, and the page says so.
  assert.equal(settingsSource.includes('SETTINGS_PAUSE_NOTE'), true);
  assert.equal(displaySource.includes('this running process only'), true);
  assert.equal(displaySource.includes('not the persisted start setting'), true);
  // Changing the interval is a settings patch, not a refresh call.
  assert.equal(settingsSource.includes('refreshNow'), false, 'the settings page never triggers a refresh');
});

test('Credentials: rows come from the supported integration catalog and expose status only', () => {
  assert.equal(settingsSource.includes('PROVIDER_INTEGRATIONS.flatMap'), true);
  assert.equal(settingsSource.includes("session: 'Session only'"), true);
  assert.equal(settingsSource.includes("app_store: 'Encrypted app vault'"), true);
  assert.equal(settingsSource.includes("environment: 'Environment'"), true);
  assert.equal(settingsSource.includes("missing: 'Missing'"), true);
  assert.equal(settingsSource.includes('Manage securely'), true);
  assert.equal(settingsSource.includes('Clear local/session value'), true);
  assert.equal(settingsSource.includes('window.aiUsageHub.getCredentialStatuses()'), true);
  assert.equal(settingsSource.includes('window.aiUsageHub.openCredentialWindow(name)'), true);
  assert.equal(settingsSource.includes('window.aiUsageHub.clearCredential(name)'), true);
  assert.equal(settingsSource.includes('SETTINGS_CREDENTIAL_NOTE'), true);
  assert.equal(displaySource.includes('isolated native window'), true);
  assert.equal(displaySource.includes('Stored values are never displayed'), true);
});

test('the normal Settings renderer has no credential-entry or secret-submission surface', () => {
  assert.equal(settingsSource.includes('type="password"'), false);
  assert.equal(settingsSource.includes('secretInputs'), false);
  assert.equal(settingsSource.includes('saveCredential'), false);
  assert.equal(settingsSource.includes('testCredential'), false);
  assert.equal(settingsSource.includes('new value'), false);
  assert.equal(settingsSource.includes('openCredentialWindow'), true);
});

test('Alerts: toggles, naturalKey thresholds, native units and no silent zeroes', () => {
  assert.equal(settingsSource.includes('applyPatch({ alerts: { collectionFailure: event.target.checked } })'), true);
  assert.equal(settingsSource.includes('applyPatch({ alerts: { lowBalance: event.target.checked } })'), true);
  assert.equal(settingsSource.includes('snapshot?.providerState.balances ?? []'), true, 'observed balances come from the snapshot');
  assert.equal(settingsSource.includes('aria-label={`Threshold for ${balance.naturalKey}`}'), true, 'thresholds are keyed by naturalKey');
  assert.equal(settingsSource.includes('native unit:'), true);
  assert.equal(settingsSource.includes('never treated as 0'), true);
  assert.equal(settingsSource.includes('SETTINGS_NO_BALANCE_COPY'), true);
  assert.equal(settingsSource.includes('applyThreshold(balance.naturalKey, null)'), true, 'removing sends an explicit removal');
  assert.equal(/USD_CENT|BAI_CREDIT/.test(settingsSource), false, 'no unit literals: units are labelled from the data');
  assert.equal(settingsSource.includes('never converted'), true);
});

test('Data & diagnostics shows the contract facts and opens only the data folder', () => {
  for (const label of ['Data directory', 'Database', 'Schema version', 'Time zone', 'Application version', 'Last refresh']) {
    assert.equal(settingsSource.includes(label), true, `${label} is missing`);
  }
  assert.equal(appSource.includes('window.aiUsageHub.getAppInfo()'), true, 'the app info is loaded through the bridge');
  assert.equal(settingsSource.includes('getAppInfo'), false, 'the page receives app info as a prop');
  assert.equal(settingsSource.includes('window.aiUsageHub.openDataFolder()'), true);
  assert.equal(settingsSource.includes('Open data folder'), true);
  assert.equal(/openDataFolder\([^)]/.test(settingsSource), false, 'openDataFolder takes no argument from the renderer');
  assert.equal(settingsSource.includes('appInfo.dataDir'), true);
  assert.equal(settingsSource.includes('appInfo.databasePath'), true);
  assert.equal(settingsSource.includes('appInfo.schemaVersion'), true);
  assert.equal(settingsSource.includes('formatSystemStamp(refresh.finishedAt)'), true);
});

test('About keeps the local-first wording and promises nothing about secrets', () => {
  const about = settingsSource.slice(settingsSource.indexOf('title="About"'));
  assert.equal(about.includes('SETTINGS_ABOUT_COPY'), true);
  assert.equal(about.includes('never shown or logged'), true);
  assert.equal(about.includes('encrypted in the data directory'), true);
});

test('the page is bridge-only: no raw IPC, no storage, no network', () => {
  const bridgeMethods = new Set<string>(PRELOAD_BRIDGE_METHODS);
  const calls = [...settingsSource.matchAll(/window\.aiUsageHub\.(\w+)/g)].map((match) => match[1] ?? '');
  assert.deepEqual(
    [...new Set(calls)].sort(),
    ['clearCredential', 'getCredentialStatuses', 'getSettings', 'openCredentialWindow', 'openDataFolder', 'updateSettings'],
    'the page uses only status/control Settings bridge methods; credential material is entered only in the isolated native window',
  );
  for (const call of calls) {
    assert.equal(bridgeMethods.has(call), true, `window.aiUsageHub.${call} is not part of the bridge`);
  }
  for (const banned of ['ipcRenderer', 'ipcMain', 'contextBridge', 'fetch(', 'XMLHttpRequest', 'localStorage', 'sessionStorage', 'require(', 'process.env']) {
    assert.equal(settingsSource.includes(banned), false, `SettingsPage.tsx must not use ${banned}`);
  }
  assert.equal(/console\.(log|info|warn|error)/.test(settingsSource), false, 'the page logs nothing');
});

test('App.tsx wires the page to the bridge data without importing backend modules', () => {
  assert.match(appSource, /<SettingsPage[\s\S]*snapshot=\{snapshot\}[\s\S]*appInfo=\{appInfo\}[\s\S]*refresh=\{refresh\}/);
  assert.equal(appSource.includes('window.aiUsageHub.getAppInfo()'), true);
  for (const banned of ['node:', 'electron', '/storage/', '/collectors/', '/application/', '/net/']) {
    assert.equal(appSource.includes(banned), false, `App.tsx must not import ${banned}`);
  }
});

test('the settings styles exist and no secret-bearing class is styled oddly', () => {
  for (const selector of ['.settings-row', '.settings-check', '.settings-input', '.settings-facts', '.badge-app_store', '.badge-environment']) {
    assert.equal(stylesSource.includes(selector), true, `${selector} is missing from styles.css`);
  }
});
