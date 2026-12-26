/**
 * D5 Squirrel.Windows lifecycle, focused.
 *
 * A maintenance launch is decided from the command line alone, exits without an
 * application, and has no data-directory behaviour: the tests assert that for
 * every event spelling, and they read the module to prove it cannot reach
 * SQLite, the scheduler, a window or the file system.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SQUIRREL_MAINTENANCE_EVENTS,
  SQUIRREL_NORMAL_LAUNCH_FLAGS,
  isSquirrelMaintenanceLaunch,
  runSquirrelMaintenance,
  squirrelMaintenanceEvent,
} from '../src/desktop/squirrel-lifecycle.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Comments describe the contract; the code is what must hold. */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('every maintenance event classifies as maintenance in both spellings and any casing', () => {
  assert.deepEqual([...SQUIRREL_MAINTENANCE_EVENTS], [
    '--squirrel-install',
    '--squirrel-updated',
    '--squirrel-uninstall',
    '--squirrel-obsolete',
  ]);
  for (const event of SQUIRREL_MAINTENANCE_EVENTS) {
    const spellings = [
      [event],
      [`${event}=0.1.0`],
      [`${event}=1.2.3.4`],
      [event.toUpperCase()],
      [`${event.toUpperCase()}=0.1.0`],
    ];
    for (const argv of spellings) {
      assert.equal(squirrelMaintenanceEvent(['C:\\Apps\\AI Usage Hub\\AI Usage Hub.exe', ...argv]), event);
      assert.equal(isSquirrelMaintenanceLaunch(['C:\\Apps\\AI Usage Hub\\AI Usage Hub.exe', ...argv]), true);
    }
  }
  // The event is found anywhere in the argument list, and reports its own name.
  assert.equal(squirrelMaintenanceEvent(['AI Usage Hub.exe', '--no-sandbox', '--squirrel-obsolete']), '--squirrel-obsolete');
  assert.equal(squirrelMaintenanceEvent(['  --squirrel-updated=0.1.0  ']), '--squirrel-updated');
});

test('first run and ordinary launches stay normal application launches', () => {
  assert.deepEqual([...SQUIRREL_NORMAL_LAUNCH_FLAGS], ['--squirrel-firstrun']);
  for (const argv of [
    ['AI Usage Hub.exe'],
    ['AI Usage Hub.exe', '--squirrel-firstrun'],
    ['AI Usage Hub.exe', '--no-sandbox'],
    // Near misses that must not be read as maintenance.
    ['AI Usage Hub.exe', '--squirrel-installing'],
    ['AI Usage Hub.exe', '--squirrel-uninstaller'],
    ['AI Usage Hub.exe', 'install'],
    ['AI Usage Hub.exe', '--squirrel'],
  ]) {
    assert.equal(isSquirrelMaintenanceLaunch(argv), false, argv.join(' '));
    assert.equal(squirrelMaintenanceEvent(argv), undefined);
  }
});

test('a maintenance launch logs one fixed event line and quits', () => {
  const lines: string[] = [];
  let quits = 0;
  const returned = runSquirrelMaintenance({
    event: '--squirrel-install',
    quit: () => {
      quits += 1;
    },
    log: (line) => lines.push(line),
  });
  assert.equal(returned, undefined);
  assert.equal(quits, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /^AI Usage Hub maintenance launch \(--squirrel-install\); no runtime was created\.$/);
  assert.equal(/usage\.db|AppData|C:\\|token|credential/i.test(lines[0] ?? ''), false);

  // The log is optional and quitting is the only required effect.
  let optionalLogQuits = 0;
  runSquirrelMaintenance({
    event: '--squirrel-uninstall',
    quit: () => {
      optionalLogQuits += 1;
    },
  });
  assert.equal(optionalLogQuits, 1);
});

test('the maintenance helper holds no database, runtime, scheduler or window behaviour', async () => {
  const source = await readFile(path.join(appRoot, 'src', 'desktop', 'squirrel-lifecycle.ts'), 'utf8');
  const code = stripComments(source);
  assert.equal(/^\s*import\s/m.test(code), false, 'the helper imports nothing at all');
  assert.equal(/\brequire\(/.test(code), false);
  assert.equal(
    /DatabaseSync|openDatabase|ApplicationRuntime|startDesktopRuntime|BackgroundRefreshController|scheduler|Tray|BrowserWindow|createMainWindow|shell\.|node:fs|node:child_process|spawn|execFile/.test(
      code,
    ),
    false,
  );
  assert.equal(/setTimeout|setInterval|Date\.now|process\.env/.test(code), false);
  assert.equal(/\bwriteFile\b|\breadFile\b|\bmkdir\b/.test(code), false);
});

test('no uninstall path deletes, renames or truncates the data directory', async () => {
  const helper = stripComments(await readFile(path.join(appRoot, 'src', 'desktop', 'squirrel-lifecycle.ts'), 'utf8'));
  assert.equal(
    /\bunlink\b|\brmSync\b|\brm\b|\brmdir\b|\btruncate\b|\brename\b|\bcopyFile\b|\bwriteFile\b|\bcreateWriteStream\b/i.test(helper),
    false,
  );
  assert.equal(/--createShortcut|--removeShortcut|Update\.exe/.test(helper), false);

  const forge = await readFile(path.join(appRoot, 'forge.config.ts'), 'utf8');
  assert.equal(/uninstall/i.test(forge), false, 'the Forge config has no uninstall hook');
  assert.equal(/delete/i.test(forge), false, 'the Forge config deletes nothing');
  assert.equal(forge.includes('deleteAppDataOnUninstall'), false);

  const main = await readFile(path.join(appRoot, 'src', 'desktop', 'main.ts'), 'utf8');
  assert.equal(/--squirrel-uninstall|--createShortcut|--removeShortcut/.test(main), false);
});

test('main.ts decides maintenance before the runtime exists and re-checks before starting', async () => {
  const main = await readFile(path.join(appRoot, 'src', 'desktop', 'main.ts'), 'utf8');
  const decision = main.indexOf('const squirrelEvent = squirrelMaintenanceEvent(process.argv)');
  const handler = main.indexOf('runSquirrelMaintenance({');
  const configRead = main.indexOf('const config = loadConfig()');
  const runtimeConstruction = main.indexOf('new ApplicationRuntime(');
  const recheck = main.indexOf('const started = isSquirrelMaintenanceLaunch(process.argv)');
  const startCall = main.indexOf('startDesktopRuntime(');
  for (const [index, label] of [
    [decision, 'decision'],
    [handler, 'handler'],
    [configRead, 'config'],
    [runtimeConstruction, 'runtime'],
    [recheck, 'recheck'],
    [startCall, 'start'],
  ] as const) {
    assert.equal(index > 0, true, `${label} must exist in main.ts`);
  }
  assert.equal(decision < handler && handler < configRead && configRead < runtimeConstruction, true);
  assert.equal(recheck < startCall, true, 'the start branch re-checks the same decision');
  assert.match(main, /exit: \(code\) => app\.exit\(code\)/);
  assert.ok(main.indexOf('if (squirrelEvent === undefined) {') < configRead);
});

test('the maintenance decision is a pure, repeatable command-line inspection', () => {
  const argv = Object.freeze(['AI Usage Hub.exe', '--squirrel-updated=0.1.0']) as readonly string[];
  const snapshot = [...argv];
  const first = squirrelMaintenanceEvent(argv);
  const second = squirrelMaintenanceEvent(argv);
  assert.equal(first, '--squirrel-updated');
  assert.equal(second, first);
  assert.deepEqual([...argv], snapshot, 'the command line is never mutated');
});
