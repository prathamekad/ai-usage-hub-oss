/**
 * Cursor native history collector (read-only SQLite).
 *
 * Reads token counters Cursor recorded per assistant message in its global
 * `state.vscdb`. Cursor keeps billed usage server-side and often records no
 * local counters; such messages are reported in diagnostics and never turned
 * into estimated token counts.
 */

import path from 'node:path';
import { known, notProvided, unknown } from '../../domain/availability.ts';
import { COLLECTOR_PRIORITY } from '../../domain/records.ts';
import type { UsageRecord } from '../../domain/records.ts';
import { tokenCounts } from '../../domain/tokens.ts';
import { fileExists, localEnvironment, userConfigRoot } from '../local-fs.ts';
import type { LocalEnvironment, LocalEnvironmentOptions } from '../local-fs.ts';
import { buildLocalUsageRecords, localCollectResult } from '../local-usage.ts';
import type { LocalUsageEvent } from '../local-usage.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { CollectResult, CollectorContext, Diagnostic, HistoryCollector } from '../types.ts';
import { readCursorUsage } from './reader.ts';
import type { CursorReadResult, CursorRequest } from './reader.ts';

export const CURSOR_COLLECTOR_ID = 'cursor-local';

export interface CursorCollectorOptions extends LocalEnvironmentOptions {
  readonly rowLimit?: number;
  /** Overrides `recordedAt` for deterministic tests. */
  readonly recordedAt?: string;
}

export const cursorStateDbPath = (local: LocalEnvironment): string =>
  path.join(userConfigRoot(local), 'Cursor', 'User', 'globalStorage', 'state.vscdb');

const toEvent = (request: CursorRequest): LocalUsageEvent => ({
  agent: 'cursor',
  timestampMs: request.timestampMs,
  sessionId: request.composerId,
  model: request.model === undefined ? unknown<string>() : known(request.model),
  provider: unknown<string>(),
  channel: notProvided<string>(),
  project: null,
  tokens: tokenCounts({ input: known(request.inputTokens), output: known(request.outputTokens) }),
  estimatedCost: null,
});

const readDiagnostics = (read: CursorReadResult): Diagnostic[] => {
  const diagnostics = [
    diagnostic('info', 'cursor_messages_read', `Read ${read.assistantMessages} Cursor assistant message(s); ${read.requests.length} recorded token counters.`),
  ];
  if (read.unrecorded > 0) {
    diagnostics.push(diagnostic('info', 'cursor_token_counters_not_recorded', `${read.unrecorded} Cursor assistant message(s) have no locally recorded token counters; Cursor keeps billed usage server-side, so nothing was estimated.`));
  }
  if (read.invalid > 0) {
    diagnostics.push(diagnostic('warn', 'cursor_messages_skipped', `${read.invalid} Cursor assistant message(s) had unusable counters or timestamps and were skipped.`));
  }
  if (read.capped) {
    diagnostics.push(diagnostic('warn', 'cursor_row_limit_reached', 'The Cursor database exceeded the row limit; previous totals are retained.'));
  }
  return diagnostics;
};

export class CursorLocalCollector implements HistoryCollector {
  readonly kind = 'history' as const;
  readonly id = CURSOR_COLLECTOR_ID;
  readonly description = 'Cursor usage counters read from its local state database (read-only).';
  readonly version = '0.1.0';
  readonly #options: CursorCollectorOptions;

  constructor(options: CursorCollectorOptions = {}) {
    this.#options = options;
  }

  async collect(context: CollectorContext): Promise<CollectResult<UsageRecord>> {
    const stateDb = cursorStateDbPath(localEnvironment(context, this.#options));
    if (!fileExists(stateDb)) {
      return collectResult<UsageRecord>('unavailable', [], [
        diagnostic('info', 'cursor_not_found', 'No Cursor state database found under the user configuration directory.'),
      ]);
    }
    const read = readCursorUsage(stateDb, this.#options.rowLimit);
    if (!read.ok) {
      return collectResult<UsageRecord>('error', [], [
        diagnostic('warn', 'cursor_db_unreadable', `The Cursor state database could not be read (${read.reason}); previous totals are retained.`),
      ]);
    }
    if (!read.value.supported) {
      return collectResult<UsageRecord>('empty', [], [
        diagnostic('info', 'cursor_schema_unsupported', 'The Cursor state database has no recognised usage table.'),
      ]);
    }
    const records = buildLocalUsageRecords(
      { collectorId: CURSOR_COLLECTOR_ID, collectorPriority: COLLECTOR_PRIORITY[CURSOR_COLLECTOR_ID], provenance: 'exact_local', confidence: 'medium' },
      read.value.requests.map(toEvent),
      {
        ...(context.timeZone === undefined ? {} : { timeZone: context.timeZone }),
        ...(this.#options.recordedAt === undefined ? {} : { recordedAt: this.#options.recordedAt }),
      },
    );
    return localCollectResult(records, readDiagnostics(read.value), read.value.capped ? 1 : 0);
  }
}
