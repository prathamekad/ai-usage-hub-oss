import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
const source = file => readFileSync(new URL(`./v3-native/src-tauri/src/${file}.rs`, import.meta.url), 'utf8');

test('fixture account workspace discloses unavailable credentials and native monitor uses the fixture route', () => {
  const renderer = name => readFileSync(new URL(`./src/desktop/renderer/${name}.tsx`, import.meta.url), 'utf8');
  const accounts = renderer('workspaces/AccountsWorkspace');
  const app = renderer('App');
  assert.match(accounts, /fixtureAccounts \? 'Credential unavailable'/);
  assert.match(accounts, /!fixtureAccounts && onOpenAccountSecretWindow/);
  assert.match(accounts, /!fixtureAccounts && onSyncAccount/);
  assert.match(app, /fixtureAccounts=\{nativeFixture\}/);
  assert.match(app, /\(nativePreview \|\| nativeFixture\).*Open live monitor/);
});

test('the offline release build tracks frontend asset changes', () => {
  const build = readFileSync(new URL('./v3-native/src-tauri/build.rs', import.meta.url), 'utf8');
  assert.match(build, /"\.\.\/frontend-dist"/);
  assert.match(build, /cargo:rerun-if-changed/);
});

test('fixture activation is separate and uses an enrolled file, not a runtime pin', () => {
  const main = source('main');
  const activation = source('synthetic_activation');
  assert.match(main, /synthetic_activation::run_root\(&args\)/);
  assert.match(activation, /include_str!\("synthetic-runtime-v1.sha256"\)/);
  assert.doesNotMatch(activation, /(?:std::)?env::(?:var|var_os)/);
  assert.match(main, /synthetic_activation::prepare\(&root\)/);
});

test('native exit requests defer on the event loop and pass through the single drain owner', () => {
  const main = source('main');
  const nativeExit = source('synthetic_exit');
  assert.match(main, /RunEvent::ExitRequested\s*\{\s*api, code, \.\.\s*\}/);
  assert.match(main, /code == Some\(0\) && exit\.ready\(\)/);
  assert.match(main, /api\.prevent_exit\(\)/);
  assert.match(main, /native\.shutdown\(\)/);
  assert.match(main, /monitor::drain\(\)/);
  assert.match(nativeExit, /thread::Builder/);
  assert.match(main, /handle\.exit\(0\)/);
});
