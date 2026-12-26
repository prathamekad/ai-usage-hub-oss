/**
 * D3 lifecycle wiring. Two kinds of assertion:
 *
 *  - behaviour of the extraction units (shutdown sequencing, restore plans) that
 *    main.ts is built from;
 *  - the structure main.ts must keep: one runtime, one writer, hide-on-close,
 *    no unconditional quit, an explicit quit path, and no new renderer surface.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopShutdown, SHUTDOWN_STEPS } from '../src/desktop/shutdown.ts';
import { canCreateTray } from '../src/desktop/lifecycle.ts';
import { DESKTOP_WEB_PREFERENCES } from '../src/desktop/security.ts';
import { IPC_CHANNELS, PRELOAD_BRIDGE_METHODS } from '../src/desktop/shared/protocol.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string): string => readFileSync(path.join(appRoot, relative), 'utf8');

const walk = (directory: string, files: string[] = []): string[] => {
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) walk(full, files);
    else files.push(full);
  }
  return files;
};

/** The D3 modules that must stay Electron-free and backend-free. */
const D3_MODULES = ['background.ts', 'scheduling.ts', 'tray.ts', 'lifecycle.ts', 'shutdown.ts'] as const;

const mainSource = read('src/desktop/main.ts');

/** Comments may discuss anything; only executable source is checked for bans. */
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const section = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `${start} must exist in main.ts`);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `${end} must follow ${start} in main.ts`);
  return source.slice(from, to);
};

test('the quit path disposes every D3 resource exactly once, runtime last', () => {
  const calls: string[] = [];
  const shutdown = createDesktopShutdown({
    disposeBackgroundRefresh: () => calls.push('disposeBackgroundRefresh'),
    removePowerMonitorListeners: () => calls.push('removePowerMonitorListeners'),
    unsubscribeRefresh: () => calls.push('unsubscribeRefresh'),
    destroyTray: () => calls.push('destroyTray'),
    closeRuntime: () => calls.push('closeRuntime'),
  });
  assert.deepEqual(shutdown.run(), []);
  assert.deepEqual(calls, [...SHUTDOWN_STEPS]);
  assert.equal(calls.at(-1), 'closeRuntime', 'the single SQLite owner closes last');
  assert.equal(shutdown.completed, true);
  assert.deepEqual(shutdown.run(), []);
  assert.equal(calls.length, SHUTDOWN_STEPS.length, 'a second before-quit disposes nothing twice');
});

test('a failing disposal step never blocks the runtime close', () => {
  const calls: string[] = [];
  const failed = createDesktopShutdown({
    disposeBackgroundRefresh: () => {
      throw new Error('timer host gone');
    },
    removePowerMonitorListeners: () => calls.push('removePowerMonitorListeners'),
    unsubscribeRefresh: () => calls.push('unsubscribeRefresh'),
    destroyTray: () => {
      throw new Error('tray gone');
    },
    closeRuntime: () => calls.push('closeRuntime'),
  }).run();
  assert.deepEqual(failed, ['disposeBackgroundRefresh', 'destroyTray']);
  assert.deepEqual(calls, ['removePowerMonitorListeners', 'unsubscribeRefresh', 'closeRuntime']);
});

test('the main process owns exactly one runtime and never collects on its own', () => {
  assert.equal(mainSource.match(/new ApplicationRuntime\(/g)?.length, 1, 'one runtime, therefore one SQLite writer');
  assert.equal(mainSource.match(/startDesktopRuntime\(/g)?.length, 1);
  assert.equal(mainSource.match(/new BackgroundRefreshController\(/g)?.length, 1, 'one scheduler');
  assert.equal(mainSource.match(/\.subscribe\(/g)?.length, 1, 'the existing renderer subscription, and no other');
  assert.equal(mainSource.match(/onChange: \(\) => syncTrayMenu\(\)/g)?.length, 1, 'the tray follows the controller');
  for (const banned of ['runCollection', 'openDatabase', 'node:sqlite', 'CollectorRegistry', 'collector-registry']) {
    assert.equal(mainSource.includes(banned), false, `main.ts must not use ${banned}`);
  }
});

test('the tray is created once, after ready, from the executable icon, defensively', () => {
  assert.equal(mainSource.match(/new Tray\(/g)?.length, 1, 'one tray instance');
  assert.match(mainSource, /app\s*\.\s*getFileIcon\(process\.execPath, \{ size: 'small' \}\)/);
  assert.match(mainSource, /icon\.isEmpty\(\)/, 'an empty icon is handled instead of crashing startup');
  assert.match(mainSource, /instance\.setToolTip\(TRAY_TOOLTIP\)/);
  assert.match(mainSource, /\.catch\(\(\) => undefined\)/);
  const ready = section(mainSource, 'app.whenReady().then(', "app.on('window-all-closed'");
  assert.equal(ready.includes('createTray()'), true, 'the tray is installed after the app is ready');
  assert.equal(ready.includes('installPowerMonitor()'), true);
  assert.equal(ready.includes('backgroundRefresh.start()'), true);
  const trayCode = code(section(mainSource, 'const createTray = ()', 'const onPowerSuspend'));
  for (const remote of ['http://', 'https://', 'node_modules', 'nativeImage.createFromPath']) {
    assert.equal(trayCode.includes(remote), false, `the tray must not use ${remote}`);
  }
});

test('closing the window hides it; only an explicit quit destroys it', () => {
  const closeHandler = section(mainSource, "window.on('close'", "window.on('closed'");
  assert.match(closeHandler, /shouldHideOnClose\(\{\s*quitting/);
  assert.match(closeHandler, /trayAvailable: tray !== undefined/, 'the hide decision needs a usable tray');
  assert.match(closeHandler, /runInBackground: settings\.runInBackground/, 'D4 hides only when the settings ask for it');
  assert.match(closeHandler, /minimizeToTray: settings\.minimizeToTray/);
  assert.match(closeHandler, /event\.preventDefault\(\)/);
  assert.match(closeHandler, /window\.hide\(\)/);
  assert.equal(closeHandler.includes('app.quit('), false, 'the window X never quits the app');
  assert.equal(closeHandler.includes('destroy'), false, 'the window X never destroys anything');

  const quit = section(mainSource, 'const quitApplication =', 'D3 has no product icon');
  assert.match(quit, /createExplicitQuit\(\{/);
  assert.match(quit, /quitting = true/);
  assert.match(quit, /app\.quit\(\)/, 'Quit really quits instead of hiding');
});

test('window-all-closed keeps the process alive only while a tray can reopen the window', () => {
  const handler = section(mainSource, "app.on('window-all-closed'", "app.on('before-quit'");
  assert.match(handler, /shouldQuitOnAllWindowsClosed\(\{/);
  assert.match(handler, /platform: process\.platform/);
  assert.match(handler, /runInBackground: settings\.runInBackground/, 'D4 uses the persisted setting, not a constant');
  assert.match(handler, /trayAvailable: tray !== undefined/, 'the background survival needs a usable tray');
  assert.equal(handler.match(/app\.quit\(/g)?.length, 1, 'the only quit here is the guarded one');
  assert.equal(
    /if \(process\.platform !== 'darwin'\) app\.quit\(\)/.test(mainSource),
    false,
    'the unconditional D2 quit is gone',
  );
});

test('async tray creation cannot build a tray once quitting or shutdown has begun', () => {
  // Pure decision: `if (quitting || shutdown.completed) return;`.
  assert.equal(canCreateTray({ quitting: false, shutdownCompleted: false }), true);
  assert.equal(canCreateTray({ quitting: true, shutdownCompleted: false }), false, 'a quit disposes the tray first');
  assert.equal(canCreateTray({ quitting: false, shutdownCompleted: true }), false, 'disposal already ran');
  assert.equal(canCreateTray({ quitting: true, shutdownCompleted: true }), false);

  // Wiring: the guard runs inside the getFileIcon continuation, reading both
  // signals, and before any Tray can be constructed.
  const trayCode = code(section(mainSource, 'const createTray = ()', 'const onPowerSuspend'));
  const guard = trayCode.indexOf('canCreateTray({ quitting, shutdownCompleted: shutdown.completed })');
  const construct = trayCode.indexOf('new Tray(');
  assert.notEqual(guard, -1, 'the continuation checks quitting and the completed shutdown');
  assert.notEqual(construct, -1, 'there is still exactly one tray construction');
  assert.equal(guard < construct, true, 'the guard runs before the Tray construction');
  assert.equal(trayCode.indexOf('icon.isEmpty()') < construct, true, 'an empty icon still means no Tray');
  assert.match(trayCode, /\.catch\(\(\) => undefined\)/, 'a rejected icon load still cannot crash the app');
});

test('before-quit runs the disposal sequence exactly once', () => {
  const handler = section(mainSource, "app.on('before-quit'", "app.on('activate'");
  assert.match(handler, /quitting = true/);
  assert.equal(handler.match(/shutdown\.run\(\)/g)?.length, 1);
});

test('activate and a second launch restore the window without a second runtime', () => {
  assert.match(mainSource, /app\.on\('second-instance', openMainWindow\)/);
  const activate = section(mainSource, "app.on('activate'", '});');
  assert.match(activate, /openMainWindow\(\)/);

  const restore = section(mainSource, 'const openMainWindow = ()', 'const toMenuItem');
  assert.match(restore, /windowRestorePlan\(\{/);
  assert.equal(restore.includes('new ApplicationRuntime'), false);
  assert.equal(restore.includes('loadConfig'), false);
  assert.equal(restore.includes('openDatabase'), false);
  assert.equal(mainSource.includes("process.platform !== 'darwin'"), false);
});

test('powerMonitor is wired only in the thin main-process adapter', () => {
  for (const module of D3_MODULES) {
    const source = code(read(`src/desktop/${module}`));
    assert.equal(source.includes('powerMonitor'), false, module);
  }
  assert.match(mainSource, /powerMonitor\.on\('suspend', onPowerSuspend\)/);
  assert.match(mainSource, /powerMonitor\.on\('resume', onPowerResume\)/);
  assert.match(mainSource, /powerMonitor\.removeListener\('suspend', onPowerSuspend\)/);
  assert.match(mainSource, /powerMonitor\.removeListener\('resume', onPowerResume\)/);
});

test('the D3 decision modules stay pure: no Electron, no database, no collectors', () => {
  for (const module of D3_MODULES) {
    const source = code(read(`src/desktop/${module}`));
    for (const banned of [
      "from 'electron'",
      'node:',
      'openDatabase',
      'runCollection',
      'CollectorRegistry',
      '/storage/',
      '/collectors/',
      'ipcMain',
      'ipcRenderer',
      'webContents',
      'process.env',
      'fetch(',
      'http://',
      'https://',
    ]) {
      assert.equal(source.includes(banned), false, `${module} must not contain ${banned}`);
    }
  }
});

test('the desktop bridge exposes exactly the product methods and no scheduler control', () => {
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
  assert.deepEqual(Object.keys(IPC_CHANNELS).sort(), [
    'addHistoricalPin',
    'addSubscriptionReading',
    'addSubscriptionSnapshot',
    'clearApiAccountCredential',
    'clearCredential',
    'createApiAccount',
    'createSubscriptionProfile',
    'getAppInfo',
    'getChatGptActivity',
    'getConnectorCatalog',
    'getCredentialStatuses',
    'getExchangeRate',
    'getModelPricing',
    'getRefreshState',
    'getSettings',
    'getSnapshot',
    'getSubscriptionLedger',
    'getSubscriptionSnapshots',
    'getT3CodeGrokActivity',
    'importChatGptExport',
    'listApiAccounts',
    'listHistoricalPins',
    'openApiAccountCredentialWindow',
    'openCredentialWindow',
    'openDataFolder',
    'refreshExchangeRate',
    'refreshModelPricing',
    'refreshNow',
    'refreshState',
    'setApiAccountEnabled',
    'syncApiAccount',
    'updateSettings',
  ]);
  for (const channel of Object.values(IPC_CHANNELS)) {
    assert.equal(/schedul|pause|tray|background|quit|secret/i.test(channel), false, channel);
  }
  assert.equal(mainSource.match(/registerDesktopIpc\(ipcMain/g)?.length, 1);
  assert.equal(/ipcMain\.(handle|on|once)\(/.test(mainSource), false, 'every handler goes through registerDesktopIpc');
  for (const module of D3_MODULES) {
    const source = code(read(`src/desktop/${module}`));
    for (const banned of ['ipcMain', 'ipcRenderer', 'contextBridge', 'webContents']) {
      assert.equal(source.includes(banned), false, `${module} must not touch IPC`);
    }
  }
});

test('the renderer stays unaware of the tray, the scheduler and the power events', () => {
  const files = walk(path.join(appRoot, 'src', 'desktop', 'renderer'));
  const sources = files.filter((file) => /\.(ts|tsx)$/.test(file));
  assert.equal(sources.length > 5, true);
  for (const file of sources) {
    const source = readFileSync(file, 'utf8');
    const relative = path.relative(appRoot, file).replace(/\\/g, '/');
    // The D4 Settings page documents the tray Pause/Resume behaviour on purpose
    // and references the minimizeToTray setting field; those product words are
    // allowed only there. No renderer file may mention the scheduler, the power
    // events or a background-refresh type.
    const banned = relative.endsWith('renderer/pages/SettingsPage.tsx')
      ? ['scheduler', 'powerMonitor', 'BackgroundRefresh']
      : ['tray', 'Tray', 'scheduler', 'powerMonitor', 'BackgroundRefresh', 'pause', 'Pause'];
    for (const token of banned) {
      assert.equal(source.includes(token), false, `${relative} must not mention ${token}`);
    }
  }
});

test('the D3 wiring keeps the D1/D2 security invariants', () => {
  assert.deepEqual(DESKTOP_WEB_PREFERENCES, {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webviewTag: false,
  });
  assert.match(mainSource, /BROWSER_WINDOW_WEB_PREFERENCES/);
  assert.match(mainSource, /requestSingleInstanceLock/);
  assert.match(mainSource, /createMainWindow\(\)/);
  assert.equal(mainSource.includes('nodeIntegration: true'), false);
  assert.equal(mainSource.includes('loadURL'), false, 'the window factory owns loading');

  const windowSource = read('src/desktop/window.ts');
  assert.match(windowSource, /BROWSER_WINDOW_WEB_PREFERENCES/);
  assert.match(windowSource, /desktopCsp\(\{ development: !app\.isPackaged \}\)/);
  assert.match(windowSource, /shouldAllowNavigation\(url, MAIN_WINDOW_WEBPACK_ENTRY\)/);
  assert.match(windowSource, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
});
