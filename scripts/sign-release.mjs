/**
 * Explicit post-package Windows release signing.
 *
 * Forge and Squirrel remain unsigned. This controlled process signs each
 * packaged application executable, runs Forge make with skipPackage so the
 * signed executable enters the nupkg/ZIP, then signs Setup.exe. The password is
 * read by name, kept in memory, and sent only to the PowerShell helper's stdin.
 */
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { api } from '@electron-forge/core';
import { startWindowsPowerShellSigner } from './windows-signing-process.ts';
import { inspectBuildArtifacts } from '../src/desktop/build-artifacts.ts';
import { INSTALLER_FILE, PACKAGED_EXECUTABLE_FILE } from '../src/desktop/release-metadata.ts';
import {
  SIGNING_CONFIGURATION_ERROR,
  SIGNING_ENV_KEYS,
  SigningConfigurationError,
  resolveSigningConfiguration,
} from '../src/desktop/signing.ts';
import {
  RELEASE_SIGNING_ERROR,
  executeReleaseSignerInvocation,
  runReleaseSigningSequence,
} from '../src/desktop/release-signing.ts';

const appRoot = process.cwd();
const outDirectory = path.join(appRoot, 'out');
const helperScript = path.join(appRoot, 'scripts', 'sign-with-temporary-certificate.ps1');
const signToolPath = path.join(appRoot, 'node_modules', '@electron', 'windows-sign', 'vendor', 'signtool.exe');

const packagedExecutables = () => {
  if (!existsSync(outDirectory)) return [];
  return readdirSync(outDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'make')
    .map((entry) => path.join(outDirectory, entry.name, PACKAGED_EXECUTABLE_FILE))
    .filter((file) => existsSync(file))
    .sort();
};

const runSigner = (invocation) =>
  executeReleaseSignerInvocation({
    invocation,
    start: (publicInvocation) =>
      startWindowsPowerShellSigner({ publicInvocation, cwd: appRoot }),
  });

let configuration;
try {
  configuration = resolveSigningConfiguration({
    [SIGNING_ENV_KEYS.certificateFile]: process.env[SIGNING_ENV_KEYS.certificateFile],
    [SIGNING_ENV_KEYS.certificatePassword]: process.env[SIGNING_ENV_KEYS.certificatePassword],
    [SIGNING_ENV_KEYS.timestampServer]: process.env[SIGNING_ENV_KEYS.timestampServer],
  });
  if (configuration.status !== 'configured') throw new SigningConfigurationError();
} catch {
  console.error(SIGNING_CONFIGURATION_ERROR);
  process.exitCode = 1;
}

if (configuration?.status === 'configured') {
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const result = await runReleaseSigningSequence({
      configuration,
      packagedExecutables: packagedExecutables(),
      dependencies: {
        helperScript,
        signToolPath,
        sign: runSigner,
        makeFromSignedPackage: async () => {
          rmSync(path.join(outDirectory, 'make'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          await api.make({ interactive: false, skipPackage: true });
        },
        resolveInstaller: () => {
          const artifacts = inspectBuildArtifacts({ outDirectory, expectedInstallerName: INSTALLER_FILE });
          return artifacts.failures.length === 0 ? artifacts.installer : undefined;
        },
      },
    });
    console.log(`release signing verified for ${result.applicationExecutables.length} application executable(s) and Setup.exe`);
  } catch {
    console.error(RELEASE_SIGNING_ERROR);
    process.exitCode = 1;
  } finally {
    clearInterval(keepAlive);
  }
}
