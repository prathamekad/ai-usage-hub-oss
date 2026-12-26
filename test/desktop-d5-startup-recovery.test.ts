/**
 * D5 startup / corrupt-database recovery, focused.
 *
 * The unit tests drive the pure decision module with injected callbacks; the
 * integration tests drive the real ApplicationRuntime against a scratch data
 * directory, because "startup fails safely" has to be proven against the actual
 * SQLite owner and the actual file on disk. Nothing here ever touches the
 * user's real data directory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApplicationRuntime } from '../src/application/runtime.ts';
import { loadConfig } from '../src/config.ts';
import {
  STARTUP_ACTIONS,
  STARTUP_FAILURE_DETAIL,
  STARTUP_FAILURE_LOG_LINE,
  STARTUP_FAILURE_MESSAGE,
  STARTUP_FOLDER_FAILURE_DETAIL,
  STARTUP_FOLDER_FAILURE_MESSAGE,
  attemptRuntimeStartup,
  presentStartupFailure,
  startupActionForResponse,
  startupFailureDialog,
  startupFolderFailureDialog,
} from '../src/desktop/startup-recovery.ts';
import type { StartupDialogPlan } from '../src/desktop/startup-recovery.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const withTempDir = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aiuh-d5-startup-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
};

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Comments describe the contract; only code is scanned for forbidden behaviour. */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** Raw diagnostics a naive failure path would leak into a dialog. */
const RAW_DIAGNOSTICS = [
  'SQLITE_NOTADB',
  'C:\\Users\\Example\\AppData\\Local\\ai-usage-hub\\usage.db',
  '/c/Users/Example/AppData/Local/ai-usage-hub/usage.db',
  'SELECT * FROM usage_observations',
  'at DatabaseSync.prepare (node:internal/sqlite:1:1)',
  'file is not a database',
];

const runtimeFor = (directory: string): ApplicationRuntime =>
  new ApplicationRuntime({
    config: loadConfig(
      { env: {} },
      { dbPath: path.join(directory, 'usage.db'), dataDir: directory, hermesEnabled: false, ccusageEnabled: false },
    ),
  });

test('a successful runtime open reports started and never disposes, retries or recovers', async () => {
  const calls: string[] = [];
  const outcome = await attemptRuntimeStartup({
    openRuntime: () => calls.push('open'),
    disposeRuntime: () => calls.push('dispose'),
    recover: async () => {
      calls.push('recover');
      return 'quit';
    },
  });
  assert.deepEqual(outcome, { status: 'started' });
  assert.deepEqual(calls, ['open'], 'exactly one open attempt, no dispose, no recovery');
});

test('a failed open disposes the runtime before recovery and leaks no supplied diagnostic', async () => {
  const calls: string[] = [];
  let rawError: unknown;
  const outcome = await attemptRuntimeStartup({
    openRuntime: () => {
      calls.push('open');
      rawError = new Error(RAW_DIAGNOSTICS.join('\n'));
      throw rawError;
    },
    disposeRuntime: () => calls.push('dispose'),
    recover: async () => {
      calls.push('recover');
      return 'quit';
    },
  });
  assert.deepEqual(outcome, { status: 'failed', recovery: 'quit' });
  assert.deepEqual(calls, ['open', 'dispose', 'recover'], 'disposed before any dialog can exist');
  assert.equal(rawError instanceof Error, true);

  const rendered = JSON.stringify([startupFailureDialog(), startupFolderFailureDialog()]);
  for (const token of RAW_DIAGNOSTICS) {
    assert.equal(rendered.includes(token), false, `${token} must never appear in a dialog plan`);
  }
  assert.equal(STARTUP_FAILURE_LOG_LINE.includes('SQLITE'), false);
  assert.equal(STARTUP_FAILURE_LOG_LINE, 'AI Usage Hub startup stopped: the local data could not be opened safely.');
});

test('startup recovery dialogs are fixed text and full recovery never sees the failure', async () => {
  const plans: StartupDialogPlan[] = [];
  await presentStartupFailure({
    showDialog: async (plan) => {
      plans.push(plan);
      return 1;
    },
    openDataFolder: async () => true,
    quit: () => undefined,
  });
  assert.equal(plans[0]?.message, STARTUP_FAILURE_MESSAGE);
  assert.equal(plans[0]?.detail, STARTUP_FAILURE_DETAIL);
  assert.equal(plans[0]?.buttons.length, 2);
  const rendered = JSON.stringify(plans);
  for (const token of RAW_DIAGNOSTICS) {
    assert.equal(rendered.includes(token), false);
  }

  const source = stripComments(await readFile(path.join(appRoot, 'src', 'desktop', 'startup-recovery.ts'), 'utf8'));
  assert.equal(/console\./.test(source), false, 'the module logs nothing; main.ts logs the one fixed line');
  assert.equal(/\bstack\b|\berror\.message\b|String\(error\)|\bcatch\s*\(\s*\w+/.test(source), false);
  assert.equal(/node:fs|writeFile|readFile/.test(source), false);
});

test('the failure dialog keeps Quit reachable for every response, and only the folder action defers quitting', async () => {
  const first = startupFailureDialog();
  assert.deepEqual(first.buttons, [STARTUP_ACTIONS.openDataFolder, STARTUP_ACTIONS.quit]);
  assert.equal(first.cancelId, 1, 'cancel is Quit');
  assert.equal(first.defaultId, 0);
  assert.deepEqual(startupFolderFailureDialog().buttons, [STARTUP_ACTIONS.quit]);

  assert.equal(startupActionForResponse(0), 'open-data-folder');
  for (const response of [1, 2, 99, -1]) {
    assert.equal(startupActionForResponse(response), 'quit', `response ${response} must quit`);
  }

  let quits = 0;
  let opens = 0;
  const action = await presentStartupFailure({
    showDialog: async () => 1,
    openDataFolder: async () => {
      opens += 1;
      return true;
    },
    quit: () => {
      quits += 1;
    },
  });
  assert.equal(action, 'quit');
  assert.equal(quits, 1);
  assert.equal(opens, 0, 'a quit response never opens the folder');
});

test('opening the data folder still quits the failed app, and a failed open leads to a Quit-only dialog', async () => {
  // Folder opened successfully: the app still ends, because it cannot run.
  let quits = 0;
  const dialogs: StartupDialogPlan[] = [];
  const opened = await presentStartupFailure({
    showDialog: async (plan) => {
      dialogs.push(plan);
      return 0;
    },
    openDataFolder: async () => true,
    quit: () => {
      quits += 1;
    },
  });
  assert.equal(opened, 'quit');
  assert.equal(dialogs.length, 1, 'no second dialog when the folder opened');
  assert.equal(quits, 1);

  // Folder could not be opened (false, or a rejected open): Quit-only fallback.
  for (const failingOpen of [async () => false, async () => Promise.reject(new Error('shell unavailable'))]) {
    quits = 0;
    const fallbackDialogs: StartupDialogPlan[] = [];
    const fallback = await presentStartupFailure({
      showDialog: async (plan) => {
        fallbackDialogs.push(plan);
        return 0;
      },
      openDataFolder: failingOpen,
      quit: () => {
        quits += 1;
      },
    });
    assert.equal(fallback, 'quit');
    assert.equal(fallbackDialogs.length, 2);
    assert.deepEqual(fallbackDialogs[1]?.buttons, [STARTUP_ACTIONS.quit]);
    assert.equal(fallbackDialogs[1]?.message, STARTUP_FOLDER_FAILURE_MESSAGE);
    assert.equal(fallbackDialogs[1]?.detail, STARTUP_FOLDER_FAILURE_DETAIL);
    assert.equal(fallbackDialogs[1]?.defaultId, 0);
    assert.equal(fallbackDialogs[1]?.cancelId, 0);
    assert.equal(quits, 1, 'Quit runs exactly once');
  }
});

test('the startup recovery path has no delete, rename, truncate or replace step', async () => {
  const recovery = stripComments(await readFile(path.join(appRoot, 'src', 'desktop', 'startup-recovery.ts'), 'utf8'));
  assert.equal(
    /\bunlink\b|\brmSync\b|\brmdir\b|\btruncate\b|\brename\b|\bcopyFile\b|\bwriteFile\b|\bcreateWriteStream\b/i.test(recovery),
    false,
  );
  const main = await readFile(path.join(appRoot, 'src', 'desktop', 'main.ts'), 'utf8');
  assert.equal(/\bunlink(Sync)?\b|\brmSync\b|\btruncate\b/i.test(main), false);
  assert.match(main, /usage\.db is never\s*\n?\s*\*\s*deleted, renamed, truncated or replaced/);
});

test('main.ts starts no window, scheduler or tray when startup fails', async () => {
  const main = await readFile(path.join(appRoot, 'src', 'desktop', 'main.ts'), 'utf8');
  const startup = main.indexOf('const startup = await attemptRuntimeStartup(');
  const failCheck = main.indexOf("if (startup.status !== 'started')");
  const attach = main.indexOf('attachWindow();', failCheck);
  const scheduler = main.indexOf('backgroundRefresh.start()', failCheck);
  const tray = main.indexOf('createTray();', failCheck);
  assert.equal(startup > 0 && failCheck > startup, true, 'the outcome is checked right after the attempt');
  assert.equal(attach > failCheck && scheduler > attach && tray > scheduler, true);
  assert.equal(main.indexOf('startDesktopRuntime(') > 0, true);
  assert.equal(main.split('startDesktopRuntime(').length - 1, 1, 'one runtime owner, constructed once');
  assert.equal(main.split('new ApplicationRuntime(').length - 1, 1);
});

test('a corrupt non-SQLite usage.db fails startup safely and stays byte-identical', async () => {
  await withTempDir(async (dir) => {
    const dbFile = path.join(dir, 'usage.db');
    const corrupt = Buffer.concat([
      Buffer.from('D5 CORRUPT DATABASE - NOT SQLITE\n'),
      Buffer.alloc(4096, 0x7f),
    ]);
    await writeFile(dbFile, corrupt);

    const before = await readFile(dbFile);
    const beforeHash = sha256(before);
    const entriesBefore = (await readdir(dir)).sort();
    assert.deepEqual(entriesBefore, ['usage.db'], 'the scratch directory starts with the corrupt file only');

    const runtime = runtimeFor(dir);
    const outcome = await attemptRuntimeStartup({
      openRuntime: () => runtime.open(),
      disposeRuntime: () => runtime.close(),
      recover: async () => 'quit',
    });
    assert.deepEqual(outcome, { status: 'failed', recovery: 'quit' });

    const after = await readFile(dbFile);
    assert.equal(sha256(after), beforeHash, 'the corrupt file is byte-identical after the attempt');
    assert.deepEqual(after, before);
    assert.deepEqual(
      (await readdir(dir)).sort(),
      entriesBefore,
      'no replacement database, WAL, SHM or journal file may appear',
    );

    // The failed runtime is closed, so nothing can read a dashboard or collect.
    assert.throws(() => runtime.open(), /runtime is closed/);
    assert.throws(() => runtime.getSnapshot(), /runtime is closed/);
    await assert.rejects(() => runtime.refreshNow(), /runtime is closed/);
  });
});

test('a fresh scratch data directory starts normally and the runtime stays the single SQLite owner', async () => {
  await withTempDir(async (dir) => {
    const runtime = runtimeFor(dir);
    const outcome = await attemptRuntimeStartup({
      openRuntime: () => runtime.open(),
      disposeRuntime: () => runtime.close(),
      recover: async () => 'quit',
    });
    assert.deepEqual(outcome, { status: 'started' });
    const snapshot = runtime.getSnapshot();
    assert.equal('localUsage' in snapshot, true);
    assert.equal('providerUsage' in snapshot, true);
    runtime.close();
    assert.throws(() => runtime.open(), /runtime is closed/, 'a closed runtime is one-shot, never reused');
    assert.deepEqual((await readdir(dir)).sort().includes('usage.db'), true);
  });
});
