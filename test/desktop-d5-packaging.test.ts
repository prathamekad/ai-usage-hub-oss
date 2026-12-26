import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPackage } from '@electron/asar';
import {
  FUSE_CONTRACT,
  FUSE_STATE_VALUES,
  PACKAGED_ENTRY_PATHS,
  PACKAGED_MANIFEST_MAIN,
  asarEntryExists,
  packagedManifest,
  readAsarFileSync,
  readAsarHeader,
  verifyFuseStates,
  verifyPackagedApp,
  verifyPackagedRendererDocument,
} from '../src/desktop/packaged-artifact.ts';
import {
  INSTALLER_FILE,
  PACKAGE_INTERNAL_NAME,
  PACKAGED_EXECUTABLE_FILE,
  PRODUCT_NAME,
  releaseMetadata,
  windowsInstallerMetadata,
  windowsVersionMetadata,
} from '../src/desktop/release-metadata.ts';
import {
  APP_ICON_ASSET_PATHS,
  PACKAGED_PNG_ASSET_NAME,
  extraResourceOption,
  packagerIconOption,
  resolveIconAssets,
  trayIconSource,
} from '../src/desktop/icon-asset.ts';
import { inspectBuildArtifacts } from '../src/desktop/build-artifacts.ts';
import { DESKTOP_CSP, DESKTOP_DEV_CSP } from '../src/desktop/security.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const withTempDir = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aiuh-d5-package-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
};

const appFile = (relative: string): Promise<string> => readFile(path.join(appRoot, relative), 'utf8');

/** A minified Webpack-style production document: unquoted CSP content, one script tag. */
const productionRendererHtml = (): string =>
  `<!doctype html><html><head><meta http-equiv=Content-Security-Policy content="${DESKTOP_CSP}">` +
  '<script defer src="../main_window/index.js"></script></head><body><div id="root"></div></body></html>';

interface SyntheticAppOptions {
  readonly main?: string;
}

/** A minimal but complete packaged-app tree: manifest plus main and renderer bundles. */
const writeSyntheticAppTree = async (directory: string, options: SyntheticAppOptions = {}): Promise<void> => {
  await mkdir(path.join(directory, '.webpack', 'main'), { recursive: true });
  await mkdir(path.join(directory, '.webpack', 'renderer', 'main_window'), { recursive: true });
  await mkdir(path.join(directory, '.webpack', 'renderer', 'credential_window'), { recursive: true });
  await writeFile(
    path.join(directory, 'package.json'),
    `${JSON.stringify({ name: PACKAGE_INTERNAL_NAME, version: '0.1.0', main: options.main ?? PACKAGED_MANIFEST_MAIN }, null, 2)}\n`,
    'utf8',
  );
  await writeFile(path.join(directory, '.webpack', 'main', 'index.cjs'), 'module.exports = {};\n', 'utf8');
  await writeFile(path.join(directory, '.webpack', 'renderer', 'main_window', 'index.js'), 'globalThis.probe = true;\n', 'utf8');
  await writeFile(path.join(directory, '.webpack', 'renderer', 'main_window', 'preload.cjs'), 'globalThis.preload = true;\n', 'utf8');
  await writeFile(path.join(directory, '.webpack', 'renderer', 'main_window', 'index.html'), productionRendererHtml(), 'utf8');
  await writeFile(path.join(directory, '.webpack', 'renderer', 'credential_window', 'index.js'), 'globalThis.secureProbe = true;\n', 'utf8');
  await writeFile(path.join(directory, '.webpack', 'renderer', 'credential_window', 'preload.cjs'), 'globalThis.securePreload = true;\n', 'utf8');
  await writeFile(path.join(directory, '.webpack', 'renderer', 'credential_window', 'index.html'), productionRendererHtml(), 'utf8');
};

test('release metadata has one product/version identity', () => {
  const release = releaseMetadata('1.2.3');
  assert.equal(release.productName, PRODUCT_NAME);
  assert.equal(release.packageName, PACKAGE_INTERNAL_NAME);
  assert.equal(release.version, '1.2.3');
  assert.equal(release.executableFile, PACKAGED_EXECUTABLE_FILE);
  assert.equal(release.installerFile, INSTALLER_FILE);
  assert.deepEqual(windowsInstallerMetadata('1.2.3'), {
    title: PRODUCT_NAME,
    version: '1.2.3',
    exe: PACKAGED_EXECUTABLE_FILE,
    setupExe: INSTALLER_FILE,
  });
  assert.deepEqual(windowsVersionMetadata(), {
    CompanyName: PRODUCT_NAME,
    FileDescription: PRODUCT_NAME,
    InternalName: PRODUCT_NAME,
    OriginalFilename: PACKAGED_EXECUTABLE_FILE,
    ProductName: PRODUCT_NAME,
  });
});

test('the installer artifact name is pinned in metadata, maker and artifact inspection', async () => {
  assert.equal(INSTALLER_FILE, 'AI-Usage-Hub-Setup.exe');
  assert.equal(windowsInstallerMetadata('0.1.0').setupExe, INSTALLER_FILE);
  const source = await appFile('forge.config.ts');
  assert.match(source, /setupExe:\s*installer\.setupExe/);
  assert.match(source, /title:\s*installer\.title/);
  assert.match(source, /exe:\s*installer\.exe/);

  await withTempDir(async (dir) => {
    const make = path.join(dir, 'make', 'squirrel.windows', 'x64');
    await mkdir(make, { recursive: true });
    await writeFile(path.join(make, 'ai_usage_hub-0.1.0 Setup.exe'), Buffer.alloc(1_000_001));
    // The default expectation is the pinned installer name, so a renamed binary fails.
    const artifacts = inspectBuildArtifacts({ outDirectory: dir });
    assert.equal(
      artifacts.failures.some((failure) => failure.includes(INSTALLER_FILE)),
      true,
      'a differently named installer must fail against the pinned name',
    );
  });
});

test('package.json is the single version source the Forge config and verifier read', async () => {
  const packageJson = JSON.parse(await appFile('package.json')) as { version: string; main: string };
  assert.match(packageJson.version, /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
  assert.equal(packageJson.main, PACKAGED_MANIFEST_MAIN, 'Forge 8 requires the explicit emitted CommonJS entry');

  const forge = await appFile('forge.config.ts');
  assert.match(forge, /readFileSync\(path\.join\(appRoot, 'package\.json'\)/);
  assert.match(forge, /appVersion:\s*release\.version/);
  assert.equal(/\b\d+\.\d+\.\d+\b/.test(forge), false, 'no literal version may live in the Forge config');

  const verifier = await appFile(path.join('scripts', 'verify-package.mjs'));
  assert.match(verifier, /readFileSync\(path\.join\(appRoot, 'package\.json'\)/);
  assert.match(verifier, /manifest\.version === version/);
});

test('the Forge configuration enables ASAR, names no unpack pattern and keeps both makers', async () => {
  const source = await appFile('forge.config.ts');
  // Forge evaluates this config through its own TS-aware loader, which resolves
  // extensionless imports; a plain ESM import from the test runner cannot, so
  // the configuration is read as the build reads it. The built artifact proof
  // is `npm run verify:package` against the real app.asar and EXE.

  assert.match(source, /\basar:\s*true\b/);
  assert.equal(/asarUnpack|unpackDir|\bunpack:/.test(source), false, 'no broad unpack pattern in the config');
  assert.equal(source.includes('postPackage:'), false, 'the obsolete post-ASAR loose-app mutation is gone');
  assert.equal(source.includes('beforeAsar:'), false, 'Forge 8 needs no manifest-repair hook');
  assert.equal(source.includes('packaged-main'), false, 'obsolete Forge 7 main-entry shim is not imported');

  const makers = source.indexOf('makers: [');
  const squirrel = source.indexOf('new MakerSquirrel(');
  const zip = source.indexOf('new MakerZIP(');
  assert.equal(makers >= 0 && squirrel > makers && zip > squirrel, true, 'MakerSquirrel then MakerZIP');
  assert.match(source, /new MakerZIP\(\{\}, \['win32'\]\)/);
  assert.match(source, /setupExe:\s*installer\.setupExe/);

  const plugins = source.indexOf('plugins: [');
  const webpack = source.indexOf('new WebpackPlugin(');
  const fuses = source.indexOf('new FusesPlugin(');
  assert.equal(plugins >= 0 && webpack > plugins && fuses > webpack, true, 'fuses last, after WebpackPlugin');
  assert.equal(source.indexOf('new FusesPlugin(', fuses + 1), -1, 'FusesPlugin is the last plugin registered');
});

test('the fuses plugin moves exactly the five named fuses and the packaged contract matches', async () => {
  const source = await appFile('forge.config.ts');
  const configured = Object.fromEntries(
    [...source.matchAll(/\[FuseV1Options\.([A-Za-z]+)\]:\s*(true|false)/g)].map((match) => [match[1] as string, match[2]]),
  );
  assert.deepEqual(configured, {
    RunAsNode: 'false',
    EnableNodeOptionsEnvironmentVariable: 'false',
    EnableNodeCliInspectArguments: 'false',
    EnableEmbeddedAsarIntegrityValidation: 'true',
    OnlyLoadAppFromAsar: 'true',
  });
  // The other three fuse options stay unset in the config, so @electron/fuses
  // writes them as inherited from the shipped Electron binary.
  const reference = {
    EnableCookieEncryption: FUSE_STATE_VALUES.disabled,
    LoadBrowserProcessSpecificV8Snapshot: FUSE_STATE_VALUES.disabled,
    GrantFileProtocolExtraPrivileges: FUSE_STATE_VALUES.enabled,
  };
  const states = {
    ...reference,
    RunAsNode: FUSE_STATE_VALUES.disabled,
    EnableNodeOptionsEnvironmentVariable: FUSE_STATE_VALUES.disabled,
    EnableNodeCliInspectArguments: FUSE_STATE_VALUES.disabled,
    EnableEmbeddedAsarIntegrityValidation: FUSE_STATE_VALUES.enabled,
    OnlyLoadAppFromAsar: FUSE_STATE_VALUES.enabled,
  };
  assert.deepEqual(verifyFuseStates(states, reference), []);
  assert.equal(FUSE_CONTRACT.RunAsNode, 'disabled');
  assert.equal(FUSE_CONTRACT.EnableEmbeddedAsarIntegrityValidation, 'enabled');
  assert.equal(FUSE_CONTRACT.OnlyLoadAppFromAsar, 'enabled');
  assert.notDeepEqual(verifyFuseStates({ ...states, RunAsNode: FUSE_STATE_VALUES.enabled }, reference), []);
  // A fuse the built executable never reports, and inheritance drift, are failures.
  assert.equal(
    verifyFuseStates({}, {}).some((failure) => failure.includes('RunAsNode')),
    true,
  );
  assert.equal(
    verifyFuseStates({ ...states, GrantFileProtocolExtraPrivileges: FUSE_STATE_VALUES.disabled }, reference).some((failure) =>
      failure.includes('GrantFileProtocolExtraPrivileges'),
    ),
    true,
  );
});

test('Forge 8 uses the explicit .cjs main entry without a manifest repair shim', async () => {
  const packageJson = JSON.parse(await appFile('package.json')) as { main?: string };
  assert.equal(packageJson.main, PACKAGED_MANIFEST_MAIN);
  const forge = await appFile('forge.config.ts');
  assert.equal(forge.includes('beforeAsarMainEntryRepair'), false);
  assert.equal(forge.includes('packaged-main'), false);
});

test('a synthetic ASAR created by @electron/asar passes packaged-app verification', async () => {
  await withTempDir(async (dir) => {
    const app = path.join(dir, 'app');
    const asarPath = path.join(dir, 'app.asar');
    await writeSyntheticAppTree(app);
    await createPackage(app, asarPath);

    const header = readAsarHeader(asarPath);
    for (const entry of Object.values(PACKAGED_ENTRY_PATHS)) {
      assert.equal(asarEntryExists(header, entry), true, `${entry} must be listed by the ASAR reader`);
    }
    const manifest = JSON.parse(readAsarFileSync(asarPath, header, PACKAGED_ENTRY_PATHS.manifest).toString('utf8')) as {
      main: string;
      version: string;
    };
    assert.equal(manifest.main, PACKAGED_MANIFEST_MAIN);
    assert.equal(manifest.version, '0.1.0');
    assert.equal(packagedManifest({ asarPath })['version'], '0.1.0');
    assert.equal(
      readAsarFileSync(asarPath, header, PACKAGED_ENTRY_PATHS.rendererBundle).toString('utf8'),
      'globalThis.probe = true;\n',
    );
    assert.throws(() => readAsarFileSync(asarPath, header, '.webpack/main/absent.js'));

    const report = verifyPackagedApp({ asarPath });
    assert.deepEqual(report.failures, []);
    assert.equal(report.ok, true);
    assert.equal(report.manifestMain, PACKAGED_MANIFEST_MAIN);
    assert.equal(report.unpackedPresent, false);
  });
});

test('a wrong main entry or unpacked tree fails packaged-app verification', async () => {
  await withTempDir(async (dir) => {
    const build = async (name: string, options: SyntheticAppOptions): Promise<string> => {
      const app = path.join(dir, name, 'app');
      const asarPath = path.join(dir, name, 'app.asar');
      await writeSyntheticAppTree(app, options);
      await createPackage(app, asarPath);
      return asarPath;
    };

    const wrongMainValue = '.webpack/main';
    const wrongMain = verifyPackagedApp({
      asarPath: await build('wrong-main', { main: wrongMainValue }),
    });
    assert.equal(wrongMain.ok, false);
    assert.equal(wrongMain.manifestMain, wrongMainValue);
    assert.equal(
      wrongMain.failures.some((failure) => failure.includes('packaged manifest main')),
      true,
    );

    const good = await build('unpacked', {});
    await mkdir(`${good}.unpacked`, { recursive: true });
    const unpacked = verifyPackagedApp({ asarPath: good });
    assert.equal(unpacked.unpackedPresent, true);
    assert.equal(unpacked.ok, false);
    assert.equal(
      unpacked.failures.some((failure) => failure.includes('app.asar.unpacked')),
      true,
    );

    const absent = verifyPackagedApp({ asarPath: path.join(dir, 'never-built', 'app.asar') });
    assert.equal(absent.ok, false);
    assert.equal(
      absent.failures.some((failure) => failure.includes('does not exist')),
      true,
    );
  });
});

test('packaged renderer verifier accepts minified HTML but rejects a dev/network policy', () => {
  const good = productionRendererHtml();
  assert.deepEqual(verifyPackagedRendererDocument(good, DESKTOP_CSP), []);

  const devBuild = good.replace(DESKTOP_CSP, DESKTOP_DEV_CSP);
  const devFailures = verifyPackagedRendererDocument(devBuild, DESKTOP_CSP);
  assert.equal(devFailures.length > 0, true, 'the development policy must not ship');
  assert.equal(
    devFailures.some((failure) => failure.includes('loopback')),
    true,
  );

  const twoPolicies = good.replace(
    '<script',
    `<meta http-equiv="Content-Security-Policy" content="${DESKTOP_CSP}"><script`,
  );
  assert.equal(
    verifyPackagedRendererDocument(twoPolicies, DESKTOP_CSP).some((failure) => failure.includes('CSP meta elements')),
    true,
  );

  const remote = good.replace('<div id="root">', '<div id="root"><a href="https://example.invalid/x">x</a>');
  assert.equal(
    verifyPackagedRendererDocument(remote, DESKTOP_CSP).some((failure) => failure.includes('https://')),
    true,
  );

  const noScript = good.replace(/<script[^>]*><\/script>/, '');
  assert.equal(
    verifyPackagedRendererDocument(noScript, DESKTOP_CSP).some((failure) => failure.includes('bundled script')),
    true,
  );
});

test('missing final artwork is a supported fallback and supplied files wire all icon consumers', () => {
  const root = path.join('C:', 'repo');
  const runtime = path.join('C:', 'runtime');
  const missing = resolveIconAssets({ root, runtimeDirectory: runtime, exists: () => false });
  assert.equal(missing.usingFallback, true);
  assert.equal(packagerIconOption(missing), undefined);
  assert.equal(extraResourceOption(missing), undefined);
  assert.deepEqual(trayIconSource(missing), { kind: 'executable' });

  const windows = path.join(root, APP_ICON_ASSET_PATHS.windows);
  const runtimePng = path.join(runtime, 'app-icon.png');
  const supplied = resolveIconAssets({
    root,
    runtimeDirectory: runtime,
    exists: (file) => file === windows || file === runtimePng,
  });
  assert.equal(supplied.usingFallback, false);
  assert.equal(packagerIconOption(supplied), windows);
  assert.deepEqual(extraResourceOption(supplied), [runtimePng]);
  assert.deepEqual(trayIconSource(supplied), { kind: 'file', path: runtimePng });

  // A runtime PNG alone is enough for the runtime surfaces while the executable
  // icon stays Electron's default.
  const pngOnly = resolveIconAssets({ root, runtimeDirectory: runtime, exists: (file) => file === runtimePng });
  assert.equal(pngOnly.usingFallback, false);
  assert.equal(packagerIconOption(pngOnly), undefined);
  assert.deepEqual(extraResourceOption(pngOnly), [runtimePng]);
});

test('the icon seam names exactly the two stable artwork paths', async () => {
  assert.deepEqual(APP_ICON_ASSET_PATHS, { windows: 'assets/app-icon.ico', png: 'assets/app-icon.png' });
  assert.equal(PACKAGED_PNG_ASSET_NAME, 'app-icon.png');
  const source = await appFile(path.join('src', 'desktop', 'icon-asset.ts'));
  const quotedArtwork = new Set(
    [...source.matchAll(/'([^']*\.(?:png|ico|jpe?g|svg|gif|bmp|webp))'/gi)].map((match) => match[1] as string),
  );
  // Three references total: the two stable repo-relative paths plus the basename
  // the runtime PNG is copied under next to app.asar. Nothing else may appear.
  assert.deepEqual([...quotedArtwork].sort(), ['app-icon.png', 'assets/app-icon.ico', 'assets/app-icon.png']);
  for (const name of quotedArtwork) assert.match(name, /^(?:assets\/)?app-icon\.(?:ico|png)$/, `${name} is not product artwork`);
  assert.equal(/third.?party|electron\.png|default\.png/i.test(source), false);
});

test('artifact inspection excludes out/make from packaged apps and requires installer plus ZIP', async () => {
  await withTempDir(async (dir) => {
    const packaged = path.join(dir, 'AI Usage Hub-win32-x64');
    await mkdir(path.join(packaged, 'resources'), { recursive: true });
    await writeFile(path.join(packaged, 'AI Usage Hub.exe'), Buffer.from('exe'));
    await writeFile(path.join(packaged, 'resources', 'app.asar'), Buffer.from('asar'));

    const make = path.join(dir, 'make');
    await mkdir(path.join(make, 'squirrel.windows', 'x64'), { recursive: true });
    await mkdir(path.join(make, 'zip', 'win32', 'x64'), { recursive: true });
    await writeFile(path.join(make, 'squirrel.windows', 'x64', INSTALLER_FILE), Buffer.alloc(1_000_001));
    await writeFile(path.join(make, 'zip', 'win32', 'x64', 'portable.zip'), Buffer.alloc(1_000_001));
    // A loose exe beside app.asar under out/make must not read as a packaged app.
    await writeFile(path.join(make, 'AI Usage Hub.exe'), Buffer.from('exe'));
    await writeFile(path.join(make, 'app.asar'), Buffer.from('asar'));

    const artifacts = inspectBuildArtifacts({ outDirectory: dir, expectedInstallerName: INSTALLER_FILE });
    assert.deepEqual(artifacts.packagedApps, [packaged]);
    assert.equal(path.basename(artifacts.installer ?? ''), INSTALLER_FILE);
    assert.equal(path.extname(artifacts.zip ?? ''), '.zip');
    assert.deepEqual(artifacts.failures, []);
  });

  await withTempDir(async (dir) => {
    const artifacts = inspectBuildArtifacts({ outDirectory: dir });
    assert.equal(artifacts.packagedApps.length, 0);
    assert.equal(
      artifacts.failures.some((failure) => failure.includes('no packaged application directory')),
      true,
    );
    assert.equal(
      artifacts.failures.some((failure) => failure.includes('no installer')),
      true,
    );
    assert.equal(
      artifacts.failures.some((failure) => failure.includes('no portable ZIP')),
      true,
    );
  });
});
