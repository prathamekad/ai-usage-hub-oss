import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  executeSquirrelShortcut,
  runSquirrelMaintenance,
  squirrelShortcutRequest,
  type SquirrelShortcutExecutor,
} from '../src/desktop/squirrel-shortcuts.ts';
import type { SquirrelMaintenanceEvent } from '../src/desktop/squirrel-lifecycle.ts';

const execPath = 'C:\\Users\\test\\AppData\\Local\\ai_usage_hub\\app-0.1.0\\AI Usage Hub.exe';
const events: SquirrelMaintenanceEvent[] = ['--squirrel-install', '--squirrel-updated', '--squirrel-uninstall'];

for (const event of events) {
  test(`${event} requests exactly the intended shortcut operation and waits before exit`, async () => {
    const exits: number[] = [];
    const requests: unknown[] = [];
    let complete: (() => void) | undefined;
    const pending = runSquirrelMaintenance({
      event, execPath, exit: (code) => exits.push(code),
      runShortcut: (request) => {
        requests.push(request);
        return new Promise<void>((resolve) => { complete = resolve; });
      },
    });
    assert.deepEqual(exits, [], 'no early quit while Update.exe owns files/logs');
    assert.deepEqual(requests, [{
      updater: 'C:\\Users\\test\\AppData\\Local\\ai_usage_hub\\Update.exe',
      args: [event === '--squirrel-uninstall' ? '--removeShortcut' : '--createShortcut', 'AI Usage Hub.exe', '--shortcut-locations=StartMenu'],
    }]);
    complete?.();
    await pending;
    assert.deepEqual(exits, [0]);
  });
}

test('obsolete exits without spawning or mutating shortcuts', async () => {
  const exits: number[] = [];
  await runSquirrelMaintenance({ event: '--squirrel-obsolete', execPath, exit: (code) => exits.push(code), runShortcut: async () => assert.fail('obsolete must not spawn') });
  assert.deepEqual(exits, [0]);
});

test('shortcut failure exits once with nonzero status and a value-free diagnostic', async () => {
  const exits: number[] = [];
  const lines: string[] = [];
  await runSquirrelMaintenance({
    event: '--squirrel-uninstall', execPath, exit: (code) => exits.push(code), log: (line) => lines.push(line),
    runShortcut: async () => { throw new Error('private path / credential must not escape'); },
  });
  assert.deepEqual(exits, [1]);
  assert.equal(lines.length, 2);
  assert.equal(lines.some((line) => /private|credential|AppData|usage\.db/.test(line)), false);
  assert.match(lines[1] ?? '', /shortcut operation failed/);
});

test('synchronous subprocess failures also fail closed', async () => {
  const exits: number[] = [];
  await runSquirrelMaintenance({ event: '--squirrel-install', execPath, exit: (code) => exits.push(code), runShortcut: () => { throw new Error('spawn failed'); } });
  assert.deepEqual(exits, [1]);
});

test('non-install/portable paths fail closed without spawning', async () => {
  for (const invalid of ['AI Usage Hub.exe', 'C:\\portable\\AI Usage Hub.exe', execPath.replace('ai_usage_hub', 'ai-usage-hub'), execPath.replace('AI Usage Hub.exe', 'other.exe'), execPath.replace('app-0.1.0', 'data')]) {
    const exits: number[] = [];
    await runSquirrelMaintenance({ event: '--squirrel-uninstall', execPath: invalid, exit: (code) => exits.push(code), runShortcut: async () => assert.fail('invalid path must not spawn') });
    assert.deepEqual(exits, [1], invalid);
  }
});

test('the updater command is fixed, shell-free, bounded and joined through its callback', async () => {
  let finish: ((error: Error | null) => void) | undefined;
  const request = squirrelShortcutRequest('--squirrel-install', execPath);
  assert.ok(request);
  const executor: SquirrelShortcutExecutor = (file, args, options, callback) => {
    assert.equal(file, request.updater);
    assert.deepEqual(args, request.args);
    assert.deepEqual(options, {
      cwd: path.win32.dirname(request.updater), windowsHide: true, shell: false,
      timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    });
    finish = callback;
  };
  let settled = false;
  const pending = executeSquirrelShortcut(request, executor).then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  finish?.(null);
  await pending;
  assert.equal(settled, true);
});

for (const failure of ['ENOENT', 'nonzero exit', 'timeout', 'signal', 'maxBuffer']) {
  test(`updater ${failure} rejects without retaining child diagnostics`, async () => {
    const request = squirrelShortcutRequest('--squirrel-uninstall', execPath);
    assert.ok(request);
    await assert.rejects(executeSquirrelShortcut(request, (_file, _args, _options, callback) => callback(new Error(`private ${failure}`))), /^Error: Squirrel shortcut operation failed\.$/);
  });
}

test('an executor throwing before its callback rejects deterministically', async () => {
  const request = squirrelShortcutRequest('--squirrel-install', execPath);
  assert.ok(request);
  await assert.rejects(executeSquirrelShortcut(request, () => { throw new Error('private exception'); }), /^Error: Squirrel shortcut operation failed\.$/);
});

test('real spawn failure fails closed without a live child', async () => {
  await assert.rejects(executeSquirrelShortcut({ updater: 'Z:\\nonexistent-d6-updater\\Update.exe', args: [] }), /^Error: Squirrel shortcut operation failed\.$/);
});

for (const [label, script] of [
  ['nonzero exit', 'process.exit(7)'],
  ['timeout', 'setInterval(() => {}, 1000)'],
] as const) {
  test(`real subprocess ${label} is joined before the maintenance process exits`, async () => {
    let childExited = false;
    let childClosed = false;
    const exits: number[] = [];
    const executor: SquirrelShortcutExecutor = (_file, _args, options, callback) => {
      const child = execFile(process.execPath, ['-e', script], { ...options, cwd: tmpdir() }, (error) => callback(error));
      child.on('exit', () => { childExited = true; });
      child.on('close', () => { childClosed = true; });
    };
    await runSquirrelMaintenance({
      event: '--squirrel-uninstall', execPath,
      runShortcut: (request) => executeSquirrelShortcut(request, executor),
      exit: (code) => {
        assert.equal(childExited, true);
        assert.equal(childClosed, true);
        exits.push(code);
      },
    });
    assert.deepEqual(exits, [1]);
  });
}

test('uninstall does not read or mutate the telemetry directory even with an override', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'aiuh-d6-retention-'));
  const data = path.join(root, 'ai-usage-hub');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(data);
  const files = ['usage.db', 'usage.db-wal', 'usage.db-shm', 'desktop-settings.json', 'desktop-secrets.bin'];
  const hashes = new Map<string, string>();
  const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
  const previous = process.env['AI_USAGE_HUB_DATA'];
  try {
    for (const file of files) {
      await writeFile(path.join(data, file), `synthetic retention sentinel: ${file}`);
      hashes.set(file, hash(await readFile(path.join(data, file))));
    }
    process.env['AI_USAGE_HUB_DATA'] = data;
    await runSquirrelMaintenance({ event: '--squirrel-uninstall', execPath, exit: (code) => assert.equal(code, 0), runShortcut: async (request) => {
      assert.equal(JSON.stringify(request).includes(data), false);
      assert.equal(JSON.stringify(request).includes('ai-usage-hub'), false);
    } });
    for (const file of files) assert.equal(hash(await readFile(path.join(data, file))), hashes.get(file));
  } finally {
    if (previous === undefined) delete process.env['AI_USAGE_HUB_DATA']; else process.env['AI_USAGE_HUB_DATA'] = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('maintenance entry excludes all normal initialization and forcibly exits only after completion', async () => {
  const main = await readFile(new URL('../src/desktop/main.ts', import.meta.url), 'utf8');
  const gate = main.indexOf('if (squirrelEvent === undefined) {');
  assert.ok(gate > main.indexOf('runSquirrelMaintenance({'));
  assert.match(main.slice(0, gate), /exit: \(code\) => app\.exit\(code\)/);
  assert.equal(/app\.quit\(\)/.test(main.slice(0, gate)), false);
  for (const token of ['loadConfig()', 'createDesktopCredentialVault(', 'createDesktopSettingsStore(', 'new ApplicationRuntime(', 'app.whenReady()', "app.on('activate'", "app.on('before-quit'", 'createTray()', 'backgroundRefresh.start()']) {
    assert.ok(main.indexOf(token) > gate, `${token} must be behind the normal-launch gate`);
  }
  const code = (await readFile(new URL('../src/desktop/squirrel-shortcuts.ts', import.meta.url), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const imports = [...code.matchAll(/from ['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.deepEqual(imports.sort(), ['./release-metadata.ts', './squirrel-lifecycle.ts', 'node:child_process', 'node:path']);
  assert.equal(/node:fs|node:sqlite|ApplicationRuntime|BrowserWindow|\bTray\b|scheduler|process\.env|--processStart|--uninstall|detached|unref\(/.test(code), false);
});
