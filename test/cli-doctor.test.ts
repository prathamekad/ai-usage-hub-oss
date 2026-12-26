import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDoctor, webUnsupportedReason } from '../src/cli/doctor.ts';
import { openDatabase } from '../src/storage/db.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = path.join(root, 'src', 'cli', 'index.ts');

/**
 * A home, data directory and environment that share nothing with the real user.
 * The environment is built from scratch so API keys and tool-home overrides on
 * the developer's machine cannot leak into a run.
 */
const sandbox = async (t: TestContext) => {
  const base = await mkdtemp(path.join(tmpdir(), 'aiuh-cli-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const dataDir = path.join(base, 'data');
  await mkdir(home);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    SystemRoot: process.env['SystemRoot'],
    TMP: base,
    TEMP: base,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    AI_USAGE_HUB_DATA: dataDir,
  };
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [entry, ...args], { cwd: base, env, encoding: 'utf8', timeout: 60_000 });
  return { base, home, dataDir, env, cli };
};

test('help lists every command, with or without the flag', async (t) => {
  const { cli } = await sandbox(t);
  for (const args of [[], ['--help'], ['-h'], ['help']]) {
    const result = cli(...args);
    assert.equal(result.status, 0, result.stderr);
    for (const command of ['collect', 'summary', 'web', 'doctor']) assert.match(result.stdout, new RegExp(`  ${command} `));
  }
});

test('--help after a command prints help without running it', async (t) => {
  const { cli, dataDir } = await sandbox(t);
  const result = cli('collect', '--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ai-usage-hub - /);
  assert.equal(existsSync(dataDir), false);
});

test('--version matches package.json', async (t) => {
  const { cli } = await sandbox(t);
  const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as { version: string };
  const result = cli('--version');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), version);
});

test('unknown commands and options fail', async (t) => {
  const { cli } = await sandbox(t);
  const command = cli('frobnicate');
  assert.equal(command.status, 1);
  assert.match(command.stderr, /Unknown command: frobnicate/);

  const option = cli('doctor', '--bogus');
  assert.equal(option.status, 1);
  assert.match(option.stderr, /--bogus/);

  const webOption = cli('web', '--port');
  assert.equal(webOption.status, 1);
  assert.match(webOption.stderr, /web takes no options/);
});

test('doctor --json reports an empty machine and writes nothing', async (t) => {
  const { cli, dataDir } = await sandbox(t);
  const result = cli('doctor', '--json');
  assert.equal(result.status, 0, result.stderr);

  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.dataDir, dataDir);
  assert.equal(report.dbPath, path.join(dataDir, 'usage.db'));
  assert.deepEqual(report.tools.filter((tool: { detected: boolean }) => tool.detected), []);
  assert.equal(existsSync(dataDir), false, 'doctor must not create the data directory');
});

test('doctor detects a tool directory without reading its files', async (t) => {
  const { cli, home } = await sandbox(t);
  await mkdir(path.join(home, '.claude'));
  await writeFile(path.join(home, '.claude', '.credentials.json'), 'SENTINEL-SECRET', 'utf8');

  for (const args of [['doctor'], ['doctor', '--json']]) {
    const result = cli(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /SENTINEL-SECRET/);
  }
  const claude = JSON.parse(cli('doctor', '--json').stdout).tools.find((tool: { id: string }) => tool.id === 'claude-code');
  assert.deepEqual(claude, { id: 'claude-code', name: 'Claude Code', detected: true, path: path.join(home, '.claude') });
});

test('doctor --data-dir overrides the environment', async (t) => {
  const { cli, base } = await sandbox(t);
  const other = path.join(base, 'other');
  const report = JSON.parse(cli('doctor', '--json', '--data-dir', other).stdout);
  assert.equal(report.dbPath, path.join(other, 'usage.db'));
});

test('doctor fails when the database cannot be created', async (t) => {
  const { cli, base } = await sandbox(t);
  const file = path.join(base, 'not-a-directory');
  await writeFile(file, '', 'utf8');

  const result = cli('doctor', '--json', '--data-dir', path.join(file, 'data'));
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.checks.find((check: { id: string }) => check.id === 'database').status, 'fail');
});

test('doctor rejects a Node version below 24', async (t) => {
  const { env, home } = await sandbox(t);
  const report = await runDoctor({ packageRoot: root, env, home, nodeVersion: '22.11.0' });
  assert.equal(report.ok, false);
  assert.equal(report.checks.find((check) => check.id === 'node')?.status, 'fail');
});

test('the web dashboard is gated to Windows x64', () => {
  assert.equal(webUnsupportedReason('win32', 'x64'), undefined);
  for (const [platform, arch] of [['linux', 'x64'], ['darwin', 'arm64'], ['win32', 'arm64']] as const) {
    assert.match(webUnsupportedReason(platform, arch) ?? '', /Windows x64 only/);
  }
});

test('collect and summary delegate to the existing entrypoints', async (t) => {
  const { cli, base } = await sandbox(t);
  // An invalid flag proves collect.ts received the arguments without starting a collection.
  const collect = cli('collect', '--bogus');
  assert.equal(collect.status, 1);
  assert.match(collect.stderr, /Unknown option: --bogus/);

  const dbPath = path.join(base, 'usage.db');
  openDatabase({ file: dbPath }).close();
  const summary = cli('summary', '--db', dbPath, '--json');
  assert.equal(summary.status, 0, summary.stderr);
  assert.deepEqual(JSON.parse(summary.stdout).billing, []);
});
