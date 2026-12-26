/**
 * Hermes history collector (direct, read-only).
 *
 * Why this exists alongside ccusage (see docs/hermes-investigation.md):
 * ccusage's Hermes adapter only finds `$HERMES_HOME/state.db` or
 * `~/.hermes/state.db`, and Hermes on Windows keeps its state under
 * `%LOCALAPPDATA%\hermes`. Rather than depending on an environment variable
 * being present in every process that runs a collection, this collector reads
 * the database directly with a documented, read-only query over the same
 * columns ccusage uses - so Hermes history is available even when ccusage is
 * not installed at all. When ccusage *is* available, its Hermes output is
 * cross-checked and deprioritized in favour of this exact-local source.
 */

import { canonicalizePath } from '../../attribution/project.ts';
import type { Diagnostic } from '../types.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { CollectResult, CollectorContext, HistoryCollector } from '../types.ts';
import type { UsageRecord } from '../../domain/records.ts';
import { resolveHermesHomes } from './discovery.ts';
import type { DiscoveryEnvironment, HermesHome } from './discovery.ts';
import { readSessionRows } from './reader.ts';
import { normalizeHermesSessions } from './normalize.ts';
import type { HermesSessionRow } from './reader.ts';

export const HERMES_COLLECTOR_VERSION = '0.1.0';

export interface HermesCollectorOptions {
  /** Injectable for tests: discovery environment overrides. */
  readonly discovery?: DiscoveryEnvironment;
  /** Fails the collection when discovery itself throws (default: swallow into diagnostics). */
  readonly strict?: boolean;
}

export class HermesStateDbCollector implements HistoryCollector {
  readonly kind = 'history' as const;
  readonly id = 'hermes-statedb';
  readonly description = 'Hermes Agent session usage read directly from its local state database (read-only).';
  readonly version = HERMES_COLLECTOR_VERSION;
  readonly #options: HermesCollectorOptions;

  constructor(options: HermesCollectorOptions = {}) {
    this.#options = options;
  }

  async collect(context: CollectorContext): Promise<CollectResult<UsageRecord>> {
    const diagnostics: Diagnostic[] = [];

    let homes: readonly HermesHome[];
    try {
      homes = resolveHermesHomes({
        ...(this.#options.discovery ?? {}),
        ...(context.home === undefined ? {} : { home: context.home }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return collectResult<UsageRecord>('error', [], [
        diagnostic('error', 'hermes_discovery_failed', `Hermes discovery failed: ${message}`),
      ]);
    }

    if (homes.length === 0) {
      return collectResult<UsageRecord>('unavailable', [], [
        diagnostic(
          'info',
          'hermes_state_db_not_found',
          'No Hermes state database found (checked HERMES_HOME, %LOCALAPPDATA%\\hermes, ~/.hermes, profile directories).',
        ),
      ]);
    }

    const rows: HermesSessionRow[] = [];
    const seenSessionIds = new Set<string>();
    let duplicateSessions = 0;
    const collectedHomes: string[] = [];
    let failedHomes = 0;

    for (const home of homes) {
      const read = readSessionRows(home.stateDbPath);
      diagnostics.push(...read.diagnostics.map((entry) => ({ ...entry })));
      if (read.diagnostics.some((entry) => entry.level === 'error')) {
        failedHomes += 1;
        continue;
      }
      collectedHomes.push(describeHome(home, context.home));

      for (const row of read.rows) {
        if (seenSessionIds.has(row.sessionId)) {
          duplicateSessions += 1;
          continue;
        }
        seenSessionIds.add(row.sessionId);
        rows.push(row);
      }
      if (read.skippedZeroUsage > 0) {
        diagnostics.push(
          diagnostic(
            'info',
            'hermes_zero_usage_rows_skipped',
            `${read.skippedZeroUsage} Hermes session row(s) with no tokens and no recorded cost were skipped.`,
          ),
        );
      }
    }

    if (collectedHomes.length === 0) {
      return collectResult<UsageRecord>('error', [], diagnostics);
    }

    diagnostics.push(
      diagnostic('info', 'hermes_state_dbs_used', `Read Hermes state databases: ${collectedHomes.join(', ')}`),
    );
    if (duplicateSessions > 0) {
      diagnostics.push(
        diagnostic(
          'info',
          'hermes_duplicate_sessions_skipped',
          `${duplicateSessions} duplicate Hermes session row(s) across state databases were skipped; first occurrence won.`,
        ),
      );
    }

    // Deduplicate raw sessions across all discovered databases before daily
    // aggregation. This makes first-home-wins explicit for duplicate session IDs
    // while allowing legitimate daily buckets to span multiple homes/profiles.
    const records = normalizeHermesSessions(rows, {
      ...(context.timeZone === undefined ? {} : { timeZone: context.timeZone }),
      ...(context.home === undefined ? {} : { home: context.home }),
      ...(context.projectAliases === undefined ? {} : { projectAliases: context.projectAliases }),
    });

    // Pruning is only safe on a complete snapshot. Any discovered-home read
    // failure makes the result partial even when other homes produced records.
    const status =
      failedHomes > 0 ? 'partial' : records.length === 0 ? 'empty' : 'ok';
    return collectResult<UsageRecord>(status, records, diagnostics);
  }
}

const describeHome = (home: HermesHome, userHome: string | undefined): string => {
  const described = userHome ? canonicalizePath(home.directory, userHome) : canonicalizePath(home.directory);
  return home.profile ? `${described} (profile ${home.profile})` : described;
};
