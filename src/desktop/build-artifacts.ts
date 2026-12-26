/**
 * D5 build-artifact inspection.
 *
 * Forge's `make` resolves whether or not it actually produced artifacts, and
 * the D1.1 wrapper already had to work around the CLI exiting before its async
 * work finished. So the build scripts never trust the return value: they look
 * at `out/` and report what is really there, and a missing installer or a
 * missing packaged tree is a non-zero exit.
 *
 * Pure file-system inspection, shared by scripts/make-desktop.mjs and the D5
 * tests, so the same rule decides "the build succeeded" in a test, in the
 * wrapper and in a manual run.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const MINIMUM_INSTALLER_BYTES = 1_000_000;
export const MINIMUM_ZIP_BYTES = 1_000_000;

export interface BuildArtifacts {
  /** Directories under out/ that look like a packaged application. */
  readonly packagedApps: readonly string[];
  /** The Windows installer, when the make step produced one. */
  readonly installer?: string;
  /** The retained portable ZIP, when the make step produced one. */
  readonly zip?: string;
  /** Extra artifacts worth naming in a report: nupkg, RELEASES, MSI. */
  readonly others: readonly string[];
  readonly failures: readonly string[];
}

const listDirectories = (directory: string): string[] =>
  existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(directory, entry.name))
    : [];

const listFiles = (directory: string): string[] => {
  if (!existsSync(directory)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(full));
    else found.push(full);
  }
  return found;
};

const sizeOf = (file: string): number => (existsSync(file) ? statSync(file).size : 0);

/**
 * Reads `out/` and answers three questions the D5 build scripts care about:
 * is there a packaged application, is there an installer, is the ZIP still
 * there. `expectedInstallerName` is the pinned artifact name, so a rename in
 * the maker config fails the build instead of passing quietly.
 */
export const inspectBuildArtifacts = (input: {
  readonly outDirectory: string;
  readonly expectedInstallerName?: string;
}): BuildArtifacts => {
  const failures: string[] = [];
  const packagedApps = listDirectories(input.outDirectory)
    .filter((directory) => {
      const name = path.basename(directory);
      if (name.toLowerCase() === 'make') return false;
      const executable = path.join(directory, 'AI Usage Hub.exe');
      const asar = path.join(directory, 'resources', 'app.asar');
      return existsSync(executable) && existsSync(asar);
    })
    .sort();
  if (packagedApps.length === 0) {
    failures.push(`no packaged application directory under ${input.outDirectory}`);
  }

  const makeDirectory = path.join(input.outDirectory, 'make');
  const makeFiles = listFiles(makeDirectory).sort();
  const installerCandidates = makeFiles.filter((file) => file.toLowerCase().endsWith('.exe'));
  const zipCandidates = makeFiles.filter((file) => file.toLowerCase().endsWith('.zip'));
  const others = makeFiles.filter((file) => !file.toLowerCase().endsWith('.exe') && !file.toLowerCase().endsWith('.zip'));

  const expectedName = input.expectedInstallerName ?? 'AI-Usage-Hub-Setup.exe';
  const installer = installerCandidates.find((file) => path.basename(file) === expectedName);
  if (installer === undefined) {
    failures.push(
      installerCandidates.length === 0
        ? `no installer (.exe) under ${makeDirectory}`
        : `no installer named ${expectedName}; found ${installerCandidates.map((file) => path.basename(file)).join(', ')}`,
    );
  } else if (sizeOf(installer) < MINIMUM_INSTALLER_BYTES) {
    failures.push(`installer ${installer} is only ${sizeOf(installer)} bytes`);
  }

  const zip = zipCandidates[0];
  if (zip === undefined) {
    failures.push(`no portable ZIP under ${makeDirectory}`);
  } else if (sizeOf(zip) < MINIMUM_ZIP_BYTES) {
    failures.push(`ZIP ${zip} is only ${sizeOf(zip)} bytes`);
  }

  return {
    packagedApps,
    ...(installer === undefined ? {} : { installer }),
    ...(zip === undefined ? {} : { zip }),
    others,
    failures,
  };
};

/** One-line-per-artifact report for a build log. */
export const describeBuildArtifacts = (artifacts: BuildArtifacts): readonly string[] => [
  ...artifacts.packagedApps.map((directory) => `packaged application: ${directory}`),
  ...(artifacts.installer === undefined ? [] : [`installer: ${artifacts.installer} (${sizeOf(artifacts.installer)} bytes)`]),
  ...(artifacts.zip === undefined ? [] : [`portable zip: ${artifacts.zip} (${sizeOf(artifacts.zip)} bytes)`]),
  ...artifacts.others.map((file) => `artifact: ${file} (${sizeOf(file)} bytes)`),
];

/**
 * Installer members that must never be removed by an uninstall, and the
 * configuration that would do it. D5 ships no uninstall cleanup at all, so this
 * is the guard that keeps a future `--squirrel-uninstall` shortcut cleanup from
 * reaching into the data directory.
 */
export const DATA_RETENTION_ENTRIES = [
  'usage.db',
  'usage.db-wal',
  'usage.db-shm',
  'desktop-settings.json',
  'desktop-secrets.bin',
] as const;

export type DataRetentionEntry = (typeof DATA_RETENTION_ENTRIES)[number];

/**
 * True when the data directory that the app actually uses is outside the
 * installation tree, which is what makes uninstall safe. Case-insensitive and
 * separator-tolerant, because Windows paths are.
 */
export const isOutsideInstallTree = (input: {
  readonly dataDirectory: string;
  readonly installDirectory: string;
}): boolean => {
  const normalize = (value: string): string => path.resolve(value).replace(/[\\/]+/g, path.sep).toLowerCase();
  const data = normalize(input.dataDirectory);
  const install = normalize(input.installDirectory);
  if (data === install) return false;
  return !data.startsWith(install.endsWith(path.sep) ? install : `${install}${path.sep}`);
};
