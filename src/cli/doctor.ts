/**
 * Preflight diagnostics for `ai-usage-hub doctor`.
 *
 * Nothing here creates, modifies or opens user data: the database path is only
 * stat'ed, and AI tools are detected by directory existence so no credential or
 * session file is ever read.
 */

import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.ts';

const MINIMUM_NODE_MAJOR = 24;

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  readonly id: 'node' | 'sqlite' | 'database' | 'web-bundle' | 'web-platform';
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface DetectedTool {
  readonly id: string;
  readonly name: string;
  readonly detected: boolean;
  readonly path?: string;
}

export interface DoctorReport {
  /** False when any check failed; warnings do not count. */
  readonly ok: boolean;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly checks: readonly DoctorCheck[];
  readonly tools: readonly DetectedTool[];
}

export interface DoctorOptions {
  readonly packageRoot: string;
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly nodeVersion?: string;
}

export const webUnsupportedReason = (platform: NodeJS.Platform, arch: string): string | undefined =>
  platform === 'win32' && arch === 'x64'
    ? undefined
    : `The web dashboard currently runs on Windows x64 only (this is ${platform} ${arch}). Use \`ai-usage-hub summary\` instead.`;

const checkNode = (version: string): DoctorCheck => ({
  id: 'node',
  status: Number.parseInt(version, 10) >= MINIMUM_NODE_MAJOR ? 'ok' : 'fail',
  detail: `Node ${version} (requires >= ${MINIMUM_NODE_MAJOR})`,
});

const checkSqlite = async (): Promise<DoctorCheck> => {
  try {
    await import('node:sqlite');
    return { id: 'sqlite', status: 'ok', detail: 'node:sqlite is available' };
  } catch {
    return { id: 'sqlite', status: 'fail', detail: 'node:sqlite is not available in this Node build' };
  }
};

const isWritable = (target: string): boolean => {
  try {
    accessSync(target, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/** `collect` creates missing directories, so the closest existing ancestor decides. */
const nearestExisting = (target: string): string => {
  let current = path.resolve(target);
  while (!existsSync(current) && path.dirname(current) !== current) current = path.dirname(current);
  return current;
};

const checkDatabase = (dbPath: string): DoctorCheck => {
  const exists = existsSync(dbPath);
  const directory = nearestExisting(path.dirname(path.resolve(dbPath)));
  const writable =
    statSync(directory, { throwIfNoEntry: false })?.isDirectory() === true &&
    isWritable(directory) &&
    (!exists || (statSync(dbPath).isFile() && isWritable(dbPath)));
  if (!writable) return { id: 'database', status: 'fail', detail: `${dbPath} is not writable` };
  const state = exists ? 'writable' : 'not created yet; `ai-usage-hub collect` creates it';
  return { id: 'database', status: 'ok', detail: `${dbPath} (${state})` };
};

const checkWebBundle = (packageRoot: string): DoctorCheck =>
  existsSync(path.join(packageRoot, 'web-dist', 'app.js'))
    ? { id: 'web-bundle', status: 'ok', detail: 'web-dist/app.js is built' }
    : { id: 'web-bundle', status: 'warn', detail: 'web-dist/app.js is missing; run `npm run web:build`' };

const checkWebPlatform = (platform: NodeJS.Platform, arch: string): DoctorCheck => {
  const reason = webUnsupportedReason(platform, arch);
  return reason === undefined
    ? { id: 'web-platform', status: 'ok', detail: 'web dashboard is supported on this platform' }
    : { id: 'web-platform', status: 'warn', detail: reason };
};

const appDataDirectory = (env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): string => {
  if (platform === 'win32') return env['APPDATA'] || path.join(home, 'AppData', 'Roaming');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support');
  return env['XDG_CONFIG_HOME'] || path.join(home, '.config');
};

const detectTools = (env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): DetectedTool[] => {
  const inHome = (...segments: string[]): string => path.join(home, ...segments);
  const appData = appDataDirectory(env, home, platform);
  const xdgData = env['XDG_DATA_HOME'] || inHome('.local', 'share');
  const hermesOverrides = (env['HERMES_HOME'] ?? '').split(',').map((entry) => entry.trim());
  const localAppData = platform === 'win32' ? env['LOCALAPPDATA'] : undefined;

  const candidates: ReadonlyArray<readonly [id: string, name: string, paths: ReadonlyArray<string | undefined>]> = [
    ['claude-code', 'Claude Code', [env['CLAUDE_CONFIG_DIR'], inHome('.claude'), inHome('.config', 'claude')]],
    ['codex', 'Codex', [env['CODEX_HOME'], inHome('.codex')]],
    [
      'hermes',
      'Hermes',
      [
        ...hermesOverrides,
        localAppData && path.join(localAppData, 'hermes'),
        inHome('.hermes'),
        path.join(xdgData, 'hermes'),
        platform === 'darwin' ? path.join(appData, 'hermes') : undefined,
      ],
    ],
    ['cursor', 'Cursor', [inHome('.cursor'), path.join(appData, 'Cursor')]],
    ['kiro', 'Kiro', [inHome('.kiro'), path.join(appData, 'Kiro')]],
    ['opencode', 'OpenCode', [path.join(xdgData, 'opencode'), inHome('.config', 'opencode')]],
    ['cline', 'Cline', [inHome('.cline'), path.join(appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev')]],
    ['antigravity', 'Antigravity', [inHome('.gemini', 'antigravity'), inHome('.antigravity')]],
  ];

  return candidates.map(([id, name, paths]) => {
    const found = paths.find((candidate) => candidate !== undefined && candidate !== '' && existsSync(candidate));
    return found === undefined ? { id, name, detected: false } : { id, name, detected: true, path: found };
  });
};

export const runDoctor = async (options: DoctorOptions): Promise<DoctorReport> => {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const config = loadConfig({ env, home, platform }, options.dataDir === undefined ? {} : { dataDir: options.dataDir });
  const checks = [
    checkNode(options.nodeVersion ?? process.versions.node),
    await checkSqlite(),
    checkDatabase(config.dbPath),
    checkWebBundle(options.packageRoot),
    checkWebPlatform(platform, options.arch ?? process.arch),
  ];

  return {
    ok: checks.every((check) => check.status !== 'fail'),
    dataDir: config.dataDir,
    dbPath: config.dbPath,
    checks,
    tools: detectTools(env, home, platform),
  };
};

export const formatDoctorReport = (report: DoctorReport): string =>
  [
    'AI Usage Hub doctor',
    '',
    ...report.checks.map((check) => `  ${check.status.padEnd(4)}  ${check.id.padEnd(12)}  ${check.detail}`),
    '',
    'AI tools (directory presence only, contents are not read):',
    ...report.tools.map((tool) => `  ${tool.name.padEnd(12)}  ${tool.path ?? 'not found'}`),
    '',
    report.ok ? 'Ready.' : 'Fix the failed checks above, then run doctor again.',
  ].join('\n');
