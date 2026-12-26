/**
 * Await Electron Forge make on Node 24+.
 *
 * Same two problems as scripts/package-desktop.mjs: the stock CLI parses argv
 * with commander without awaiting the async action, so the event loop can empty
 * mid-make and the process exits 0 with nothing in out/make; and forge's
 * api.make resolves void, so its return value says nothing about the artifacts.
 *
 * So this wrapper keeps a handle alive for the whole run and then inspects
 * out/ itself. A missing packaged tree, a missing installer or a missing ZIP is
 * a non-zero exit even when Forge reported success.
 *
 * Run with Node 24 LTS: the packager's extraction of the Electron runtime zip
 * (extract-zip@2.0.1 -> yauzl@2.10.0) deadlocks under Node v26.7.0.
 */
import path from 'node:path';
import { api } from '@electron-forge/core';
import { describeBuildArtifacts, inspectBuildArtifacts } from '../src/desktop/build-artifacts.ts';
import { INSTALLER_FILE } from '../src/desktop/release-metadata.ts';

const origExit = process.exit.bind(process);
process.exit = (code) => {
  if (code && code !== 0) origExit(code);
};

const outDirectory = path.resolve('out');
const startedAt = Date.now();

const keepAlive = setInterval(() => {}, 1000);

try {
  console.log('Signing: unsigned (use npm run sign:release for an explicit signed release)');
  await api.make({ interactive: false });
  const elapsed = Math.round((Date.now() - startedAt) / 1000);
  const artifacts = inspectBuildArtifacts({ outDirectory, expectedInstallerName: INSTALLER_FILE });
  for (const line of describeBuildArtifacts(artifacts)) console.log(line);
  console.log(`make finished in ${elapsed}s`);
  if (artifacts.failures.length > 0) {
    for (const failure of artifacts.failures) console.error(`make did not produce the expected artifacts: ${failure}`);
    process.exitCode = 1;
  } else {
    console.log('make artifacts verified');
  }
} finally {
  clearInterval(keepAlive);
}
