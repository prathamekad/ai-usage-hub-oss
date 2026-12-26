/**
 * Application configuration.
 *
 * Defaults are chosen so the tool is useful with zero configuration:
 *  - database: <app data dir>/usage.db (per-platform conventional location);
 *  - ccusage: auto-discovered (see collectors/ccusage/locate.ts);
 *  - timezone: the host's IANA zone, passed explicitly to ccusage so day
 *    grouping is deterministic across runs;
 *  - offline: false, so ccusage can resolve pricing for models its local cache
 *    does not know yet (the cache itself is written by ccusage, not by us);
 *  - native local collectors (Claude Code, Cursor, Kiro, OpenCode, Cline/Roo):
 *    switchable per collector id via overrides or the comma-separated
 *    `AI_USAGE_HUB_ENABLE_COLLECTORS` / `AI_USAGE_HUB_DISABLE_COLLECTORS`.
 *
 * Everything can be overridden by CLI flags or environment variables; nothing
 * here writes to any AI CLI's configuration.
 */

import { homedir } from 'node:os';
import path from 'node:path';
import { detectLocalTimeZone } from './domain/grain.ts';

/** Native, read-only local history collectors that can be switched off individually. */
export const LOCAL_COLLECTOR_IDS = ['claude-code-local', 'cursor-local', 'kiro-local', 'opencode-local', 'cline-local'] as const;

export type LocalCollectorId = (typeof LOCAL_COLLECTOR_IDS)[number];

export type LocalCollectorToggles = Readonly<Partial<Record<LocalCollectorId, boolean>>>;

/**
 * Whether a local collector runs when neither an override nor the environment
 * names it. Every collector fails soft (`unavailable`) when its tool is absent.
 */
export const LOCAL_COLLECTORS_ENABLED_BY_DEFAULT = false;

export interface AppConfig {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly ccusagePath?: string;
  readonly offline: boolean;
  readonly timezone?: string;
  readonly agents?: readonly string[];
  readonly projectAliases: Readonly<Record<string, string>>;
  readonly hermesEnabled: boolean;
  readonly ccusageEnabled: boolean;
  /** Per-collector switches; a missing entry means `LOCAL_COLLECTORS_ENABLED_BY_DEFAULT`. */
  readonly localCollectors?: LocalCollectorToggles;
}

export const localCollectorEnabled = (config: Pick<AppConfig, 'localCollectors'>, id: LocalCollectorId): boolean =>
  config.localCollectors?.[id] ?? LOCAL_COLLECTORS_ENABLED_BY_DEFAULT;

export interface ConfigEnvironment {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
}

export const resolveDataDir = (environment: ConfigEnvironment = {}): string => {
  const env = environment.env ?? process.env;
  const home = environment.home ?? homedir();
  const platform = environment.platform ?? process.platform;

  const override = env['AI_USAGE_HUB_DATA'];
  if (override && override.trim().length > 0) return override.trim();

  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA'];
    if (localAppData && localAppData.trim().length > 0) {
      return path.join(localAppData, 'ai-usage-hub');
    }
  }
  const xdg = env['XDG_DATA_HOME'];
  const base = xdg && xdg.trim().length > 0 ? xdg : path.join(home, '.local', 'share');
  return path.join(base, 'ai-usage-hub');
};

export interface ConfigOverrides {
  readonly dbPath?: string;
  readonly dataDir?: string;
  readonly ccusagePath?: string;
  readonly offline?: boolean;
  readonly timezone?: string;
  readonly agents?: readonly string[];
  readonly hermesEnabled?: boolean;
  readonly ccusageEnabled?: boolean;
  readonly localCollectors?: LocalCollectorToggles;
}

const collectorIdList = (value: string | undefined): ReadonlySet<string> =>
  new Set((value ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter((entry) => entry.length > 0));

/**
 * Overrides win over the environment; within the environment a collector named
 * in `AI_USAGE_HUB_DISABLE_COLLECTORS` stays off even when it is also listed in
 * `AI_USAGE_HUB_ENABLE_COLLECTORS`.
 */
const resolveLocalCollectors = (env: NodeJS.ProcessEnv, overrides: LocalCollectorToggles = {}): LocalCollectorToggles => {
  const enabled = collectorIdList(env['AI_USAGE_HUB_ENABLE_COLLECTORS']);
  const disabled = collectorIdList(env['AI_USAGE_HUB_DISABLE_COLLECTORS']);
  const fromEnvironment = (id: LocalCollectorId): boolean => {
    if (disabled.has(id)) return false;
    return enabled.has(id) || LOCAL_COLLECTORS_ENABLED_BY_DEFAULT;
  };
  return Object.fromEntries(LOCAL_COLLECTOR_IDS.map((id) => [id, overrides[id] ?? fromEnvironment(id)]));
};

export const loadConfig = (environment: ConfigEnvironment = {}, overrides: ConfigOverrides = {}): AppConfig => {
  const env = environment.env ?? process.env;
  const dataDir = overrides.dataDir ?? resolveDataDir(environment);
  const envDb = env['AI_USAGE_HUB_DB'];
  const dbPath = overrides.dbPath ?? (envDb && envDb.trim().length > 0 ? envDb.trim() : path.join(dataDir, 'usage.db'));

  const envCcusage = env['AI_USAGE_HUB_CCUSAGE'];
  const ccusagePath = overrides.ccusagePath ?? (envCcusage && envCcusage.trim().length > 0 ? envCcusage.trim() : undefined);
  const envTz = env['AI_USAGE_HUB_TIMEZONE'];
  const timezone = overrides.timezone ?? (envTz && envTz.trim().length > 0 ? envTz.trim() : detectLocalTimeZone());
  const offline =
    overrides.offline ?? (env['AI_USAGE_HUB_OFFLINE'] === undefined ? false : env['AI_USAGE_HUB_OFFLINE'] !== '0');

  return {
    dataDir,
    dbPath,
    ...(ccusagePath === undefined ? {} : { ccusagePath }),
    offline,
    ...(timezone === undefined ? {} : { timezone }),
    ...(overrides.agents === undefined ? {} : { agents: overrides.agents }),
    projectAliases: {},
    hermesEnabled: overrides.hermesEnabled ?? true,
    ccusageEnabled: overrides.ccusageEnabled ?? true,
    localCollectors: resolveLocalCollectors(env, overrides.localCollectors),
  };
};
