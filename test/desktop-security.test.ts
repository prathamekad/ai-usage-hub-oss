import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyDevelopmentCsp,
  BROWSER_WINDOW_WEB_PREFERENCES,
  DESKTOP_CSP,
  DESKTOP_DEV_CSP,
  DESKTOP_DEV_SERVER_PORT,
  desktopCsp,
  withContentSecurityPolicy,
} from '../src/desktop/security.ts';
import { shouldAllowNavigation } from '../src/desktop/navigation.ts';
import { startDesktopSession } from '../src/desktop/instance.ts';
import { PRELOAD_BRIDGE_METHODS } from '../src/desktop/shared/protocol.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const walk = (directory: string, files: string[] = []): string[] => {
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) walk(full, files);
    else files.push(full);
  }
  return files;
};

test('BrowserWindow uses the required secure preferences', () => {
  assert.equal(BROWSER_WINDOW_WEB_PREFERENCES.nodeIntegration, false);
  assert.equal(BROWSER_WINDOW_WEB_PREFERENCES.contextIsolation, true);
  assert.equal(BROWSER_WINDOW_WEB_PREFERENCES.sandbox, true);
  assert.equal(BROWSER_WINDOW_WEB_PREFERENCES.webviewTag, false);
  const mainSrc = readFileSync(path.join(appRoot, 'src', 'desktop', 'main.ts'), 'utf8');
  assert.match(mainSrc, /BROWSER_WINDOW_WEB_PREFERENCES/);
  assert.match(mainSrc, /requestSingleInstanceLock/);
  assert.equal(mainSrc.includes('nodeIntegration: true'), false);
});

test('preload exposes only named bridge methods and no generic IPC', () => {
  const preload = readFileSync(path.join(appRoot, 'src', 'desktop', 'preload.ts'), 'utf8');
  assert.match(preload, /contextBridge\.exposeInMainWorld\(\s*['"]aiUsageHub['"]/);
  for (const method of PRELOAD_BRIDGE_METHODS) {
    assert.match(preload, new RegExp(method));
  }
  assert.equal(preload.includes('ipcRenderer.send'), false);
  assert.equal(/exposeInMainWorld\([^;]*ipcRenderer/.test(preload), false);
  assert.equal(preload.includes('process.env'), false);
  assert.equal(preload.includes('node:sqlite'), false);
  assert.equal(preload.includes('node:fs'), false);
  assert.equal(preload.includes('generic'), false);
});

test('single-instance path cannot create a second runtime or writer', () => {
  let runtimeCreated = 0;
  let windowCreated = 0;
  const secondary = startDesktopSession({
    requestSingleInstanceLock: () => false,
    quit: () => undefined,
    createRuntime: () => {
      runtimeCreated += 1;
      return { open() {}, close() {} };
    },
    createWindow: () => {
      windowCreated += 1;
    },
  });
  assert.equal(secondary.role, 'secondary');
  assert.equal(runtimeCreated, 0);
  assert.equal(windowCreated, 0);

  const primary = startDesktopSession({
    requestSingleInstanceLock: () => true,
    quit: () => undefined,
    createRuntime: () => {
      runtimeCreated += 1;
      return { open() {}, close() {} };
    },
    createWindow: () => {
      windowCreated += 1;
    },
  });
  assert.equal(primary.role, 'primary');
  assert.equal(runtimeCreated, 1);
  assert.equal(windowCreated, 1);
});

test('arbitrary navigation and window creation are denied', () => {
  assert.equal(shouldAllowNavigation('https://example.com', 'http://localhost:9000/main_window'), false);
  assert.equal(shouldAllowNavigation('file:///etc/passwd', 'http://localhost:9000/main_window'), false);
  assert.equal(shouldAllowNavigation('http://localhost:9000/main_window', 'http://localhost:9000/main_window'), true);
});

test('desktop and preload sources stay inside the privacy scan set', () => {
  const desktopFiles = walk(path.join(appRoot, 'src', 'desktop')).map((file) => path.relative(appRoot, file));
  assert.ok(desktopFiles.some((file) => file.replaceAll('\\', '/').endsWith('preload.ts')));
  assert.ok(desktopFiles.some((file) => file.replaceAll('\\', '/').includes('renderer')));
});

const directives = (csp: string): string[] => csp.split(';').map((part) => part.trim().split(' ')[0]!);

const withoutConnectDirective = (csp: string): string[] =>
  csp
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith('connect-src'));

test('the packaged document policy stays exactly as strict as the D1 checkpoint', () => {
  assert.equal(
    DESKTOP_CSP,
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'self'; form-action 'none'",
  );
  assert.equal(desktopCsp({ development: false }), DESKTOP_CSP);
  assert.equal(DESKTOP_CSP.includes('unsafe-eval'), false, 'eval must stay forbidden');
  assert.equal(DESKTOP_CSP.includes('*'), false, 'no wildcard sources');
  assert.equal(/https?:/.test(DESKTOP_CSP), false, 'no remote origins of any kind');
  assert.match(DESKTOP_CSP, /connect-src 'none'/, 'the renderer must not reach the network');
});

test('the development policy differs only by the loopback development server websocket', () => {
  assert.equal(desktopCsp({ development: true }), DESKTOP_DEV_CSP);
  assert.notEqual(DESKTOP_DEV_CSP, DESKTOP_CSP);
  assert.deepEqual(directives(DESKTOP_DEV_CSP), directives(DESKTOP_CSP));
  assert.deepEqual(withoutConnectDirective(DESKTOP_DEV_CSP), withoutConnectDirective(DESKTOP_CSP));
  const connect = DESKTOP_DEV_CSP.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('connect-src'));
  assert.equal(connect, `connect-src 'self' ws://localhost:${DESKTOP_DEV_SERVER_PORT}`);
  assert.equal(DESKTOP_DEV_CSP.includes('unsafe-eval'), false, 'development must not enable eval');
  assert.equal(DESKTOP_DEV_CSP.includes('*'), false);
  assert.equal(DESKTOP_DEV_CSP.includes('http://'), false, 'no development HTTP origin beyond the websocket');
  assert.equal(DESKTOP_DEV_CSP.includes('https://'), false);
});

test('the development HTML swaps in the development policy and the packaged HTML never does', () => {
  const template = readFileSync(path.join(appRoot, 'src', 'desktop', 'renderer', 'index.html'), 'utf8');
  assert.equal(template.includes(`content="${DESKTOP_CSP}"`), true, 'the template ships the packaged policy');
  const developmentHtml = applyDevelopmentCsp(template);
  assert.equal(developmentHtml.includes(`content="${DESKTOP_DEV_CSP}"`), true);
  assert.equal(developmentHtml.includes(DESKTOP_CSP), false);
  assert.equal(developmentHtml.includes('unsafe-eval'), false);
  assert.equal(applyDevelopmentCsp(developmentHtml), developmentHtml, 'the rewrite is idempotent');
  const unrelated = '<html><head><title>no policy</title></head></html>';
  assert.equal(applyDevelopmentCsp(unrelated), unrelated, 'a document without the policy is left alone');
});

test('exactly one CSP is enforced, so a second policy cannot widen it', () => {
  const merged = withContentSecurityPolicy(
    {
      'Content-Type': ['text/html'],
      'content-security-policy': ["default-src 'self' 'unsafe-eval' 'unsafe-inline'"],
      'Content-Security-Policy': ["script-src *"],
    },
    DESKTOP_DEV_CSP,
  );
  const policies = Object.keys(merged).filter((key) => key.toLowerCase() === 'content-security-policy');
  assert.equal(policies.length, 1);
  assert.deepEqual(merged['Content-Security-Policy'], [DESKTOP_DEV_CSP]);
  assert.deepEqual(merged['Content-Type'], ['text/html']);
  assert.deepEqual(withContentSecurityPolicy(undefined, DESKTOP_CSP), { 'Content-Security-Policy': [DESKTOP_CSP] });
});

test('the renderer development build uses non-eval source maps with a narrow development CSP', () => {
  const rendererConfig = readFileSync(path.join(appRoot, 'webpack.renderer.config.ts'), 'utf8');
  assert.match(rendererConfig, /devtool: 'source-map'/);
  assert.equal(rendererConfig.includes('eval-source-map'), false);
  assert.equal(rendererConfig.includes('unsafe-eval'), false);
  const forgeConfig = readFileSync(path.join(appRoot, 'forge.config.ts'), 'utf8');
  assert.match(forgeConfig, /devContentSecurityPolicy: DESKTOP_DEV_CSP/);
  assert.match(forgeConfig, /port: DESKTOP_DEV_SERVER_PORT/);
  assert.equal(forgeConfig.includes('unsafe-eval'), false);
});
