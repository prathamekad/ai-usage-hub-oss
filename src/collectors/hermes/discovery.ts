/**
 * Hermes state-database discovery (read-only).
 *
 * Background (see docs/hermes-investigation.md): ccusage's Hermes adapter reads
 * `$HERMES_HOME/state.db`, falling back to `~/.hermes/state.db`. On Windows,
 * Hermes Agent stores its state under `%LOCALAPPDATA%\hermes`, so a ccusage run
 * that does not inherit `HERMES_HOME` finds nothing. This module resolves the
 * real locations from the filesystem; the ccusage collector re-uses it to set
 * `HERMES_HOME` for its child processes.
 *
 * Discovery is strictly read-only: candidate paths are only ever checked with
 * `stat`, and the database is opened read-only by the reader.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export type HermesHomeOrigin =
  | 'hermes_home_env'
  | 'local_app_data'
  | 'dot_hermes'
  | 'xdg_data_home'
  | 'macos_application_support'
  | 'profile';

export interface HermesHome {
  /** Directory that contains `state.db`. */
  readonly directory: string;
  readonly stateDbPath: string;
  readonly origin: HermesHomeOrigin;
  /** Profile name when the home belongs to a named Hermes profile. */
  readonly profile?: string;
}

export interface DiscoveryEnvironment {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly fileExists?: (candidate: string) => boolean;
  readonly listDirectories?: (parent: string) => readonly string[];
}

const defaultFileExists = (candidate: string): boolean => {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
};

const defaultListDirectories = (parent: string): readonly string[] => {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
};

const splitPaths = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

/** Candidate Hermes home directories, ordered from most to least explicit. */
export const candidateHermesHomes = (environment: DiscoveryEnvironment = {}): HermesHome[] => {
  const env = environment.env ?? process.env;
  const home = environment.home ?? homedir();
  const platform = environment.platform ?? process.platform;

  const candidates: Array<{ directory: string; origin: HermesHomeOrigin }> = [];

  for (const directory of splitPaths(env['HERMES_HOME'])) {
    candidates.push({ directory, origin: 'hermes_home_env' });
  }

  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA'];
    if (localAppData) {
      candidates.push({ directory: path.join(localAppData, 'hermes'), origin: 'local_app_data' });
    }
  }

  candidates.push({ directory: path.join(home, '.hermes'), origin: 'dot_hermes' });

  if (platform === 'darwin') {
    candidates.push({
      directory: path.join(home, 'Library', 'Application Support', 'hermes'),
      origin: 'macos_application_support',
    });
  } else {
    const xdgDataHome = env['XDG_DATA_HOME'];
    const base = xdgDataHome && xdgDataHome.length > 0 ? xdgDataHome : path.join(home, '.local', 'share');
    candidates.push({ directory: path.join(base, 'hermes'), origin: 'xdg_data_home' });
  }

  const seen = new Set<string>();
  const homes: HermesHome[] = [];
  const listDirectories = environment.listDirectories ?? defaultListDirectories;
  const fileExists = environment.fileExists ?? defaultFileExists;

  const push = (home_: HermesHome): void => {
    const key = process.platform === 'win32' ? home_.stateDbPath.toLowerCase() : home_.stateDbPath;
    if (seen.has(key)) return;
    seen.add(key);
    homes.push(home_);
  };

  for (const candidate of candidates) {
    const stateDbPath = path.join(candidate.directory, 'state.db');
    if (fileExists(stateDbPath)) {
      push({ directory: candidate.directory, stateDbPath, origin: candidate.origin });
    }
    // Named profiles keep their own state database under profiles/<name>/.
    for (const profile of listDirectories(path.join(candidate.directory, 'profiles'))) {
      const profileDb = path.join(candidate.directory, 'profiles', profile, 'state.db');
      if (fileExists(profileDb)) {
        push({
          directory: path.join(candidate.directory, 'profiles', profile),
          stateDbPath: profileDb,
          origin: 'profile',
          profile,
        });
      }
    }
  }

  return homes;
};

/**
 * Existing Hermes home directories, used to point ccusage at the right state
 * databases via its `HERMES_HOME` environment variable (comma-separated roots).
 * Returns an empty array when nothing was found - callers must not invent a path.
 */
export const resolveHermesHomes = (environment: DiscoveryEnvironment = {}): HermesHome[] => candidateHermesHomes(environment);

export const hermesHomeEnvValue = (homes: readonly HermesHome[]): string | undefined =>
  homes.length === 0 ? undefined : homes.map((home) => home.directory).join(',');

/** True when the path looks like a Hermes state DB we can open (existence only, no schema reads). */
export const looksLikeStateDb = (candidate: string): boolean => {
  if (!existsSync(candidate)) return false;
  try {
    const stat = statSync(candidate);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
};
