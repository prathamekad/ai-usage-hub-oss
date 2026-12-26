/**
 * Kiro native history collector (read-only).
 *
 * Kiro records per-turn credits, the session model, its workspace and
 * timestamps, but no token counters. This collector stores daily and session
 * usage rows whose only measured value is the credit charge:
 *  - `actualCost` carries the credits with currency `CREDITS`. A credit is a
 *    Kiro settlement unit, not USD, so it is never converted, and the query
 *    layer keeps it out of every USD total;
 *  - every token counter stays `not_provided` and `estimatedCost` is null;
 *  - the project is a hash of the session's workspace path, never the path.
 */

import path from 'node:path';
import { known, notProvided, unknown } from '../../domain/availability.ts';
import { CREDITS_CURRENCY, money } from '../../domain/cost.ts';
import type { CostValue } from '../../domain/cost.ts';
import { COLLECTOR_PRIORITY } from '../../domain/records.ts';
import type { ProjectIdentity, UsageRecord } from '../../domain/records.ts';
import { emptyTokenCounts } from '../../domain/tokens.ts';
import { resolveProvider } from '../../attribution/provider.ts';
import { directoryExists, envPath, localEnvironment } from '../local-fs.ts';
import type { LocalEnvironment, LocalEnvironmentOptions } from '../local-fs.ts';
import { buildLocalUsageRecords, localCollectResult, localProject, modelMetric } from '../local-usage.ts';
import type { LocalUsageEvent } from '../local-usage.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { CollectResult, CollectorContext, Diagnostic, HistoryCollector } from '../types.ts';
import { readKiroSessions } from './reader.ts';
import type { KiroReadResult, KiroTurn } from './reader.ts';

export const KIRO_COLLECTOR_ID = 'kiro-local';

export const kiroSessionsRoot = (local: LocalEnvironment): string =>
  path.join(envPath(local, 'KIRO_HOME') ?? path.join(local.home, '.kiro'), 'sessions');

export const kiroCredits = (credits: number | undefined): CostValue =>
  credits === undefined
    ? money('actual', unknown<number>(), 'exact_local', 'unknown', { currency: CREDITS_CURRENCY, note: 'kiro_credits_unreadable' })
    : money('actual', known(credits), 'exact_local', 'high', { currency: CREDITS_CURRENCY, note: 'kiro_credits' });

const toEvent = (turn: KiroTurn, project: ProjectIdentity | null): LocalUsageEvent => ({
  agent: 'kiro',
  timestampMs: turn.timestampMs,
  sessionId: turn.sessionId,
  model: modelMetric(turn.model),
  provider: resolveProvider({ reported: unknown<string>(), agent: 'kiro', ...(turn.model === undefined ? {} : { model: turn.model }) }).provider,
  channel: notProvided<string>(),
  project,
  tokens: emptyTokenCounts(),
  estimatedCost: null,
  actualCost: kiroCredits(turn.credits),
});

const readDiagnostics = (read: KiroReadResult): Diagnostic[] => {
  const credited = read.turns.flatMap((turn) => (turn.credits === undefined ? [] : [turn.credits]));
  const credits = credited.reduce((sum, amount) => sum + amount, 0);
  const models = new Set(read.turns.flatMap((turn) => (turn.model === undefined ? [] : [turn.model])));
  const diagnostics = [
    diagnostic('info', 'kiro_sessions_read', `Read ${read.sessions} Kiro session(s) with ${read.turns.length} metered turn(s) across ${models.size} model(s).`),
  ];
  if (read.turns.length > 0) {
    diagnostics.push(diagnostic('info', 'kiro_token_counters_not_recorded', `Kiro recorded ${credits.toFixed(4)} credit(s) over ${credited.length} turn(s) but no token counters; credits are stored as CREDITS, never as tokens or USD.`));
  }
  if (read.liveSessions > 0) {
    diagnostics.push(diagnostic('info', 'kiro_live_credits', `${read.liveSessions} Kiro session(s) have no completed turn yet; their live credit split was used.`));
  }
  if (read.turns.some((turn) => turn.credits === undefined)) {
    diagnostics.push(diagnostic('warn', 'kiro_credits_unreadable', 'Some Kiro turns recorded a credit amount that could not be read; affected totals are unknown.'));
  }
  if (read.unmeteredTurns > 0) {
    diagnostics.push(diagnostic('info', 'kiro_turns_unmetered', `${read.unmeteredTurns} Kiro turn(s) recorded no credit amount and were skipped.`));
  }
  if (read.failures.total > 0) {
    diagnostics.push(diagnostic('warn', 'kiro_inputs_incomplete', `Some Kiro session files could not be read (${read.failures.describe()}).`));
  }
  return diagnostics;
};

export interface KiroCollectorOptions extends LocalEnvironmentOptions {
  /** Cap on session directories per collection (default 5,000). */
  readonly maxSessions?: number;
  /** Overrides `recordedAt` for deterministic tests. */
  readonly recordedAt?: string;
}

export class KiroLocalCollector implements HistoryCollector {
  readonly kind = 'history' as const;
  readonly id = KIRO_COLLECTOR_ID;
  readonly description = 'Kiro CLI and IDE credit usage read from local session files (read-only).';
  readonly version = '0.2.0';
  readonly #options: KiroCollectorOptions;

  constructor(options: KiroCollectorOptions = {}) {
    this.#options = options;
  }

  async collect(context: CollectorContext): Promise<CollectResult<UsageRecord>> {
    const local = localEnvironment(context, this.#options);
    const root = kiroSessionsRoot(local);
    if (!directoryExists(root)) {
      return collectResult<UsageRecord>('unavailable', [], [
        diagnostic('info', 'kiro_not_found', 'No Kiro sessions directory found (checked KIRO_HOME and ~/.kiro).'),
      ]);
    }
    const read = await readKiroSessions(root, this.#options.maxSessions);
    const projects = new Map<string, ProjectIdentity | null>();
    const projectOf = (workspacePath: string | undefined): ProjectIdentity | null => {
      if (workspacePath === undefined) return null;
      if (!projects.has(workspacePath)) {
        projects.set(workspacePath, localProject({ workingDirectory: workspacePath }, local.home, context.projectAliases));
      }
      return projects.get(workspacePath) ?? null;
    };
    const records = buildLocalUsageRecords(
      { collectorId: KIRO_COLLECTOR_ID, collectorPriority: COLLECTOR_PRIORITY[KIRO_COLLECTOR_ID], provenance: 'exact_local', confidence: 'high' },
      read.turns.map((turn) => toEvent(turn, projectOf(turn.workspacePath))),
      {
        ...(context.timeZone === undefined ? {} : { timeZone: context.timeZone }),
        ...(this.#options.recordedAt === undefined ? {} : { recordedAt: this.#options.recordedAt }),
      },
    );
    return localCollectResult(records, readDiagnostics(read), read.failures.total);
  }
}
