import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RELEASE_SIGNING_ERROR,
  ReleaseSigningError,
  buildReleaseSignerInvocation,
  executeReleaseSignerInvocation,
} from '../src/desktop/release-signing.ts';
import { SIGNING_ENV_KEYS, resolveSigningConfiguration } from '../src/desktop/signing.ts';
import { startWindowsPowerShellSigner } from '../scripts/windows-signing-process.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const harness = path.join(appRoot, 'test', 'helpers', 'signing-helper-harness.ps1');
const fixedError = `${RELEASE_SIGNING_ERROR}\r\n`;
const A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const C = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const unrelated = 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';

type Scenario =
  | 'normal-signing-failure'
  | 'partial-import'
  | 'first-cleanup-fails'
  | 'multiple-cleanup-failures'
  | 'cleanup-presence-probe-fails'
  | 'pre-existing'
  | 'no-import'
  | 'stdin-round-trip';

interface HarnessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly publicError?: unknown;
  readonly publicArgs: readonly string[];
  readonly publicEnvironment: Readonly<Record<string, string>>;
  readonly events: readonly string[];
  readonly finalStore: readonly string[];
}

const runHarness = async (scenario: Scenario, secret: string): Promise<HarnessResult> => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'aiuh-signing-helper-'));
  const logPath = path.join(temporaryDirectory, 'events.json');
  const digest = createHash('sha256').update(Buffer.from(secret, 'utf8')).digest('hex');
  const configuration = resolveSigningConfiguration({
    [SIGNING_ENV_KEYS.certificateFile]: 'C:\\synthetic\\fixture.pfx',
    [SIGNING_ENV_KEYS.certificatePassword]: secret,
  });
  assert.equal(configuration.status, 'configured');
  if (configuration.status !== 'configured') throw new Error('synthetic configuration did not resolve');
  const invocation = buildReleaseSignerInvocation({
    configuration,
    helperScript: harness,
    signToolPath: 'C:\\synthetic\\signtool.exe',
    targetFile: 'C:\\synthetic\\AI Usage Hub.exe',
  });
  let childEnvironment: Record<string, string> = {};
  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  let publicError: unknown;
  let publicArgs: readonly string[] = [];

  try {
    await executeReleaseSignerInvocation({
      invocation,
      start: (publicInvocation) => {
        publicArgs = [
          ...publicInvocation.args,
          '-Scenario',
          scenario,
          '-LogPath',
          logPath,
          '-ExpectedDigest',
          digest,
          '-ExpectedByteLength',
          String(Buffer.byteLength(secret, 'utf8')),
        ];
        return startWindowsPowerShellSigner({
          publicInvocation: { ...publicInvocation, args: publicArgs },
          cwd: appRoot,
          sourceEnvironment: process.env,
          spawnProcess: (command, args, options) => {
            childEnvironment = Object.fromEntries(
              Object.entries(options.env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined),
            );
            const child = spawn(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => {
              stdout += chunk;
            });
            child.stderr.on('data', (chunk: string) => {
              stderr += chunk;
            });
            child.once('exit', (code) => {
              exitCode = code;
            });
            return child;
          },
        });
      },
    });
  } catch (error) {
    publicError = error;
  }

  try {
    const payload = JSON.parse(await readFile(logPath, 'utf8')) as {
      events: string[];
      finalStore: string[];
    };
    return {
      code: exitCode,
      stdout,
      stderr,
      ...(publicError === undefined ? {} : { publicError }),
      publicArgs,
      publicEnvironment: childEnvironment,
      events: payload.events,
      finalStore: payload.finalStore,
    };
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
};

const assertSanitizedFailure = (result: HarnessResult, secret: string): void => {
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, fixedError);
  assert.equal(result.publicError instanceof ReleaseSigningError, true);
  assert.equal((result.publicError as Error).message, RELEASE_SIGNING_ERROR);
  const publicRepresentation = [
    JSON.stringify(result.publicArgs),
    JSON.stringify(result.publicEnvironment),
    result.stdout,
    result.stderr,
    String(result.publicError),
  ].join('\n');
  assert.equal(publicRepresentation.includes(secret), false);
};

const removalAttempts = (result: HarnessResult): string[] =>
  result.events.filter((event) => event.startsWith('remove:')).map((event) => event.slice('remove:'.length));

const winOnly = { skip: process.platform !== 'win32' && 'Windows PowerShell signing helper requires win32' };

test('normal signing failure attempts cleanup for every imported candidate', winOnly, async () => {
  const secret = 'synthetic-cleanup-value';
  const result = await runHarness('normal-signing-failure', secret);
  assertSanitizedFailure(result, secret);
  assert.deepEqual(removalAttempts(result), [A, B, C]);
});

test('partial import is discovered and cleaned even when import throws', winOnly, async () => {
  const secret = 'synthetic-partial-import-value';
  const result = await runHarness('partial-import', secret);
  assertSanitizedFailure(result, secret);
  assert.deepEqual(removalAttempts(result), [A]);
  assert.equal(result.finalStore.includes(A), false);
});

test('a first cleanup failure does not prevent later cleanup attempts', winOnly, async () => {
  const secret = 'synthetic-first-cleanup-failure';
  const result = await runHarness('first-cleanup-fails', secret);
  assertSanitizedFailure(result, secret);
  assert.deepEqual(removalAttempts(result), [A, B, C]);
  assert.equal(result.finalStore.includes(A), true);
  assert.equal(result.finalStore.includes(B), false);
  assert.equal(result.finalStore.includes(C), false);
});

test('multiple cleanup failures still attempt every candidate and emit one fixed failure', winOnly, async () => {
  const secret = 'synthetic-multiple-cleanup-failures';
  const result = await runHarness('multiple-cleanup-failures', secret);
  assertSanitizedFailure(result, secret);
  assert.deepEqual(removalAttempts(result), [A, B, C]);
  assert.equal((result.stderr.match(/AI Usage Hub release signing failed\./g) ?? []).length, 1);
});

test('cleanup still attempts every candidate when post-import discovery fails', winOnly, async () => {
  const secret = 'synthetic-cleanup-discovery-failure';
  const result = await runHarness('cleanup-presence-probe-fails', secret);
  assertSanitizedFailure(result, secret);
  assert.deepEqual(removalAttempts(result), [A, B, C]);
  assert.deepEqual(result.finalStore, []);
});

test('a pre-existing candidate is never imported or removed', winOnly, async () => {
  const secret = 'synthetic-pre-existing-value';
  const result = await runHarness('pre-existing', secret);
  assertSanitizedFailure(result, secret);
  assert.equal(result.events.includes('import'), false);
  assert.deepEqual(removalAttempts(result), []);
  assert.equal(result.finalStore.includes(A), true);
});

test('an import with no store mutation removes nothing unrelated', winOnly, async () => {
  const secret = 'synthetic-no-import-value';
  const result = await runHarness('no-import', secret);
  assertSanitizedFailure(result, secret);
  assert.deepEqual(removalAttempts(result), []);
  assert.deepEqual(result.finalStore, [unrelated]);
});

for (const [name, secret] of [
  ['Unicode with exact leading and trailing space', ' päss-वेध-�� '],
  ['ASCII marker', 'AIUH_SYNTHETIC_SIGN_PASSWORD_DO_NOT_USE'],
  ['whitespace-only', '   '],
] as const) {
  test(`actual Windows PowerShell stdin round-trip preserves ${name}`, winOnly, async () => {
    const result = await runHarness('stdin-round-trip', secret);
    assert.equal(result.code, 0);
    assert.equal(result.publicError, undefined);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    const publicRepresentation = [
      JSON.stringify(result.publicArgs),
      JSON.stringify(result.publicEnvironment),
      result.stdout,
      result.stderr,
    ].join('\n');
    assert.equal(publicRepresentation.includes(secret), false);
  });
}

test('production adapter keeps private-key deletion and explicit UTF-8 stdin writing', async () => {
  const helper = await readFile(path.join(appRoot, 'scripts', 'sign-with-temporary-certificate.ps1'), 'utf8');
  const release = await readFile(path.join(appRoot, 'scripts', 'sign-release.mjs'), 'utf8');
  const processAdapter = await readFile(path.join(appRoot, 'scripts', 'windows-signing-process.ts'), 'utf8');
  assert.match(helper, /Remove-Item[^\n]+-DeleteKey/);
  assert.match(helper, /\$ephemeral\.Import\(\$PfxPath, \$rawPassword, \$flags\)/);
  assert.doesNotMatch(helper, /\$ephemeral\.Import\(\$PfxPath, \$securePassword, \$flags\)/);
  assert.match(helper, /Read-AiuhUtf8StandardInput/);
  assert.doesNotMatch(helper, /\[Console\]::In\.ReadToEnd\(\)/);
  assert.match(release, /startWindowsPowerShellSigner/);
  assert.match(processAdapter, /childStdin\.end\(secret, 'utf8'\)/);
});
