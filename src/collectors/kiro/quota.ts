/**
 * Kiro locally observed credits (quota lane, read-only).
 *
 * Reports the credits this machine's Kiro session files recorded as one
 * `QuotaSnapshot` with unit `credits`. Kiro's plan allowance and remaining
 * balance are not stored locally, so both stay `not_provided`; the consumed
 * figure covers only sessions on this machine and is never converted to USD.
 * The same session reader as the history collector is used, so no sign-in or
 * account storage is opened.
 */

import { known, notProvided, unknown } from '../../domain/availability.ts';
import { withQuotaHash } from '../../domain/records.ts';
import type { QuotaSnapshot } from '../../domain/records.ts';
import { directoryExists, localEnvironment } from '../local-fs.ts';
import type { LocalEnvironmentOptions } from '../local-fs.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { CollectResult, CollectorContext, QuotaCollector } from '../types.ts';
import { kiroSessionsRoot } from './collector.ts';
import { readKiroSessions } from './reader.ts';

export const KIRO_CREDITS_QUOTA_ID = 'kiro-credits';
export const KIRO_CREDITS_WINDOW = 'local-observed-credits';

export interface KiroCreditsQuotaOptions extends LocalEnvironmentOptions {
  readonly maxSessions?: number;
  /** Overrides the observation time for deterministic tests. */
  readonly now?: () => Date;
}

export class KiroCreditsQuotaCollector implements QuotaCollector {
  readonly kind = 'quota' as const;
  readonly id = KIRO_CREDITS_QUOTA_ID;
  readonly description = 'Kiro credits consumed by sessions recorded on this machine (read-only; allowance not available locally).';
  readonly version = '0.1.0';
  readonly #options: KiroCreditsQuotaOptions;

  constructor(options: KiroCreditsQuotaOptions = {}) {
    this.#options = options;
  }

  async collect(context: CollectorContext): Promise<CollectResult<QuotaSnapshot>> {
    const root = kiroSessionsRoot(localEnvironment(context, this.#options));
    if (!directoryExists(root)) {
      return collectResult<QuotaSnapshot>('unavailable', [], [
        diagnostic('info', 'kiro_not_found', 'No Kiro sessions directory found (checked KIRO_HOME and ~/.kiro).'),
      ]);
    }
    const read = await readKiroSessions(root, this.#options.maxSessions);
    if (read.turns.length === 0 && read.failures.total === 0) {
      return collectResult<QuotaSnapshot>('empty', [], [
        diagnostic('info', 'kiro_credits_none', 'No Kiro credit usage recorded locally.'),
      ]);
    }
    // An unreadable amount or an unread session makes the total a guess, so it is withheld.
    const complete = read.failures.total === 0 && read.turns.every((turn) => turn.credits !== undefined);
    const total = read.turns.reduce((sum, turn) => sum + (turn.credits ?? 0), 0);
    const snapshot = withQuotaHash({
      sourceId: KIRO_CREDITS_QUOTA_ID,
      collectorId: KIRO_CREDITS_QUOTA_ID,
      provider: known('kiro'),
      account: notProvided<string>(),
      windowKind: KIRO_CREDITS_WINDOW,
      unit: 'credits',
      limitMode: notProvided<string>(),
      role: notProvided<string>(),
      allowance: notProvided<number>(),
      consumed: complete ? known(total) : unknown<number>(),
      remaining: notProvided<number>(),
      windowStart: notProvided<string>(),
      windowEnd: notProvided<string>(),
      resetAt: notProvided<string>(),
      resetIntervalSeconds: notProvided<number>(),
      provenance: 'exact_local',
      confidence: 'medium',
      observedAt: (this.#options.now?.() ?? new Date()).toISOString(),
    });
    const diagnostics = [
      diagnostic('info', 'kiro_credits_observed', complete
        ? `Observed ${total.toFixed(4)} Kiro credit(s) across ${read.sessions} local session(s); allowance and remaining credits are not recorded locally.`
        : `Read ${read.sessions} Kiro session(s), but the credit total is incomplete and was withheld.`),
    ];
    if (read.failures.total > 0) {
      diagnostics.push(diagnostic('warn', 'kiro_inputs_incomplete', `Some Kiro session files could not be read (${read.failures.describe()}).`));
    }
    return collectResult<QuotaSnapshot>(complete ? 'ok' : 'partial', [snapshot], diagnostics);
  }
}
