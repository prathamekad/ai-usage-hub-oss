import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluatePackagedLaunch,
  formatRequiredMeasurement,
  type PackagedLaunchDependencies,
} from '../src/desktop/performance-gate.ts';

const paths = {
  appDirectory: 'C:\\out\\AI Usage Hub-win32-x64',
  executable: 'C:\\out\\AI Usage Hub-win32-x64\\AI Usage Hub.exe',
  asar: 'C:\\out\\AI Usage Hub-win32-x64\\resources\\app.asar',
};

const successfulDependencies = (): PackagedLaunchDependencies => ({
  paths,
  exists: () => true,
  artifactFailures: [],
  launch: () => ({ hasExited: () => false, launchFailed: () => false }),
  waitForRemoteDebugging: async () => ({ status: 'ready', port: 9222 }),
  waitForPageTarget: async () => ({ status: 'ready', target: { webSocketDebuggerUrl: 'ws://synthetic' } }),
  waitForRendererDocument: async () => ({ status: 'ready', documentUrl: 'file:///synthetic/index.html' }),
});

test('packaged launch fails when the packaged application directory is absent', async () => {
  const deps = successfulDependencies();
  deps.exists = (candidate) => candidate !== paths.appDirectory;
  const result = await evaluatePackagedLaunch(deps);
  assert.equal(result.ok, false);
  assert.match(result.failure ?? '', /application directory/i);
});

test('packaged launch fails when the packaged executable is absent', async () => {
  const deps = successfulDependencies();
  deps.exists = (candidate) => candidate !== paths.executable;
  const result = await evaluatePackagedLaunch(deps);
  assert.equal(result.ok, false);
  assert.match(result.failure ?? '', /executable/i);
});

test('packaged launch fails when required app.asar is absent', async () => {
  const deps = successfulDependencies();
  deps.exists = (candidate) => candidate !== paths.asar;
  const result = await evaluatePackagedLaunch(deps);
  assert.equal(result.ok, false);
  assert.match(result.failure ?? '', /app\.asar/i);
});

test('packaged launch fails on artifact inspection failures before launch', async () => {
  const deps = successfulDependencies();
  deps.artifactFailures = ['synthetic artifact failure'];
  let launched = false;
  deps.launch = () => {
    launched = true;
    return { hasExited: () => false, launchFailed: () => false };
  };
  const result = await evaluatePackagedLaunch(deps);
  assert.equal(result.ok, false);
  assert.match(result.failure ?? '', /artifact/i);
  assert.equal(launched, false);
});

test('packaged launch fails when the child cannot launch', async () => {
  const deps = successfulDependencies();
  deps.launch = () => {
    throw new Error('synthetic spawn failure');
  };
  const result = await evaluatePackagedLaunch(deps);
  assert.equal(result.ok, false);
  assert.match(result.failure ?? '', /could not launch/i);
  assert.equal((result.failure ?? '').includes('synthetic spawn failure'), false, 'public failure is fixed/value-free');
});

test('packaged launch fails when the child exits before renderer availability', async () => {
  const deps = successfulDependencies();
  deps.waitForRemoteDebugging = async () => ({ status: 'child-exited' });
  const result = await evaluatePackagedLaunch(deps);
  assert.equal(result.ok, false);
  assert.match(result.failure ?? '', /child exited/i);
});

test('packaged launch fails when the remote-debugging endpoint never appears', async () => {
  const deps = successfulDependencies();
  deps.waitForRemoteDebugging = async () => ({ status: 'timeout' });
  const result = await evaluatePackagedLaunch(deps);
  assert.equal(result.ok, false);
  assert.match(result.failure ?? '', /remote-debugging endpoint never appeared/i);
});

test('packaged launch fails when the page target never appears', async () => {
  const deps = successfulDependencies();
  deps.waitForPageTarget = async () => ({ status: 'page-timeout' });
  const result = await evaluatePackagedLaunch(deps);
  assert.equal(result.ok, false);
  assert.match(result.failure ?? '', /page target never appeared/i);
});

test('packaged launch fails when the renderer document never becomes available', async () => {
  const deps = successfulDependencies();
  deps.waitForRendererDocument = async () => ({ status: 'timeout' });
  const result = await evaluatePackagedLaunch(deps);
  assert.equal(result.ok, false);
  assert.match(result.failure ?? '', /renderer document never became available/i);
});

test('measurement prints ok only when the required operation and budget both succeed', async () => {
  const success = await evaluatePackagedLaunch(successfulDependencies());
  assert.equal(success.ok, true);
  assert.match(formatRequiredMeasurement({ name: 'packaged launch', elapsedMs: 10, budgetMs: 100, operation: success }).line, /^ok /);

  const failedFast = formatRequiredMeasurement({
    name: 'packaged launch',
    elapsedMs: 1,
    budgetMs: 100,
    operation: { ok: false, failure: 'renderer document never became available' },
  });
  assert.equal(failedFast.ok, false);
  assert.match(failedFast.line, /^FAIL /);
  assert.equal(failedFast.line.includes('ok'), false);
  assert.equal(failedFast.line.includes('renderer never exposed a debugging target'), false);
});
