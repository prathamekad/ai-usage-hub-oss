/**
 * Packaged-artifact verification for D5.
 *
 * Reads the artifact that was actually built and answers, from the bytes:
 *   - does app.asar carry the manifest, the bundles and the CommonJS marker;
 *   - is the packaged renderer document the production policy (no eval, no
 *     network, no loopback development origin);
 *   - what does the executable's own fuse wire say, compared with the vendor
 *     Electron binary and with the documented contract;
 *   - is the ELECTRONASAR integrity resource embedded in the executable;
 *   - what do the executable's Windows version strings say.
 *
 * Exits non-zero on any mismatch, so `npm run verify:package` is a gate and not
 * a report. Run with Node 24.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import {
  FUSE_CONTRACT,
  FUSE_STATE_VALUES,
  packagedAppPaths,
  readAsarFileSync,
  readAsarHeader,
  verifyFuseStates,
  verifyAsarIntegrityResource,
  verifyPackagedApp,
  verifyPackagedRendererDocument,
} from '../src/desktop/packaged-artifact.ts';
import { DESKTOP_CSP } from '../src/desktop/security.ts';
import { CREDENTIAL_WINDOW_CHANNELS } from '../src/desktop/credential-window/protocol.ts';
import { releaseMetadata, windowsVersionMetadata } from '../src/desktop/release-metadata.ts';

const require = createRequire(import.meta.url);
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses');
const { PACKAGED_ENTRY_PATHS } = await import('../src/desktop/packaged-artifact.ts');

const outDirectory = process.argv.includes('--out')
  ? path.resolve(process.argv[process.argv.indexOf('--out') + 1])
  : path.resolve('out');
const appRoot = path.resolve('.');
const { version } = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
const release = releaseMetadata(version);
const expectedMetadata = windowsVersionMetadata(release.executableFile);

const failures = [];
const report = (line) => console.log(line);
const check = (condition, message) => {
  if (!condition) failures.push(message);
  return condition;
};

const paths = packagedAppPaths({ outDirectory, appName: release.productName });
report(`packaged app: ${paths.appRoot}`);
if (!fs.existsSync(paths.appRoot)) {
  console.error(`packaged app directory is missing: ${paths.appRoot}`);
  process.exit(1);
}

// 1. app.asar structure, manifest main entry, CommonJS marker, no unpacked tree.
const appReport = verifyPackagedApp({ asarPath: paths.asarPath });
report(`app.asar: ${paths.asarPath} (${fs.statSync(paths.asarPath).size} bytes)`);
report(`manifest main: ${appReport.manifestMain ?? 'missing'}`);
check(appReport.ok, `app.asar verification failed: ${appReport.failures.join('; ')}`);
check(appReport.unpackedPresent === false, 'app.asar.unpacked exists');

// 2. The packaged manifest version is the version of record, and the packaged
//    manifest is what the installer reads its metadata from.
const header = readAsarHeader(paths.asarPath);
const manifest = JSON.parse(readAsarFileSync(paths.asarPath, header, PACKAGED_ENTRY_PATHS.manifest).toString('utf8'));
report(`packaged version: ${manifest.version}`);
check(manifest.version === version, `packaged manifest version ${manifest.version} != package.json ${version}`);
check(manifest.name === release.packageName, `packaged manifest name ${manifest.name} != ${release.packageName}`);

// 3. The shipped renderer document keeps the production policy.
const html = readAsarFileSync(paths.asarPath, header, PACKAGED_ENTRY_PATHS.rendererHtml).toString('utf8');
const documentFailures = verifyPackagedRendererDocument(html, DESKTOP_CSP);
for (const failure of documentFailures) report(`renderer document: ${failure}`);
failures.push(...documentFailures);
report(`renderer document: ${documentFailures.length === 0 ? 'production CSP only, no eval, no network' : 'FAILED'}`);

// 3b. The isolated credential window is a required packaged entry with the same
//     no-network production CSP and its own one-purpose preload.
const credentialHtml = readAsarFileSync(
  paths.asarPath,
  header,
  PACKAGED_ENTRY_PATHS.credentialRendererHtml,
).toString('utf8');
const credentialDocumentFailures = verifyPackagedRendererDocument(
  credentialHtml,
  DESKTOP_CSP,
  'credential_window/index.js',
);
for (const failure of credentialDocumentFailures) report(`credential window document: ${failure}`);
failures.push(...credentialDocumentFailures.map((failure) => `credential window: ${failure}`));
report(
  `credential window document: ${
    credentialDocumentFailures.length === 0 ? 'production CSP only, no eval, no network' : 'FAILED'
  }`,
);

const credentialPreload = readAsarFileSync(
  paths.asarPath,
  header,
  PACKAGED_ENTRY_PATHS.credentialPreloadBundle,
).toString('utf8');
for (const channel of Object.values(CREDENTIAL_WINDOW_CHANNELS)) {
  check(credentialPreload.includes(channel), `credential preload is missing channel ${channel}`);
}
check(
  credentialPreload.includes('aiuh:get-snapshot') === false,
  'credential preload contains the main dashboard snapshot channel',
);
report('credential window preload: dedicated secure channels only');

// 4. The preload the window uses is the single bundled preload path.
const mainBundle = readAsarFileSync(paths.asarPath, header, PACKAGED_ENTRY_PATHS.mainBundle).toString('utf8');
const preloadReferences = new Set(mainBundle.match(/[^"'`]*preload\.cjs/g) ?? []);
report(`preload references in the main bundle: ${preloadReferences.size}`);
check(preloadReferences.size === 1, `the main bundle references ${preloadReferences.size} preload paths`);
check(html.includes('preload') === false, 'the renderer document must not reference the preload');

// 5. The executable's real fuse wire, against the vendor binary and the contract.
const referenceStates = {};
if (fs.existsSync(path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe'))) {
  const referenceWire = await getCurrentFuseWire(path.join(appRoot, 'node_modules', 'electron', 'dist', 'electron.exe'));
  for (const [index, state] of Object.entries(referenceWire)) {
    if (!Number.isNaN(Number(index))) referenceStates[FuseV1Options[Number(index)] ?? `fuse${index}`] = state;
  }
} else {
  report('reference electron.exe is absent; inherited fuses cannot be compared');
}
const wire = await getCurrentFuseWire(paths.executable);
const states = {};
for (const [index, state] of Object.entries(wire)) {
  if (Number.isNaN(Number(index))) continue;
  states[FuseV1Options[Number(index)] ?? `fuse${index}`] = state;
}
const nameOf = (value) => Object.entries({ ...FUSE_STATE_VALUES, removed: 114 }).find(([, state]) => state === value)?.[0] ?? String(value);
for (const [name, expectation] of Object.entries(FUSE_CONTRACT)) {
  report(`fuse ${name}: ${nameOf(states[name])} (contract: ${expectation})`);
}
const fuseFailures = verifyFuseStates(states, referenceStates);
for (const failure of fuseFailures) report(`fuse: ${failure}`);
failures.push(...fuseFailures);
const unknownFuses = Object.keys(states).filter((name) => name.startsWith('fuse'));
if (unknownFuses.length > 0) {
  report(`fuses not named by the installed @electron/fuses (left inherited): ${unknownFuses.join(', ')}`);
}

// 6. The exact integrity payload the enabled fuse validates: target, algorithm,
//    digest syntax and SHA256 of Electron ASAR's raw headerString.
const integrityFailures = verifyAsarIntegrityResource({
  executablePath: paths.executable,
  asarPath: paths.asarPath,
});
report(`ELECTRONASAR resource: ${integrityFailures.length === 0 ? 'valid app.asar header digest' : 'FAILED'}`);
failures.push(...integrityFailures);

// 7. Windows version strings, read from the built binary itself.
if (process.platform === 'win32') {
  const info = JSON.parse(
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `ConvertTo-Json (Get-Item -LiteralPath '${paths.executable.replace(/'/g, "''")}').VersionInfo | ConvertTo-Json`,
      ],
      { encoding: 'utf8' },
    ).trim(),
  );
  const flattened = typeof info === 'string' ? JSON.parse(info) : info;
  for (const [field, expected] of Object.entries(expectedMetadata)) {
    report(`exe ${field}: ${flattened[field]}`);
    check(flattened[field] === expected, `exe ${field} is ${JSON.stringify(flattened[field])}, expected ${expected}`);
  }
  report(`exe FileVersion: ${flattened.FileVersion}`);
  check(
    String(flattened.FileVersion).startsWith(version),
    `exe FileVersion ${flattened.FileVersion} does not start with ${version}`,
  );
}

console.log('');
if (failures.length > 0) {
  console.error(`verify:package FAILED with ${failures.length} problem(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log('verify:package passed');
