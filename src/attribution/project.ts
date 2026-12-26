/**
 * Project attribution.
 *
 * Rules:
 *  - We never read or store source-code contents to decide which project a
 *    session belongs to; attribution uses only structural metadata (git repo
 *    root, working directory) that the producing tool already records.
 *  - Raw paths can contain personal information, so the persisted identity is a
 *    hash of the canonicalized path plus a friendly label. The full path stays
 *    in the source system, never in our database.
 *  - Users can override the display label per project via `projectAliases`.
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ProjectIdentity } from '../domain/records.ts';

// Windows drive letters are case-insensitive; match both cases and lowercase.
const WINDOWS_DRIVE_RE = /^([A-Za-z]):/;

/**
 * Canonicalizes a path for hashing:
 *  - backslashes to forward slashes,
 *  - drive letters lowercased,
 *  - a leading home directory replaced with `~` so the same project hashes
 *    identically across machines/users,
 *  - trailing separators removed.
 */
export const canonicalizePath = (rawPath: string, home: string = homedir()): string => {
  let value = rawPath.trim().replace(/\\/g, '/');
  value = value.replace(WINDOWS_DRIVE_RE, (_, drive: string) => `${drive.toLowerCase()}:`);
  const normalizedHome = home.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalizedHome.length > 0 && value.toLowerCase().startsWith(normalizedHome.toLowerCase())) {
    value = `~${value.slice(normalizedHome.length)}`;
  }
  value = value.replace(/\/+$/, '');
  return value;
};

export const projectIdForPath = (rawPath: string, home?: string): string => {
  const canonical = canonicalizePath(rawPath, home);
  return `p_${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)}`;
};

const labelForPath = (rawPath: string, home: string = homedir()): string => {
  const canonical = canonicalizePath(rawPath, home);
  if (canonical === '~') return 'Home';
  const trimmed = rawPath.replace(/[\\/]+$/, '');
  const base = trimmed.split(/[\\/]/).pop();
  return base && base.length > 0 ? base : trimmed;
};

/**
 * Derives a project identity from the metadata a source exposes.
 *
 * `gitRepoRoot` is preferred over the session's working directory: it is
 * stable across subdirectories, so sessions in different subfolders of the
 * same repo attribute to the same project. A session with no repository
 * (a scratch directory) still gets an identity from its working directory, so
 * those sessions are attributed to a stable "no-repo" project rather than
 * becoming unattributable.
 */
export const projectIdentity = (
  options: { gitRepoRoot?: string | null; workingDirectory?: string | null; home?: string },
): ProjectIdentity | null => {
  const gitRepoRoot = options.gitRepoRoot?.trim();
  if (gitRepoRoot) {
    return {
      projectId: projectIdForPath(gitRepoRoot, options.home),
      label: labelForPath(gitRepoRoot, options.home),
      basis: 'git_repo_root',
    };
  }
  const workingDirectory = options.workingDirectory?.trim();
  if (workingDirectory) {
    return {
      projectId: projectIdForPath(workingDirectory, options.home),
      label: labelForPath(workingDirectory, options.home),
      basis: 'working_directory',
    };
  }
  return null;
};

/** Applies a user-defined alias to a project identity (never changes the id). */
export const applyAlias = (identity: ProjectIdentity, aliases: Readonly<Record<string, string>>): ProjectIdentity => {
  const alias = aliases[identity.projectId];
  if (!alias || alias.trim().length === 0) return identity;
  return { projectId: identity.projectId, label: alias.trim(), basis: 'user_alias' };
};

/** Normalizes a path for display only (shortens the home prefix). */
export const displayPath = (rawPath: string, home: string = homedir()): string => canonicalizePath(rawPath, home);

export const projectBasename = (rawPath: string): string => path.posix.basename(rawPath.replace(/\\/g, '/'));
