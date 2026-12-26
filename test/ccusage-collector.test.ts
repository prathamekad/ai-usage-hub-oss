import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CcusageHistoryCollector } from '../src/collectors/ccusage/collector.ts';
import { resolveHermesHomes } from '../src/collectors/hermes/discovery.ts';
import { readFixture, scriptedRunner, versionOutput } from './helpers/fixtures.ts';

// The locator only accepts an explicit path that exists on disk; the runner
// itself is scripted, so an empty file is a perfectly good stand-in.
const fakeDir = mkdtempSync(path.join(tmpdir(), 'aiuh-ccusage-'));
const CCUSAGE = path.join(fakeDir, process.platform === 'win32' ? 'ccusage.exe' : 'ccusage');
writeFileSync(CCUSAGE, '');
process.on('exit', () => rmSync(fakeDir, { recursive: true, force: true }));

const collector = (options: ConstructorParameters<typeof CcusageHistoryCollector>[0] = {}) =>
  new CcusageHistoryCollector({ executablePath: CCUSAGE, offline: true, timeoutMs: 5_000, ...options });

const detectionReport = (agents: readonly string[]): string =>
  JSON.stringify({ daily: [{ agent: 'all', date: '2026-09-24', metadata: { agents } }] });

test('a missing executable is unavailable, not empty', async () => {
  const { run } = scriptedRunner([], { defaultResult: { exitCode: null, errorCode: 'ENOENT' } });
  const result = await collector().collect({ runCommand: run });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.data.length, 0);
  assert.ok(
    result.diagnostics.some((entry) => entry.code === 'ccusage_validation_failed' || entry.code === 'ccusage_not_found'),
  );
});

test('a binary that fails validation is rejected and reported', async () => {
  const { run } = scriptedRunner([{ match: ['--version'], result: { exitCode: 2, stderr: 'boom' } }]);
  const result = await collector().collect({ runCommand: run });
  assert.equal(result.status, 'unavailable');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ccusage_candidate_rejected'));
});

test('no detected agents means no focused reports are run', async () => {
  const { run, calls } = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['daily', '--json'], result: { stdout: '{"daily":[]}' } },
  ]);
  const result = await collector().collect({ runCommand: run });
  assert.equal(result.status, 'empty');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ccusage_detection_empty'));
  assert.equal(calls.filter((call) => call.join(' ').includes('codex')).length, 0);
});

test('detected agents produce both grains and receive the configured time zone', async () => {
  const scripts = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['daily', '--json'], result: { stdout: detectionReport(['hermes']) } },
    { match: ['hermes', 'session'], result: { stdout: readFixture('ccusage/hermes-session.json') } },
    { match: ['hermes', 'daily'], result: { stdout: readFixture('ccusage/claude-daily.json') } },
  ]);

  const result = await collector().collect({ runCommand: scripts.run, timeZone: 'Asia/Kolkata' });

  assert.equal(result.status, 'ok');
  assert.ok(result.data.length > 0);
  assert.ok(result.data.every((record) => record.agent === 'hermes'));
  assert.deepEqual(
    [...new Set(result.data.map((record) => record.grain))].sort(),
    ['daily', 'session'],
  );

  const focusedCalls = scripts.calls.filter((call) => call.includes('hermes'));
  assert.equal(focusedCalls.length, 2, 'one daily and one session report');
  assert.ok(focusedCalls.every((call) => call.includes('--timezone') && call.includes('Asia/Kolkata')));
  assert.ok(focusedCalls.every((call) => call.includes('--json')));
});

test('a failing per-agent report marks the collection partial and redacts stderr', async () => {
  const scripts = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['daily', '--json'], result: { stdout: detectionReport(['claude']) } },
    { match: ['claude', 'daily'], result: { stdout: readFixture('ccusage/claude-daily.json') } },
    { match: ['claude', 'session'], result: { exitCode: 3, stderr: 'Error: token sk-ant-EXAMPLE-SECRET leaked' } },
  ]);
  const result = await collector().collect({ runCommand: scripts.run });
  assert.equal(result.status, 'partial');
  const failed = result.diagnostics.find((entry) => entry.code === 'ccusage_report_failed');
  assert.ok(failed);
  assert.equal(failed.message.includes('sk-ant-EXAMPLE-SECRET'), false, 'credentials in stderr must be redacted');
});

test('collector diagnostics redact unlabeled credential shapes from stderr (P2-4)', async () => {
  const unlabeled = ['AKI', 'A', '0'.repeat(16)].join('');
  const scripts = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['daily', '--json'], result: { stdout: detectionReport(['claude']) } },
    { match: ['claude', 'daily'], result: { stdout: readFixture('ccusage/claude-daily.json') } },
    { match: ['claude', 'session'], result: { exitCode: 3, stderr: `report failed ${unlabeled} while reading` } },
  ]);
  const result = await collector().collect({ runCommand: scripts.run });
  const failed = result.diagnostics.find((entry) => entry.code === 'ccusage_report_failed');
  assert.ok(failed);
  assert.equal(failed.message.includes(unlabeled), false, 'unlabeled AWS-shaped values must not reach collector diagnostics');
  assert.match(failed.message, /report failed/);
  assert.match(failed.message, /while reading/);
});

test('unparseable output is an error with a diagnostic, never an empty success', async () => {
  const scripts = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['daily', '--json'], result: { stdout: detectionReport(['claude']) } },
    { match: ['claude', 'daily'], result: { stdout: 'total garbage' } },
    { match: ['claude', 'session'], result: { stdout: '{"sessions":[]}' } },
  ]);
  const result = await collector().collect({ runCommand: scripts.run });
  assert.notEqual(result.status, 'empty', 'a parse failure must not be reported as an empty success');
  assert.ok(['partial', 'error'].includes(result.status));
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ccusage_parse_failed'));
});

test('a time-out on one report is reported and does not abort the run', async () => {
  const scripts = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['daily', '--json'], result: { stdout: detectionReport(['claude']) } },
    { match: ['claude', 'daily'], result: { stdout: readFixture('ccusage/claude-daily.json') } },
    { match: ['claude', 'session'], result: { exitCode: null, timedOut: true } },
  ]);
  const result = await collector().collect({ runCommand: scripts.run });
  assert.equal(result.status, 'partial');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ccusage_timeout'));
});

test('the child process inherits the environment plus a HERMES_HOME covering discovered installs', async () => {
  const scripts = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['daily', '--json'], result: { stdout: '{"daily":[]}' } },
  ]);
  const observed: NodeJS.ProcessEnv[] = [];
  const spy = async (...args: Parameters<typeof scripts.run>) => {
    observed.push(args[2]?.env ?? {});
    return scripts.run(...args);
  };
  await collector().collect({ runCommand: spy as never });

  assert.ok(observed.length > 0);
  const homes = resolveHermesHomes();
  const pathValue = (e: NodeJS.ProcessEnv): string | undefined =>
    Object.entries(e).find(([k]) => k.toLowerCase() === 'path')?.[1];
  const expectedPath = pathValue(process.env);
  for (const env of observed) {
    assert.equal(pathValue(env), expectedPath, 'the ambient environment is preserved for the child process');
    if (homes.length > 0) {
      assert.ok(env['HERMES_HOME'] !== undefined, 'discovered Hermes installs are exported to ccusage');
      for (const home of homes) {
        assert.ok(env['HERMES_HOME']!.includes(home.directory), `${home.directory} missing from HERMES_HOME`);
      }
    }
  }
});

test('the detection fallback sweeps all supported agents when the unified report fails', async () => {
  const scripts = scriptedRunner(
    [
      { match: ['--version'], result: { stdout: versionOutput } },
      { match: ['daily', '--json'], result: { exitCode: 1, stderr: 'unsupported' } },
      { match: ['claude', 'daily'], result: { stdout: readFixture('ccusage/claude-daily.json') } },
    ],
    { defaultResult: { exitCode: 0, stdout: '{"daily":[]}' } },
  );
  const result = await collector().collect({ runCommand: scripts.run });
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ccusage_detection_failed'));
  const swept = scripts.calls.filter((call) => call.includes('daily') && call.includes('--json'));
  assert.ok(swept.length > 10, `expected a full sweep, saw ${swept.length} calls`);
  assert.ok(result.data.length > 0, 'the sweep still collects the agents that do have data');
  assert.ok(
    ['ok', 'partial'].includes(result.status),
    'agents that legitimately have no data are not failures',
  );
});

test('an explicitly configured agent list skips detection and unknown names', async () => {
  const scripts = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['claude', 'daily'], result: { stdout: readFixture('ccusage/claude-daily.json') } },
    { match: ['claude', 'session'], result: { stdout: '{"sessions":[]}' } },
  ]);
  const result = await collector({ agents: ['claude', 'not-a-real-agent'] }).collect({ runCommand: scripts.run });
  assert.equal(result.status, 'ok');
  assert.ok(result.data.length > 0);
  assert.equal(
    scripts.calls.some((call) => call.join(' ').includes('not-a-real-agent')),
    false,
    'unknown agent names are dropped rather than passed to ccusage',
  );
});

test('truncated stdout fails closed with a dedicated diagnostic', async () => {
  const scripts = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['daily', '--json'], result: { stdout: detectionReport(['claude']) } },
    { match: ['claude', 'daily'], result: { stdout: '{"daily":[', truncated: true } },
    { match: ['claude', 'session'], result: { stdout: '{"sessions":[]}' } },
  ]);
  const result = await collector().collect({ runCommand: scripts.run });
  assert.equal(result.status, 'partial');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ccusage_truncated'));
  assert.equal(result.diagnostics.some((entry) => entry.code === 'ccusage_parse_failed'), false);
});

test('validated ccusage upstream version is exposed for source provenance', async () => {
  const scripts = scriptedRunner([
    { match: ['--version'], result: { stdout: versionOutput } },
    { match: ['daily', '--json'], result: { stdout: '{"daily":[]}' } },
  ]);
  const subject = collector();
  await subject.collect({ runCommand: scripts.run });
  assert.equal(subject.upstreamVersion, '20.0.24');
});
