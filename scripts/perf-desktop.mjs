/**
 * D5 production performance gates. Every timed result is two-dimensional:
 * the required operation must complete successfully and its elapsed time must
 * remain within budget. A fast skip, missing artifact, launch failure or absent
 * renderer milestone is always a failure.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectBuildArtifacts } from '../src/desktop/build-artifacts.ts';
import { packagedAppPaths } from '../src/desktop/packaged-artifact.ts';
import { evaluatePackagedLaunch, formatRequiredMeasurement } from '../src/desktop/performance-gate.ts';
import { releaseMetadata } from '../src/desktop/release-metadata.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(appRoot);

const BUDGETS = {
  snapshotMs: 2_000,
  launchMs: 60_000,
  packageSeconds: 900,
  makeSeconds: 900,
  maxInstallerBytes: 500 * 1_000_000,
};

const skipBuild = process.argv.includes('--skip-build');
const results = [];
const failures = [];
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const measure = async (name, budgetMs, run) => {
  const startedAt = Date.now();
  let operation;
  try {
    operation = await run();
  } catch {
    operation = { ok: false, failure: 'required operation threw before completion' };
  }
  const elapsedMs = Date.now() - startedAt;
  const measurement = formatRequiredMeasurement({ name, elapsedMs, budgetMs, operation });
  results.push({ name, elapsedMs, budgetMs, operation, ok: measurement.ok });
  console.log(measurement.line);
  if (!measurement.ok) failures.push(operation.ok ? `${name} exceeded its time budget` : `${name}: ${operation.failure}`);
  return measurement;
};

const directorySize = (directory) => {
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    total += entry.isDirectory() ? directorySize(full) : fs.statSync(full).size;
  }
  return total;
};

const megabytes = (bytes) => `${(bytes / 1_000_000).toFixed(1)} MB`;

// ---------------------------------------------------------------- snapshot read
const { openDatabase } = await import('../src/storage/db.ts');
const { ingestRecords } = await import('../src/storage/ingest.ts');
const { loadDashboardSnapshot } = await import('../src/application/dashboard.ts');
const { parseReport } = await import('../src/collectors/ccusage/parse.ts');
const { normalizeReport } = await import('../src/collectors/ccusage/normalize.ts');
const { readFixtureJson } = await import('../test/helpers/fixtures.ts');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aiuh-perf-'));
try {
  const handle = openDatabase({ file: path.join(scratch, 'usage.db') });
  try {
    const fixtures = ['ccusage/unified-daily.json', 'ccusage/codex-daily.json', 'ccusage/claude-daily.json'];
    const agents = ['claude', 'codex', 'hermes', 'bai'];
    for (const fixture of fixtures) {
      for (const agent of agents) {
        const records = normalizeReport(parseReport(readFixtureJson(fixture)), {
          agent,
          recordedAt: '2026-09-28T09:00:00.000Z',
        }).records;
        ingestRecords(handle.db, records);
      }
    }
    const observations = handle.db.prepare('SELECT COUNT(*) AS n FROM usage_observations').get().n;
    await measure('snapshot read', BUDGETS.snapshotMs, async () => {
      const snapshot = loadDashboardSnapshot(handle.db, {}, { now: () => new Date('2026-09-28T09:00:00.000Z') });
      return {
        ok: true,
        detail: `${observations} synthetic observations, ${snapshot.localUsage.byDay.length} day rows`,
      };
    });
  } finally {
    handle.close();
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

// ---------------------------------------------------------------- build duration
const measureWrapper = async (name, script, budgetSeconds) =>
  measure(name, budgetSeconds * 1000, async () => {
    try {
      execFileSync(process.execPath, [path.join('scripts', script)], { stdio: 'inherit', cwd: appRoot });
      return { ok: true, detail: 'wrapper completed and verified its artifacts' };
    } catch {
      return { ok: false, failure: 'build wrapper failed' };
    }
  });

if (skipBuild) {
  console.log('reuse package/make artifacts (--skip-build)');
} else {
  await measureWrapper('package duration', 'package-desktop.mjs', BUDGETS.packageSeconds);
  await measureWrapper('make duration', 'make-desktop.mjs', BUDGETS.makeSeconds);
}

// ---------------------------------------------------------------- artifact inspection and sizes
const outDirectory = path.join(appRoot, 'out');
const artifacts = inspectBuildArtifacts({ outDirectory });
for (const failure of artifacts.failures) console.error(`artifact inspection: ${failure}`);
for (const directory of artifacts.packagedApps) {
  const size = directorySize(directory);
  console.log(`packaged application size: ${size} bytes (${megabytes(size)})`);
}
if (artifacts.installer !== undefined) {
  const size = fs.statSync(artifacts.installer).size;
  console.log(`installer size: ${size} bytes (${megabytes(size)})`);
  if (size > BUDGETS.maxInstallerBytes) failures.push(`installer is ${megabytes(size)}`);
}
if (artifacts.zip !== undefined) console.log(`zip size: ${fs.statSync(artifacts.zip).size} bytes`);

// ---------------------------------------------------------------- packaged launch
const { version } = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
const release = releaseMetadata(version);
const launchPaths = packagedAppPaths({ outDirectory, appName: release.productName });

const requestJson = (port, requestPath) =>
  new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: requestPath, timeout: 1_000 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('DevTools request timed out')));
  });

const waitForRemoteDebugging = async (userData, child, deadline) => {
  const portFile = path.join(userData, 'DevToolsActivePort');
  while (Date.now() < deadline) {
    if (child.hasExited()) return { status: 'child-exited' };
    if (fs.existsSync(portFile)) {
      const [first] = fs.readFileSync(portFile, 'utf8').split('\n');
      const port = Number.parseInt(first, 10);
      if (Number.isFinite(port) && port > 0) {
        try {
          const versionInfo = await requestJson(port, '/json/version');
          if (versionInfo && typeof versionInfo === 'object') return { status: 'ready', port };
        } catch {
          // Port file may precede the HTTP endpoint by a few milliseconds.
        }
      }
    }
    await sleep(100);
  }
  return { status: 'timeout' };
};

const waitForPageTarget = async (port, child, deadline) => {
  while (Date.now() < deadline) {
    if (child.hasExited()) return { status: 'child-exited' };
    try {
      const targets = await requestJson(port, '/json/list');
      if (Array.isArray(targets)) {
        const page = targets.find(
          (target) =>
            target?.type === 'page' &&
            typeof target.url === 'string' &&
            target.url.includes('index.html') &&
            typeof target.webSocketDebuggerUrl === 'string',
        );
        if (page !== undefined) return { status: 'ready', target: { webSocketDebuggerUrl: page.webSocketDebuggerUrl } };
      }
    } catch {
      // Endpoint is up but may not have exposed its page target yet.
    }
    await sleep(100);
  }
  return { status: 'page-timeout' };
};

const probeRendererDocument = (webSocketDebuggerUrl) =>
  new Promise((resolve) => {
    if (typeof WebSocket !== 'function') {
      resolve(undefined);
      return;
    }
    const socket = new WebSocket(webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      socket.close();
      resolve(undefined);
    }, 1_000);
    const finish = (value) => {
      clearTimeout(timer);
      socket.close();
      resolve(value);
    };
    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: {
            expression: '({ readyState: document.readyState, url: document.URL })',
            returnByValue: true,
          },
        }),
      );
    });
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data));
        const value = message?.result?.result?.value;
        if (message?.id === 1 && value && ['interactive', 'complete'].includes(value.readyState) && typeof value.url === 'string') {
          finish(value.url);
        }
      } catch {
        finish(undefined);
      }
    });
    socket.addEventListener('error', () => finish(undefined));
  });

const waitForRendererDocument = async (target, child, deadline) => {
  while (Date.now() < deadline) {
    if (child.hasExited()) return { status: 'child-exited' };
    const documentUrl = await probeRendererDocument(target.webSocketDebuggerUrl);
    if (documentUrl !== undefined) return { status: 'ready', documentUrl };
    await sleep(100);
  }
  return { status: 'timeout' };
};

const cleanLaunch = async (context) => {
  if (context === undefined) return undefined;
  try {
    if (process.platform === 'win32' && context.child.pid !== undefined) {
      try {
        execFileSync('taskkill', ['/PID', String(context.child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        // The child already exited.
      }
    } else {
      context.child.kill('SIGKILL');
    }
    const waitUntil = Date.now() + 15_000;
    while (context.child.exitCode === null && Date.now() < waitUntil) await sleep(100);
    const removeScratch = () => fs.rmSync(context.launchRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    try {
      removeScratch();
    } catch {
      await sleep(2_000);
      removeScratch();
    }
    return undefined;
  } catch {
    return 'packaged launch scratch cleanup failed';
  }
};

const performPackagedLaunch = async () => {
  let context;
  let operation;
  const deadline = Date.now() + BUDGETS.launchMs - 2_000;
  try {
    operation = await evaluatePackagedLaunch({
      paths: {
        appDirectory: launchPaths.appRoot,
        executable: launchPaths.executable,
        asar: launchPaths.asarPath,
      },
      exists: fs.existsSync,
      artifactFailures: artifacts.failures,
      launch: () => {
        const launchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aiuh-launch-'));
        const userData = path.join(launchRoot, 'user-data');
        const data = path.join(launchRoot, 'data');
        fs.mkdirSync(userData, { recursive: true });
        fs.mkdirSync(data, { recursive: true });
        let exited = false;
        let launchFailed = false;
        const child = spawn(
          launchPaths.executable,
          ['--remote-debugging-port=0', `--user-data-dir=${userData}`],
          {
            env: { ...process.env, AI_USAGE_HUB_DATA: data, AI_USAGE_HUB_OFFLINE: '1' },
            stdio: 'ignore',
            detached: false,
          },
        );
        child.once('error', () => {
          launchFailed = true;
          exited = true;
        });
        child.once('exit', () => {
          exited = true;
        });
        const monitor = { hasExited: () => exited, launchFailed: () => launchFailed };
        context = { child, launchRoot, userData, monitor };
        return monitor;
      },
      waitForRemoteDebugging: (child) => waitForRemoteDebugging(context.userData, child, deadline),
      waitForPageTarget: (port, child) => waitForPageTarget(port, child, deadline),
      waitForRendererDocument: (target, child) => waitForRendererDocument(target, child, deadline),
    });
  } finally {
    const cleanupFailure = await cleanLaunch(context);
    if (cleanupFailure !== undefined) operation = { ok: false, failure: cleanupFailure };
  }
  return operation ?? { ok: false, failure: 'packaged launch did not complete' };
};

await measure('packaged launch -> renderer document', BUDGETS.launchMs, performPackagedLaunch);

console.log('');
console.log(`perf:desktop measurements: ${results.length}`);
if (failures.length > 0) {
  console.error(`perf:desktop FAILED: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('perf:desktop passed');