/**
 * Locating the `ccusage` executable.
 *
 * ccusage is our primary history engine, but it is not bundled: it is an
 * external tool the user installs (npm/bun/pnpm or a release binary). This
 * module resolves a candidate list deterministically and never installs,
 * updates or reconfigures anything.
 *
 * Resolution order:
 *  1. explicit path (app config / CLI flag);
 *  2. `AI_USAGE_HUB_CCUSAGE` environment variable;
 *  3. `ccusage`/`ccusage.exe`/`ccusage.cmd` on PATH;
 *  4. well-known install locations (npm global shims, ~/.local/bin);
 *  5. the npm npx cache (`_npx`), which is where `npx ccusage` leaves its
 *     platform binary - a convenience lookup, lowest priority.
 *
 * The caller validates the found candidate by running `ccusage --version`;
 * a candidate that fails validation falls through to the next one.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface CcusageLocation {
  readonly executable: string;
  readonly origin:
    | 'explicit'
    | 'env'
    | 'path'
    | 'npm-global'
    | 'local-bin'
    | 'npx-cache';
  /** True when the executable is a Windows command shim that needs cmd.exe. */
  readonly needsShell: boolean;
}

export interface LocatorEnvironment {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly fileExists?: (candidate: string) => boolean;
  readonly listDirectories?: (parent: string) => readonly string[];
  readonly explicitPath?: string;
}

const isFile = (candidate: string): boolean => {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
};

const listDirectories = (parent: string): readonly string[] => {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
};

const BINARY_NAMES = (platform: NodeJS.Platform): readonly string[] =>
  platform === 'win32' ? ['ccusage.exe', 'ccusage.cmd', 'ccusage'] : ['ccusage'];

const originForPath = (candidate: string, environment: Required<Pick<LocatorEnvironment, 'platform'>>): CcusageLocation['origin'] =>
  candidate.includes(`${path.sep}_npx${path.sep}`) || candidate.includes('/_npx/') ? 'npx-cache' : 'path';

export const findCcusageCandidates = (environment: LocatorEnvironment = {}): CcusageLocation[] => {
  const env = environment.env ?? process.env;
  const home = environment.home ?? homedir();
  const platform = environment.platform ?? process.platform;
  const exists = environment.fileExists ?? isFile;
  const directories = environment.listDirectories ?? listDirectories;

  const candidates: CcusageLocation[] = [];
  const push = (executable: string, origin: CcusageLocation['origin']): void => {
    const key = platform === 'win32' ? executable.toLowerCase() : executable;
    if (candidates.some((entry) => (platform === 'win32' ? entry.executable.toLowerCase() : entry.executable) === key)) {
      return;
    }
    candidates.push({ executable, origin, needsShell: /\.(cmd|bat)$/i.test(executable) });
  };

  const explicit = environment.explicitPath?.trim();
  if (explicit) {
    if (exists(explicit)) push(explicit, 'explicit');
    // An explicitly configured path that does not exist is reported by the
    // caller as a configuration error; do not silently fall through.
    return candidates;
  }

  const fromEnv = env['AI_USAGE_HUB_CCUSAGE']?.trim();
  if (fromEnv && exists(fromEnv)) push(fromEnv, 'env');

  // PATH lookup (deterministic: first match wins).
  const pathEntries = (env['PATH'] ?? '').split(path.delimiter).filter((entry) => entry.length > 0);
  for (const entry of pathEntries) {
    for (const name of BINARY_NAMES(platform)) {
      const candidate = path.join(entry, name);
      if (exists(candidate)) {
        push(candidate, 'path');
        break;
      }
    }
  }

  if (platform === 'win32') {
    const appData = env['APPDATA'];
    if (appData) {
      for (const name of BINARY_NAMES(platform)) {
        const candidate = path.join(appData, 'npm', name);
        if (exists(candidate)) push(candidate, 'npm-global');
      }
    }
  } else {
    for (const name of BINARY_NAMES(platform)) {
      const candidate = path.join(home, '.local', 'bin', name);
      if (exists(candidate)) push(candidate, 'local-bin');
    }
  }

  // npm npx cache: <cache>/_npx/<hash>/node_modules/@ccusage/<platform-pkg>/bin/ccusage[.exe]
  const npxRoots: string[] = [];
  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA'];
    if (localAppData) npxRoots.push(path.join(localAppData, 'npm-cache', '_npx'));
  }
  npxRoots.push(path.join(home, '.npm', '_npx'));

  for (const root of npxRoots) {
    for (const hash of directories(root)) {
      const scoped = path.join(root, hash, 'node_modules', '@ccusage');
      for (const platformPackage of directories(scoped)) {
        for (const name of BINARY_NAMES(platform)) {
          const candidate = path.join(scoped, platformPackage, 'bin', name);
          if (exists(candidate)) {
            push(candidate, originForPath(candidate, { platform }));
          }
        }
      }
    }
  }

  return candidates;
};

/** Best-effort single location (does not validate); primarily for diagnostics. */
export const locateCcusage = (environment: LocatorEnvironment = {}): CcusageLocation | undefined =>
  findCcusageCandidates(environment)[0];

export const describeLocation = (location: CcusageLocation): string => `${location.executable} (${location.origin})`;
