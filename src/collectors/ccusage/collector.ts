/**
 * ccusage history collector.
 *
 * Flow:
 *  1. locate a `ccusage` executable (config > env > PATH > known install dirs);
 *  2. validate it by running `--version`;
 *  3. detect which agents actually have data (one unified `daily --json` call);
 *  4. for each detected agent, run the focused `daily` and `session` reports;
 *  5. parse + normalize into usage records.
 *
 * Every step degrades explicitly: a missing binary is `unavailable`, a report
 * that fails to parse is an `error` with a diagnostic, an agent with no data is
 * simply absent. Nothing is ever synthesized.
 */

import { tmpdir } from 'node:os';
import type { Diagnostic } from '../types.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { CollectResult, CollectorContext, HistoryCollector, RunCommand } from '../types.ts';
import type { UsageRecord } from '../../domain/records.ts';
import { findCcusageCandidates } from './locate.ts';
import type { CcusageLocation } from './locate.ts';
import { runCommandDefault, sanitizeStderr } from './invoke.ts';
import { parseReportText } from './parse.ts';
import { normalizeReport } from './normalize.ts';
import { hermesHomeEnvValue, resolveHermesHomes } from '../hermes/discovery.ts';

export const CCUSAGE_COLLECTOR_VERSION = '0.1.0';

/** Agents ccusage 20.x exposes as focused subcommands. */
export const CCUSAGE_AGENTS = [
  'claude',
  'codex',
  'opencode',
  'amp',
  'droid',
  'codebuff',
  'hermes',
  'pi',
  'goose',
  'kilo',
  'copilot',
  'gemini',
  'antigravity',
  'kimi',
  'qwen',
  'openclaw',
  'grok',
  'zcode',
] as const;

export type CcusageAgent = (typeof CCUSAGE_AGENTS)[number];

export interface CcusageCollectorOptions {
  /** Explicit path to the ccusage executable. */
  readonly executablePath?: string;
  /** Use cached pricing instead of fetching (ccusage `--offline`). */
  readonly offline?: boolean;
  readonly timeoutMs?: number;
  /** Restrict collection to these agents. */
  readonly agents?: readonly string[];
  /** Skip agent data detection and run the given agents directly. */
  readonly skipDetection?: boolean;
}

interface AgentReportOutcome {
  readonly agent: string;
  readonly grain: 'daily' | 'session';
  readonly status: 'ok' | 'empty' | 'error';
  readonly records: readonly UsageRecord[];
  readonly diagnostics: readonly Diagnostic[];
}

export class CcusageHistoryCollector implements HistoryCollector {
  readonly kind = 'history' as const;
  readonly id = 'ccusage';
  readonly description = 'Historical CLI/agent usage read from ccusage JSON reports (read-only subprocess).';
  readonly version = CCUSAGE_COLLECTOR_VERSION;
  #upstreamVersion?: string;
  readonly #options: CcusageCollectorOptions;

  get upstreamVersion(): string | undefined {
    return this.#upstreamVersion;
  }

  constructor(options: CcusageCollectorOptions = {}) {
    this.#options = options;
  }

  async collect(context: CollectorContext): Promise<CollectResult<UsageRecord>> {
    const run = context.runCommand ?? runCommandDefault;
    const diagnostics: Diagnostic[] = [];

    const candidates = findCcusageCandidates({
      ...(this.#options.executablePath === undefined ? {} : { explicitPath: this.#options.executablePath }),
      ...(context.home === undefined ? {} : { home: context.home }),
    });

    if (candidates.length === 0) {
      return collectResult<UsageRecord>('unavailable', [], [
        diagnostic(
          'info',
          'ccusage_not_found',
          'ccusage executable not found (checked config path, AI_USAGE_HUB_CCUSAGE, PATH, npm global shims, npx cache).',
        ),
      ]);
    }

    const env = this.#buildEnv();
    const validated = await this.#validateCandidates(run, candidates, env, diagnostics);
    if (!validated) {
      return collectResult<UsageRecord>('unavailable', [], diagnostics);
    }

    const version = validated.version;
    this.#upstreamVersion = version;
    diagnostics.push(
      diagnostic('info', 'ccusage_located', `Using ccusage ${version ?? 'unknown version'} at ${validated.location.origin}.`),
    );

    const agents = await this.#resolveAgents(run, validated.location, env, diagnostics);
    if (agents.length === 0) {
      return collectResult<UsageRecord>('empty', [], [
        ...diagnostics,
        diagnostic('info', 'ccusage_no_agents_detected', 'ccusage reported no agent with local usage data.'),
      ]);
    }

    const records: UsageRecord[] = [];
    const outcomes: AgentReportOutcome[] = [];

    for (const agent of agents) {
      for (const grain of ['daily', 'session'] as const) {
        const outcome = await this.#runAgentReport(run, validated.location, agent, grain, env, context, version);
        outcomes.push(outcome);
        diagnostics.push(...outcome.diagnostics);
        records.push(...outcome.records);
      }
    }

    const okCount = outcomes.filter((outcome) => outcome.status === 'ok').length;
    const errorCount = outcomes.filter((outcome) => outcome.status === 'error').length;
    /**
     * Status rules:
     *  - every report failed                      -> error
     *  - no records, but some report failed       -> partial (the failure is not hidden as "empty")
     *  - no records, nothing failed               -> empty
     *  - records collected, but some report failed-> partial
     */
    const status =
      records.length === 0
        ? errorCount === 0
          ? 'empty'
          : errorCount === outcomes.length
            ? 'error'
            : 'partial'
        : errorCount > 0
          ? 'partial'
          : okCount > 0
            ? 'ok'
            : 'empty';

    return collectResult<UsageRecord>(status, records, diagnostics);
  }

  #buildEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, ...(extra ?? {}) };
    // Point ccusage at the Hermes state databases this machine actually has
    // (see docs/hermes-investigation.md). Never overrides an existing value
    // unless discovery found additional homes.
    const homes = resolveHermesHomes();
    const hermesHome = hermesHomeEnvValue(homes);
    if (hermesHome !== undefined) {
      env['HERMES_HOME'] = hermesHome;
    }
    return env;
  }

  async #validateCandidates(
    run: RunCommand,
    candidates: readonly CcusageLocation[],
    env: NodeJS.ProcessEnv,
    diagnostics: Diagnostic[],
  ): Promise<{ location: CcusageLocation; version?: string } | undefined> {
    for (const candidate of candidates) {
      const result = await run(candidate.executable, ['--version'], {
        env,
        cwd: tmpdir(),
        timeoutMs: 30_000,
      });
      if (result.errorCode === 'ENOENT') continue;
      if (result.exitCode === 0) {
        const match = /(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(result.stdout);
        return { location: candidate, ...(match?.[1] === undefined ? {} : { version: match[1] }) };
      }
      diagnostics.push(
        diagnostic(
          'warn',
          'ccusage_candidate_rejected',
          `Candidate ${candidate.origin} executable failed validation (exit ${result.exitCode ?? 'null'}).`,
        ),
      );
    }
    diagnostics.push(
      diagnostic('error', 'ccusage_validation_failed', 'No usable ccusage executable found among the candidates.'),
    );
    return undefined;
  }

  async #resolveAgents(
    run: RunCommand,
    location: CcusageLocation,
    env: NodeJS.ProcessEnv,
    diagnostics: Diagnostic[],
  ): Promise<readonly string[]> {
    const configured = this.#options.agents;
    if (configured !== undefined) return normalizeAgentList(configured);
    if (this.#options.skipDetection) return CCUSAGE_AGENTS.slice();

    const args = ['daily', '--json', ...this.#sharedArgs()];
    const result = await run(location.executable, args, { env, cwd: tmpdir(), timeoutMs: this.#options.timeoutMs ?? 120_000 });
    if (result.exitCode !== 0 || result.stdout.trim().length === 0) {
      diagnostics.push(
        diagnostic(
          'warn',
          'ccusage_detection_failed',
          `Agent detection via unified daily report failed (exit ${result.exitCode ?? 'null'}); sweeping all supported agents.`,
        ),
      );
      return CCUSAGE_AGENTS.slice();
    }
    const parsed = parseReportText(result.stdout);
    const detected = new Set<string>();
    for (const row of parsed.rows) {
      if (row.agent && row.agent !== 'all') detected.add(row.agent);
      for (const agent of row.metadataAgents ?? []) {
        if (agent !== 'all') detected.add(agent);
      }
    }
    if (detected.size === 0) {
      diagnostics.push(
        diagnostic(
          'info',
          'ccusage_detection_empty',
          'Unified daily report contained no agent rows; no per-agent reports will be run.',
        ),
      );
    }
    return CCUSAGE_AGENTS.filter((agent) => detected.has(agent));
  }

  #sharedArgs(): string[] {
    const args: string[] = [];
    if (this.#options.offline) args.push('--offline');
    return args;
  }

  async #runAgentReport(
    run: RunCommand,
    location: CcusageLocation,
    agent: string,
    grain: 'daily' | 'session',
    env: NodeJS.ProcessEnv,
    context: CollectorContext,
    version: string | undefined,
  ): Promise<AgentReportOutcome> {
    const args = [agent, grain, '--json', ...this.#sharedArgs()];
    if (context.timeZone) args.push('--timezone', context.timeZone);

    const result = await run(location.executable, args, {
      env,
      cwd: tmpdir(),
      timeoutMs: this.#options.timeoutMs ?? 120_000,
    });

    const diagnostics: Diagnostic[] = [];
    if (result.errorCode === 'ENOENT') {
      diagnostics.push(diagnostic('error', 'ccusage_spawn_failed', `Could not start ccusage for agent ${agent}.`));
      return { agent, grain, status: 'error', records: [], diagnostics };
    }
    if (result.timedOut) {
      diagnostics.push(diagnostic('error', 'ccusage_timeout', `ccusage ${agent} ${grain} timed out.`));
      return { agent, grain, status: 'error', records: [], diagnostics };
    }
    if (result.truncated) {
      diagnostics.push(
        diagnostic('error', 'ccusage_truncated', `ccusage ${agent} ${grain} exceeded the stdout safety limit; output was not parsed.`),
      );
      return { agent, grain, status: 'error', records: [], diagnostics };
    }
    if (result.exitCode !== 0) {
      const stderr = sanitizeStderr(result.stderr);
      diagnostics.push(
        diagnostic(
          'error',
          'ccusage_report_failed',
          `ccusage ${agent} ${grain} exited with code ${result.exitCode ?? 'null'}${stderr.length > 0 ? `: ${stderr}` : '.'}`,
        ),
      );
      return { agent, grain, status: 'error', records: [], diagnostics };
    }

    const parsed = parseReportText(result.stdout);
    diagnostics.push(...parsed.diagnostics);
    const parseFailed = parsed.diagnostics.some(
      (entry) => entry.level === 'error' && (entry.code === 'ccusage_invalid_json' || entry.code === 'ccusage_unrecognized_shape' || entry.code === 'ccusage_empty_output'),
    );
    if (parseFailed) {
      diagnostics.push(diagnostic('error', 'ccusage_parse_failed', `Could not parse ccusage ${agent} ${grain} output.`));
      return { agent, grain, status: 'error', records: [], diagnostics };
    }

    const normalized = normalizeReport(parsed, {
      agent,
      ...(version === undefined ? {} : { ccusageVersion: version }),
    });
    diagnostics.push(...normalized.diagnostics);

    const status: AgentReportOutcome['status'] = normalized.records.length === 0 ? 'empty' : 'ok';
    if (status === 'empty') {
      diagnostics.push(diagnostic('info', 'ccusage_agent_empty', `ccusage reported no ${grain} data for ${agent}.`));
    } else {
      diagnostics.push(
        diagnostic(
          'info',
          'ccusage_agent_ok',
          `ccusage ${agent} ${grain}: ${normalized.records.length} record(s).`,
        ),
      );
    }
    return { agent, grain, status, records: normalized.records, diagnostics };
  }
}

const normalizeAgentList = (agents: readonly string[]): readonly string[] => {
  const known = new Set<string>(CCUSAGE_AGENTS);
  return agents.map((agent) => agent.trim().toLowerCase()).filter((agent) => known.has(agent));
};
