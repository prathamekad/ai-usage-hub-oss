/**
 * D5 signing configuration and explicit release-signing seam.
 * No real certificate is imported and no real signing runs in these tests.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SIGNING_CONFIGURATION_ERROR,
  SIGNING_ENV_KEYS,
  SigningConfigurationError,
  resolveSigningConfiguration,
  signingSummary,
} from '../src/desktop/signing.ts';
import {
  RELEASE_SIGNING_ERROR,
  ReleaseSigningError,
  buildReleaseSignerInvocation,
  executeReleaseSignerInvocation,
  runReleaseSigningSequence,
} from '../src/desktop/release-signing.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SYNTHETIC_SECRET = 'D5_SYNTHETIC_PASSWORD_VALUE';
const SYNTHETIC_PFX = 'C:\\synthetic-release\\ai-usage-hub-test.pfx';

const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const completeEnv = (): Record<string, string> => ({
  [SIGNING_ENV_KEYS.certificateFile]: SYNTHETIC_PFX,
  [SIGNING_ENV_KEYS.certificatePassword]: SYNTHETIC_SECRET,
  [SIGNING_ENV_KEYS.timestampServer]: 'https://timestamp.synthetic.invalid',
});

const appFile = (relative: string): Promise<string> => readFile(path.join(appRoot, relative), 'utf8');

const assertFixedSigningError = (run: () => unknown): void => {
  assert.throws(run, (error: unknown) => {
    assert.equal(error instanceof SigningConfigurationError, true);
    assert.equal((error as Error).name, 'SigningConfigurationError');
    assert.equal((error as Error).message, SIGNING_CONFIGURATION_ERROR);
    return true;
  });
};

test('the signing environment contract is exactly the three documented variables', async () => {
  assert.deepEqual(SIGNING_ENV_KEYS, {
    certificateFile: 'AI_USAGE_HUB_SIGN_PFX',
    certificatePassword: 'AI_USAGE_HUB_SIGN_PASSWORD',
    timestampServer: 'AI_USAGE_HUB_SIGN_TIMESTAMP_SERVER',
  });
  const release = await appFile(path.join('docs', 'RELEASE.md'));
  for (const key of Object.values(SIGNING_ENV_KEYS)) assert.equal(release.includes(key), true, `${key} must be documented`);
});

test('no signing variables means an unsigned local build', () => {
  for (const env of [{}, { UNRELATED: 'x' }, { [SIGNING_ENV_KEYS.certificateFile]: '', [SIGNING_ENV_KEYS.certificatePassword]: '' }]) {
    const config = resolveSigningConfiguration(env);
    assert.deepEqual(config, { status: 'unsigned' });
    assert.equal(signingSummary(config), 'unsigned');
  }
});

test('path/timestamp normalize safely while password whitespace remains byte-for-byte unchanged', () => {
  const env = {
    [SIGNING_ENV_KEYS.certificateFile]: `  ${SYNTHETIC_PFX}  `,
    [SIGNING_ENV_KEYS.certificatePassword]: `  ${SYNTHETIC_SECRET}  `,
    [SIGNING_ENV_KEYS.timestampServer]: '  https://timestamp.synthetic.invalid  ',
  };
  const snapshot = { ...env };
  const config = resolveSigningConfiguration(env);
  assert.equal(config.status, 'configured');
  if (config.status !== 'configured') return;
  assert.equal(config.certificateFile, SYNTHETIC_PFX);
  assert.equal(config.certificatePassword, `  ${SYNTHETIC_SECRET}  `);
  assert.equal(config.timestampServer, 'https://timestamp.synthetic.invalid');
  assert.deepEqual(env, snapshot);
  assert.equal(signingSummary(config), 'configured');
});

test('the timestamp server is optional but can never be the only setting', () => {
  const withoutTimestamp = completeEnv();
  delete withoutTimestamp[SIGNING_ENV_KEYS.timestampServer];
  const config = resolveSigningConfiguration(withoutTimestamp);
  assert.equal(config.status, 'configured');
  if (config.status === 'configured') assert.equal('timestampServer' in config, false);
  assertFixedSigningError(() =>
    resolveSigningConfiguration({ [SIGNING_ENV_KEYS.timestampServer]: 'https://timestamp.synthetic.invalid' }),
  );
});

test('raw leading/trailing/embedded CR, LF and NUL are rejected before normalization', () => {
  const badPasswords = [
    `\n${SYNTHETIC_SECRET}`,
    `${SYNTHETIC_SECRET}\n`,
    `\r\n${SYNTHETIC_SECRET}`,
    `${SYNTHETIC_SECRET}\r\n`,
    `line\nbreak`,
    `bad${'\0'}value`,
  ];
  for (const password of badPasswords) {
    assertFixedSigningError(() =>
      resolveSigningConfiguration({
        [SIGNING_ENV_KEYS.certificateFile]: SYNTHETIC_PFX,
        [SIGNING_ENV_KEYS.certificatePassword]: password,
      }),
    );
  }

  const badPaths = [`\n${SYNTHETIC_PFX}`, `${SYNTHETIC_PFX}\n`, `\r\n${SYNTHETIC_PFX}`, `${SYNTHETIC_PFX}\r\n`, `${SYNTHETIC_PFX}\0`];
  for (const certificateFile of badPaths) {
    assertFixedSigningError(() =>
      resolveSigningConfiguration({
        [SIGNING_ENV_KEYS.certificateFile]: certificateFile,
        [SIGNING_ENV_KEYS.certificatePassword]: SYNTHETIC_SECRET,
      }),
    );
  }
  assertFixedSigningError(() =>
    resolveSigningConfiguration({ ...completeEnv(), [SIGNING_ENV_KEYS.timestampServer]: ' https://timestamp.invalid\n' }),
  );
});

test('partial and malformed PFX configuration fails with one fixed value-free error', () => {
  const cases: Array<Record<string, string>> = [
    { [SIGNING_ENV_KEYS.certificateFile]: SYNTHETIC_PFX },
    { [SIGNING_ENV_KEYS.certificatePassword]: SYNTHETIC_SECRET },
    { [SIGNING_ENV_KEYS.certificateFile]: SYNTHETIC_PFX.replace('.pfx', '.pem'), [SIGNING_ENV_KEYS.certificatePassword]: SYNTHETIC_SECRET },
    { [SIGNING_ENV_KEYS.certificateFile]: 'C:\\synthetic-release\\cert', [SIGNING_ENV_KEYS.certificatePassword]: SYNTHETIC_SECRET },
    { [SIGNING_ENV_KEYS.certificateFile]: '   ', [SIGNING_ENV_KEYS.certificatePassword]: '   ' },
  ];
  for (const env of cases) assertFixedSigningError(() => resolveSigningConfiguration(env));
});

test('the public error carries no path, password or supplied value', () => {
  let captured: unknown;
  try {
    resolveSigningConfiguration({ [SIGNING_ENV_KEYS.certificateFile]: SYNTHETIC_PFX });
  } catch (error) {
    captured = error;
  }
  assert.equal(captured instanceof SigningConfigurationError, true);
  const publicText = [(captured as Error).message, (captured as Error).name, String(captured)].join('\n');
  for (const token of [SYNTHETIC_SECRET, SYNTHETIC_PFX, 'synthetic-release', 'ai-usage-hub-test']) {
    assert.equal(publicText.includes(token), false, `${token} must not appear in the public error`);
  }
});

test('the release signer sends the exact password only on stdin, never in argv', () => {
  const configured = resolveSigningConfiguration(completeEnv());
  assert.equal(configured.status, 'configured');
  if (configured.status !== 'configured') return;
  const invocation = buildReleaseSignerInvocation({
    configuration: configured,
    helperScript: 'C:\\repo\\scripts\\sign-with-temporary-certificate.ps1',
    signToolPath: 'C:\\repo\\node_modules\\@electron\\windows-sign\\vendor\\signtool.exe',
    targetFile: 'C:\\repo\\out\\AI Usage Hub-win32-x64\\AI Usage Hub.exe',
  });
  assert.equal(invocation.stdin, SYNTHETIC_SECRET);
  assert.equal(invocation.args.includes(SYNTHETIC_SECRET), false);
  assert.equal(JSON.stringify(invocation.args).includes(SYNTHETIC_SECRET), false);
  assert.equal(invocation.env, undefined);
});

test('the process factory receives no secret; only the distinct stdin writer does', async () => {
  const marker = ['AIUH', 'SYNTHETIC', 'SIGN', 'PASSWORD', 'DO', 'NOT', 'USE'].join('_');
  const configuration = resolveSigningConfiguration({
    [SIGNING_ENV_KEYS.certificateFile]: SYNTHETIC_PFX,
    [SIGNING_ENV_KEYS.certificatePassword]: marker,
  });
  assert.equal(configuration.status, 'configured');
  if (configuration.status !== 'configured') return;
  const invocation = buildReleaseSignerInvocation({
    configuration,
    helperScript: 'C:\\repo\\scripts\\sign-with-temporary-certificate.ps1',
    signToolPath: 'C:\\repo\\signtool.exe',
    targetFile: 'C:\\repo\\AI Usage Hub.exe',
  });
  let publicSpawn = '';
  let stdin = '';
  await executeReleaseSignerInvocation({
    invocation,
    start: (publicInvocation) => {
      publicSpawn = JSON.stringify(publicInvocation);
      return {
        writeSecret: (value) => {
          stdin = value;
        },
        completed: Promise.resolve(0),
      };
    },
  });
  assert.equal(publicSpawn.includes(marker), false);
  assert.equal(stdin, marker);
});

test('the actual release sequence keeps the synthetic probe secret out of argv, logs and public errors', async () => {
  const marker = ['AIUH', 'SYNTHETIC', 'SIGN', 'PASSWORD', 'DO', 'NOT', 'USE'].join('_');
  const configuration = resolveSigningConfiguration({
    [SIGNING_ENV_KEYS.certificateFile]: SYNTHETIC_PFX,
    [SIGNING_ENV_KEYS.certificatePassword]: marker,
  });
  assert.equal(configuration.status, 'configured');
  if (configuration.status !== 'configured') return;

  const invocations: Array<ReturnType<typeof buildReleaseSignerInvocation>> = [];
  const capturedOutput: string[] = [];
  const result = await runReleaseSigningSequence({
    configuration,
    packagedExecutables: ['C:\\out\\x64\\AI Usage Hub.exe'],
    dependencies: {
      helperScript: 'C:\\repo\\scripts\\sign-with-temporary-certificate.ps1',
      signToolPath: 'C:\\repo\\node_modules\\@electron\\windows-sign\\vendor\\signtool.exe',
      sign: async (invocation) => {
        invocations.push(invocation);
        capturedOutput.push('sign helper invoked');
      },
      makeFromSignedPackage: async () => {
        capturedOutput.push('make completed');
      },
      resolveInstaller: () => 'C:\\out\\make\\AI-Usage-Hub-Setup.exe',
    },
  });
  assert.deepEqual(result.applicationExecutables, ['C:\\out\\x64\\AI Usage Hub.exe']);
  assert.equal(invocations.length, 2, 'application executable and Setup.exe are both signed');
  for (const invocation of invocations) {
    assert.equal(invocation.stdin, marker, 'the deliberate in-memory stdin value is exact');
    assert.equal(JSON.stringify(invocation.args).includes(marker), false);
  }
  assert.equal(capturedOutput.join('\n').includes(marker), false);

  await assert.rejects(
    () =>
      runReleaseSigningSequence({
        configuration: { status: 'unsigned' },
        packagedExecutables: [],
        dependencies: {
          helperScript: 'unused',
          signToolPath: 'unused',
          sign: async () => {},
          makeFromSignedPackage: async () => {},
          resolveInstaller: () => undefined,
        },
      }),
    (error: unknown) => {
      assert.equal(error instanceof ReleaseSigningError, true);
      assert.equal((error as Error).message, RELEASE_SIGNING_ERROR);
      assert.equal(String(error).includes(marker), false);
      return true;
    },
  );
});

test('the signing module reads nothing by itself and no release path enumerates the environment', async () => {
  const signing = stripComments(await appFile(path.join('src', 'desktop', 'signing.ts')));
  assert.equal(/process\.env/.test(signing), false);
  assert.equal(/node:fs|readFile|existsSync|writeFile/.test(signing), false);

  for (const file of ['forge.config.ts', 'scripts/package-desktop.mjs', 'scripts/make-desktop.mjs', 'scripts/sign-release.mjs']) {
    const source = await appFile(file);
    assert.equal(/Object\.(?:entries|keys|values)\(process\.env\)/.test(source), false, file);
    assert.equal(/console\.(?:log|error)\([^)]*(certificateFile|certificatePassword|timestampServer)/.test(source), false, file);
  }
});

test('Forge package/make stay unsigned and explicit release signing fails closed before work', async () => {
  const forge = stripComments(await appFile('forge.config.ts'));
  const make = stripComments(await appFile(path.join('scripts', 'make-desktop.mjs')));
  const release = await appFile(path.join('scripts', 'sign-release.mjs'));
  assert.equal(/windowsSign|certificatePassword|certificateFile/.test(forge), false);
  assert.equal(/resolveSigningConfiguration|SIGNING_ENV_KEYS/.test(make), false);
  assert.match(release, /resolveSigningConfiguration\(/);
  assert.match(release, /SIGNING_CONFIGURATION_ERROR/);
  assert.match(release, /skipPackage:\s*true/);
  assert.match(release, /process\.exitCode\s*=\s*1/);
});

test('no configured signing object is serialized into Forge, Squirrel, generated source or argv', async () => {
  const forge = stripComments(await appFile('forge.config.ts'));
  const release = await appFile(path.join('src', 'desktop', 'release-signing.ts'));
  const helper = await appFile(path.join('scripts', 'sign-with-temporary-certificate.ps1'));
  assert.equal(/windowsSign|certificatePassword|certificateFile/.test(forge), false);
  assert.equal(/JSON\.stringify\([^)]*(configuration|password)/i.test(release), false);
  assert.equal(/-Password\b|\/p\b/i.test(release), false);
  assert.match(helper, /Read-AiuhUtf8StandardInput/);
  assert.doesNotMatch(helper, /\[Console\]::In\.ReadToEnd\(\)/);
  assert.equal(/Write-(?:Host|Output|Verbose|Debug)[^\n]*password/i.test(helper), false);
});