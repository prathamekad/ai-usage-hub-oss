/**
 * D5 security posture, focused.
 *
 * D5 hardens packaging, not the product surface: no updater, no telemetry, no
 * crash reporting, no generic IPC, no new network path. The artifact claims are
 * proven by `npm run verify:package` against the real app.asar and EXE; these
 * tests hold the configuration and the wiring that the artifacts are built
 * from, so a regression shows up before a build does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_ICON_ASSET_PATHS } from '../src/desktop/icon-asset.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const appFile = (relative: string): Promise<string> => readFile(path.join(appRoot, relative), 'utf8');

/** Comments describe the contract; only code counts for these scans. */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('D5 adds no auto-updater, telemetry or remote reporting dependency', async () => {
  const packageJson = JSON.parse(await appFile('package.json')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const names = new Set([
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.devDependencies ?? {}),
  ]);
  for (const forbidden of ['electron-updater', 'update-electron-app', 'electron-squirrel-startup']) {
    assert.equal(names.has(forbidden), false, forbidden);
  }
  for (const forbidden of ['@sentry/electron', 'posthog-node', 'segment', 'mixpanel', 'crashpad']) {
    assert.equal(names.has(forbidden), false, forbidden);
  }
  assert.deepEqual(Object.keys(packageJson.dependencies ?? {}).sort(), ['fflate', 'react', 'react-dom', 'stream-json', 'yauzl']);
});

test('no crash reporter or telemetry call exists in the desktop main process', async () => {
  for (const file of ['src/desktop/main.ts', 'src/desktop/startup-recovery.ts', 'src/desktop/renderer-recovery.ts']) {
    const source = stripComments(await appFile(file));
    assert.equal(/crashReporter|reportCrash|sendBeacon|analytics|telemetry/i.test(source), false, file);
  }
});

test('release docs require signing before broad distribution and keep updates disabled for now', async () => {
  const release = await appFile(path.join('docs', 'RELEASE.md'));
  assert.match(release, /code signing.*required/i);
  assert.match(release, /automatic updates.*disabled/i);
  assert.match(release, /signed artifacts/i);
  assert.match(release, /local data directory.*stable/i);
  assert.match(release, /Node 24/);
  assert.match(release, /explicit trusted release source/i);
  assert.match(release, /no signed release may be claimed/i);
  assert.match(release, /never commit/i);
});

test('the artwork contract names only local product assets and never downloads an icon', async () => {
  const source = await appFile(path.join('src', 'desktop', 'icon-asset.ts'));
  assert.match(source, /assets\/app-icon\.ico/);
  assert.match(source, /assets\/app-icon\.png/);
  assert.equal(/\bfetch\s*\(|https?:\/\//.test(source), false);
  assert.deepEqual(APP_ICON_ASSET_PATHS, { windows: 'assets/app-icon.ico', png: 'assets/app-icon.png' });

  const readme = await appFile(path.join('assets', 'README.md'));
  assert.match(readme, /app-icon\.ico/);
  assert.match(readme, /app-icon\.png/);
  assert.match(readme, /no random, third-party\/provider or Electron default icon/i);
  assert.match(readme, /same approved AU artwork in both files/i);
  assert.match(readme, /Squirrel setup/i);
});

test('D5 source does not introduce a global uncaughtException continue-running handler', async () => {
  const main = await appFile(path.join('src', 'desktop', 'main.ts'));
  assert.equal(main.includes("process.on('uncaughtException'"), false);
  assert.equal(main.includes('process.on("uncaughtException"'), false);
  const security = await appFile(path.join('src', 'desktop', 'security.ts'));
  assert.equal(/uncaughtException|unhandledRejection/.test(security), false);
});

test('package and make wrappers validate real artifacts instead of trusting Forge return values', async () => {
  const packageScript = await appFile(path.join('scripts', 'package-desktop.mjs'));
  const makeScript = await appFile(path.join('scripts', 'make-desktop.mjs'));
  assert.match(packageScript, /fs\.existsSync/);
  assert.match(packageScript, /process\.exitCode\s*=\s*1/);
  assert.match(makeScript, /inspectBuildArtifacts/);
  assert.match(makeScript, /make artifacts verified/);
  assert.match(makeScript, /process\.exitCode\s*=\s*1/);
});

test('production dependency set stays minimal and build-only hardening packages are dev dependencies', async () => {
  const packageJson = JSON.parse(await appFile('package.json')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.deepEqual(Object.keys(packageJson.dependencies ?? {}).sort(), ['fflate', 'react', 'react-dom', 'stream-json', 'yauzl']);
  for (const name of ['@electron/asar', '@electron/fuses', '@electron-forge/maker-squirrel', '@electron-forge/plugin-fuses', 'resedit']) {
    assert.equal(typeof packageJson.devDependencies?.[name], 'string', name + ' must be build-only');
  }
});

test('the packaged verifier checks the real fuse wire and the PE integrity resource, not a mock', async () => {
  const verifier = await appFile(path.join('scripts', 'verify-package.mjs'));
  assert.match(verifier, /require\('@electron\/fuses'\)/, 'the wire is read with Electron\'s own fuse tooling');
  assert.match(verifier, /getCurrentFuseWire\(/);
  assert.equal(
    verifier.includes("'node_modules', 'electron', 'dist', 'electron.exe'"),
    true,
    'inherited fuses are compared with the shipped Electron binary',
  );
  assert.equal(verifier.includes('verifyFuseStates(states, referenceStates)'), true);
  assert.equal(verifier.includes('verifyAsarIntegrityResource({'), true);
  assert.match(verifier, /verifyPackagedApp\(/);
  assert.match(verifier, /verifyPackagedRendererDocument\(/);
  assert.match(verifier, /process\.exit\(1\)/, 'the verifier is a gate, not a report');
  assert.equal(/mock|stub/i.test(verifier), false);

  // The PE resource table is read from the executable's own bytes with resedit;
  // the unit contract alone is never the proof.
  const artifactVerifier = await appFile(path.join('src', 'desktop', 'packaged-artifact.ts'));
  assert.match(artifactVerifier, /import \* as resedit from 'resedit'/);
  assert.match(artifactVerifier, /resedit\.NtExecutable\.from\(readFileSync\(input\.executablePath\), \{ ignoreCert: true \}\)/);
  assert.match(artifactVerifier, /EXE_ASAR_INTEGRITY_RESOURCE = 'ELECTRONASAR'/);
});

test('the desktop main process adds no network client of its own', async () => {
  for (const file of ['src/desktop/main.ts', 'src/desktop/startup-recovery.ts', 'src/desktop/renderer-recovery.ts']) {
    const source = await appFile(file);
    assert.equal(/\bfetch\s*\(|node:https?|net\.request|axios/i.test(source), false, file);
  }
  const security = await appFile(path.join('src', 'desktop', 'security.ts'));
  assert.match(security, /connect-src 'none'/);
  assert.equal(/unsafe-eval/.test(security), false);
});
