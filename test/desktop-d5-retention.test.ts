/**
 * D5 data retention, focused.
 *
 * The claim is narrow and checkable: the data the app owns lives under
 * %LOCALAPPDATA%\ai-usage-hub, which is a different directory from the Squirrel
 * install tree, and no D5 code path deletes, renames or truncates it on
 * uninstall. These tests read the modules that write those files and the UI
 * copy that tells the user, so the promise cannot drift from the code.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_RETENTION_ENTRIES, isOutsideInstallTree } from '../src/desktop/build-artifacts.ts';
import { DATA_DIRECTORY_NAME, SQUIRREL_PACKAGE_ID } from '../src/desktop/release-metadata.ts';
import { SETTINGS_DATA_RETENTION_COPY } from '../src/desktop/shared/display.ts';
import { DESKTOP_SECRETS_FILE_NAME } from '../src/desktop/credentials.ts';
import { DESKTOP_SETTINGS_FILE_NAME } from '../src/desktop/settings-store.ts';
import { IPC_CHANNELS, PRELOAD_BRIDGE_METHODS } from '../src/desktop/shared/protocol.ts';
import { loadConfig } from '../src/config.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const desktopSources = async (): Promise<Array<{ readonly file: string; readonly code: string }>> => {
  const files: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) files.push(full);
    }
  };
  await walk(path.join(appRoot, 'src', 'desktop'));
  return Promise.all(
    files.map(async (file) => ({ file: path.relative(appRoot, file), code: stripComments(await readFile(file, 'utf8')) })),
  );
};

test('the data directory identity is separate from the Squirrel install identity', () => {
  assert.equal(DATA_DIRECTORY_NAME, 'ai-usage-hub');
  assert.equal(path.basename(DATA_DIRECTORY_NAME), 'ai-usage-hub');
  assert.equal(SQUIRREL_PACKAGE_ID, 'ai_usage_hub');
  assert.notEqual(SQUIRREL_PACKAGE_ID, DATA_DIRECTORY_NAME);
  assert.equal(
    isOutsideInstallTree({
      dataDirectory: 'C:\\Users\\Example\\AppData\\Local\\ai-usage-hub',
      installDirectory: 'C:\\Users\\Example\\AppData\\Local\\ai_usage_hub',
    }),
    true,
  );
});

test('the retention guard rejects paths inside the install tree whatever the casing or separators', () => {
  const install = 'C:\\Apps\\AI Usage Hub';
  assert.equal(isOutsideInstallTree({ dataDirectory: install, installDirectory: install }), false);
  assert.equal(isOutsideInstallTree({ dataDirectory: `${install}\\data`, installDirectory: install }), false);
  assert.equal(isOutsideInstallTree({ dataDirectory: `${install}\\data`, installDirectory: `${install}\\` }), false);
  // Windows paths are case-insensitive and accept either separator.
  assert.equal(isOutsideInstallTree({ dataDirectory: 'c:\\apps\\ai usage hub\\data', installDirectory: install }), false);
  assert.equal(isOutsideInstallTree({ dataDirectory: 'C:/Apps/AI Usage Hub/data', installDirectory: install }), false);
  assert.equal(isOutsideInstallTree({ dataDirectory: 'c:/APPS/ai USAGE hub/DATA', installDirectory: 'C:\\apps\\AI Usage hub' }), false);
  // A sibling directory that merely shares a prefix is outside.
  assert.equal(isOutsideInstallTree({ dataDirectory: 'C:\\Apps\\AI Usage Hub2', installDirectory: install }), true);
  assert.equal(isOutsideInstallTree({ dataDirectory: 'C:\\Apps\\Other', installDirectory: install }), true);
  assert.equal(
    isOutsideInstallTree({
      dataDirectory: 'C:\\Users\\Example\\AppData\\Local\\ai-usage-hub',
      installDirectory: 'C:\\Users\\Example\\AppData\\Local\\ai_usage_hub',
    }),
    true,
  );
});

test('the retention set is exactly the files the desktop app owns', () => {
  assert.deepEqual([...DATA_RETENTION_ENTRIES], [
    'usage.db',
    'usage.db-wal',
    'usage.db-shm',
    'desktop-settings.json',
    'desktop-secrets.bin',
  ]);
  assert.equal(DESKTOP_SETTINGS_FILE_NAME, 'desktop-settings.json');
  assert.equal(DESKTOP_SECRETS_FILE_NAME, 'desktop-secrets.bin');
  const retained: readonly string[] = DATA_RETENTION_ENTRIES;
  for (const name of [DESKTOP_SETTINGS_FILE_NAME, DESKTOP_SECRETS_FILE_NAME]) {
    assert.equal(retained.includes(name), true, `${name} must be retained`);
  }
  // The database and its sidecars come from the resolved config, not from a
  // second hard-coded path.
  const config = loadConfig({ env: {} }, { dataDir: path.join('C:', 'data'), dbPath: undefined });
  const databaseName = path.basename(config.dbPath);
  assert.equal(databaseName, 'usage.db');
  assert.equal(config.dataDir.endsWith(DATA_DIRECTORY_NAME) || config.dataDir === path.join('C:', 'data'), true);
  for (const sidecar of ['-wal', '-shm']) {
    assert.equal(retained.includes(`${databaseName}${sidecar}`), true, `${databaseName}${sidecar}`);
  }
});

test('the retention list comes from the config the app actually uses', () => {
  const config = loadConfig({ env: { LOCALAPPDATA: 'C:\\Users\\Example\\AppData\\Local', AI_USAGE_HUB_DATA: '' } }, {});
  assert.equal(path.basename(config.dataDir), DATA_DIRECTORY_NAME);
  assert.equal(path.basename(config.dbPath), `${DATA_RETENTION_ENTRIES[0]}`);
  assert.equal(path.resolve(config.dataDir, 'usage.db'), path.resolve(config.dbPath));
});

test('Settings tells users uninstall keeps local data and app-stored credentials', () => {
  assert.match(SETTINGS_DATA_RETENTION_COPY, /Uninstalling AI Usage Hub removes the application/);
  assert.match(SETTINGS_DATA_RETENTION_COPY, /keeps local usage data, settings and app-stored credentials/);
  assert.match(SETTINGS_DATA_RETENTION_COPY, /remove the data directory manually/);
});

test('no uninstall hook and no deletion of the retained data exists in the desktop surface', async () => {
  const forge = await readFile(path.join(appRoot, 'forge.config.ts'), 'utf8');
  assert.equal(/uninstall/i.test(forge), false);
  assert.equal(/delete/i.test(forge), false);

  const sources = await desktopSources();
  // `--squirrel-uninstall` is an event name and the Settings copy is user-facing
  // text; nothing else may mention uninstalling.
  for (const { file, code } of sources) {
    for (const line of code.split('\n')) {
      if (!/uninstall/i.test(line)) continue;
      const allowed =
        line.includes('--squirrel-uninstall') || (file.endsWith('display.ts') && line.includes('Uninstalling'));
      assert.equal(allowed, true, `${file} contains uninstall handling: ${line.trim()}`);
    }
    assert.equal(/\bunlink(Sync)?\b|\brmSync\b|\brmdirSync\b|\btruncate(Sync)?\b/i.test(code), false, file);
    if (!file.endsWith('atomic-file.ts')) {
      assert.equal(/\brm\(/.test(code), false, `${file} must not remove files`);
    }
  }

  // The only files that name the retained data are the retention list, the
  // modules that write them and the config; none of them deletes anything.
  const named = sources.filter(({ code }) => /usage\.db|desktop-settings\.json|desktop-secrets\.bin/.test(code));
  assert.equal(named.length > 0, true);
  for (const { file, code } of named) {
    assert.equal(/unlink|rmSync|truncate|deleteAppDataOnUninstall/i.test(code), false, file);
  }
});

test('D5 offers no "delete all data" feature in the IPC surface or Settings', async () => {
  const channels = Object.values(IPC_CHANNELS);
  assert.equal(channels.some((channel) => /delete|erase|purge|wipe|reset/i.test(channel)), false);
  assert.equal(PRELOAD_BRIDGE_METHODS.some((method) => /delete|erase|purge|wipe|reset/i.test(method)), false);

  const settingsPage = await readFile(path.join(appRoot, 'src', 'desktop', 'renderer', 'pages', 'SettingsPage.tsx'), 'utf8');
  assert.equal(/delete all data|clear all data|remove all data|wipe/i.test(settingsPage), false);
  assert.match(settingsPage, /SETTINGS_DATA_RETENTION_COPY/, 'Settings shows the retention copy instead');

  const protocol = await readFile(path.join(appRoot, 'src', 'desktop', 'shared', 'protocol.ts'), 'utf8');
  assert.equal(/delete|purge|wipe|erase/i.test(protocol), false);
});

test('an upgrade or reinstall replaces the install tree only, never the data directory', () => {
  const localAppData = 'C:\\Users\\Example\\AppData\\Local';
  const installDirectory = path.join(localAppData, SQUIRREL_PACKAGE_ID);
  const dataDirectory = path.join(localAppData, DATA_DIRECTORY_NAME);
  // Squirrel replaces %LOCALAPPDATA%\ai_usage_hub across versions.
  assert.equal(isOutsideInstallTree({ dataDirectory, installDirectory }), true);
  assert.equal(path.dirname(dataDirectory), path.dirname(installDirectory));
  // And if a future build ever pointed the data directory inside the install
  // tree, the guard would fail rather than silently accept it.
  assert.equal(
    isOutsideInstallTree({ dataDirectory: path.join(installDirectory, 'data'), installDirectory }),
    false,
  );
});
