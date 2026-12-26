import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CREDENTIAL_WINDOW_BRIDGE_METHODS } from '../src/desktop/credential-window/protocol.ts';
import { PRELOAD_BRIDGE_METHODS } from '../src/desktop/shared/protocol.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts: string[]): string => readFileSync(path.join(appRoot, ...parts), 'utf8');

test('normal dashboard bridge cannot test, save or submit credential material', () => {
  assert.deepEqual(
    [...PRELOAD_BRIDGE_METHODS].filter((method) => /Credential/i.test(method)),
    ['getCredentialStatuses', 'openCredentialWindow', 'clearCredential',
      'openApiAccountCredentialWindow', 'clearApiAccountCredential'],
  );

  const preload = read('src', 'desktop', 'preload.ts');
  const webBridge = read('src', 'web', 'bridge.ts');
  const providers = read('src', 'desktop', 'renderer', 'pages', 'ProvidersPage.tsx');
  const settings = read('src', 'desktop', 'renderer', 'pages', 'SettingsPage.tsx');
  const webServer = read('src', 'web', 'server.ts');

  for (const source of [preload, webBridge, providers, settings]) {
    assert.equal(source.includes('saveCredential'), false);
    assert.equal(source.includes('testCredential'), false);
  }
  assert.equal(providers.includes('type="password"'), false);
  assert.equal(settings.includes('type="password"'), false);
  assert.equal(webServer.includes('/test'), false);
  assert.equal(/method === 'PUT'.*credentials/s.test(webServer), false);
  assert.equal(webBridge.includes('/test'), false);
  assert.equal(webBridge.includes("method: 'PUT'"), false);
});

test('secure credential preload exposes exactly five one-purpose methods and no generic capability', () => {
  assert.deepEqual([...CREDENTIAL_WINDOW_BRIDGE_METHODS], [
    'getContext',
    'test',
    'useSession',
    'saveSecurely',
    'close',
  ]);

  const preload = read('src', 'desktop', 'credential-window', 'preload.ts');
  for (const method of CREDENTIAL_WINDOW_BRIDGE_METHODS) {
    assert.match(preload, new RegExp(method));
  }
  for (const banned of [
    'ipcRenderer.send',
    'process.env',
    'node:fs',
    'node:sqlite',
    'require(',
    'shell',
    'fetch(',
  ]) {
    assert.equal(preload.includes(banned), false, banned);
  }
  assert.equal(/exposeInMainWorld\([^;]*ipcRenderer/.test(preload), false);
});

test('secure window is sandboxed, navigation-locked and has its own preload', () => {
  const source = read('src', 'desktop', 'credential-window', 'window.ts');
  assert.match(source, /BROWSER_WINDOW_WEB_PREFERENCES/);
  assert.match(source, /CREDENTIAL_WINDOW_PRELOAD_WEBPACK_ENTRY/);
  assert.match(source, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
  assert.match(source, /url !== CREDENTIAL_WINDOW_WEBPACK_ENTRY/);
  assert.match(source, /devTools: false/);
  assert.match(source, /spellcheck: false/);
  assert.match(source, /webSecurity: true/);
  assert.match(source, /allowRunningInsecureContent: false/);
  assert.match(source, /partition: 'aiuh-secure-credential-' \+ randomUUID\(\)/);
  assert.match(source, /window\.setContentProtection\(true\)/);
  assert.equal(source.includes('persist:aiuh-secure'), false, 'secure partition must remain memory-only');
  assert.equal(source.includes('nodeIntegration: true'), false);
  assert.equal(source.includes('webviewTag: true'), false);

  const forge = read('forge.config.ts');
  assert.match(forge, /name: 'credential_window'/);
  assert.match(forge, /\.\/src\/desktop\/credential-window\/preload\.ts/);
});

test('secure renderer clears the field before invoking any credential operation', () => {
  const source = read('src', 'desktop', 'credential-window', 'index.ts');
  const takeValue = source.indexOf('const takeValue');
  const clear = source.indexOf("credentialInput.value = ''", takeValue);
  const run = source.indexOf('const runWithValue');
  const action = source.indexOf('await action(value)', run);

  assert.notEqual(takeValue, -1);
  assert.notEqual(clear, -1);
  assert.notEqual(run, -1);
  assert.notEqual(action, -1);
  assert.equal(clear < action, true, 'the DOM field must be cleared before the IPC action starts');

  for (const banned of [
    'localStorage',
    'sessionStorage',
    'fetch(',
    'XMLHttpRequest',
    'process.env',
    'console.log',
    'console.error',
  ]) {
    assert.equal(source.includes(banned), false, banned);
  }
});
