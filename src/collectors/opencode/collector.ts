/**
 * OpenCode native history collector (read-only).
 *
 * Token semantics follow what OpenCode records per assistant message:
 * `input` is uncached input, `reasoning` is separate from `output`, and
 * `cache.read` / `cache.write` are prompt-cache reads and writes. OpenCode's
 * `cost` is its own price estimate; a recorded 0 means either "free" or "no
 * price known", so it is stored as an unknown amount rather than as free.
 */

import path from 'node:path';
import { known, notProvided } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import { COLLECTOR_PRIORITY } from '../../domain/records.ts';
import type { UsageRecord } from '../../domain/records.ts';
import { tokenCounts } from '../../domain/tokens.ts';
import type { TokenCounts } from '../../domain/tokens.ts';
import { ReadFailureTally, existingDirectories, localAppData, localEnvironment, xdgDataHome } from '../local-fs.ts';
import type { LocalEnvironment, LocalEnvironmentOptions } from '../local-fs.ts';
import {
  buildLocalUsageRecords,
  hasUsage,
  localCollectResult,
  localProject,
  modelMetric,
  readAmount,
  readCount,
  readString,
  readTimestampMs,
  recordedCost,
  reportedProvider,
} from '../local-usage.ts';
import type { LocalUsageEvent } from '../local-usage.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { CollectResult, CollectorContext, Diagnostic, HistoryCollector } from '../types.ts';
import { readOpenCodeRoot } from './reader.ts';
import type { OpenCodeMessageFields } from './reader.ts';

export const OPENCODE_COLLECTOR_ID = 'opencode-local';

export interface OpenCodeCollectorOptions extends LocalEnvironmentOptions {
  readonly rowLimit?: number;
  readonly maxFiles?: number;
  /** Overrides `recordedAt` for deterministic tests. */
  readonly recordedAt?: string;
}

export const openCodeDataRoots = (local: LocalEnvironment): string[] => {
  const windowsRoot = localAppData(local);
  return existingDirectories([
    path.join(xdgDataHome(local), 'opencode'),
    windowsRoot === undefined ? undefined : path.join(windowsRoot, 'opencode'),
  ]);
};

const counter = (value: unknown): Metric<number> | undefined => {
  if (value === null || value === undefined) return notProvided<number>();
  const count = readCount(value);
  return count === undefined ? undefined : known(count);
};

type MessageOutcome = { readonly id: string; readonly event: LocalUsageEvent } | 'skip' | 'invalid';

const messageTokens = (fields: OpenCodeMessageFields): TokenCounts | undefined => {
  const input = counter(fields.input);
  const output = counter(fields.output);
  const reasoning = counter(fields.reasoning);
  const cacheRead = counter(fields.cacheRead);
  const cacheWrite = counter(fields.cacheWrite);
  if (input === undefined || output === undefined || reasoning === undefined || cacheRead === undefined || cacheWrite === undefined) {
    return undefined;
  }
  return tokenCounts({ input, output, reasoning, cacheRead, cacheWrite });
};

const toEvent = (fields: OpenCodeMessageFields, home: string, aliases?: Readonly<Record<string, string>>): MessageOutcome => {
  const role = readString(fields.role);
  if (role !== undefined && role !== 'assistant') return 'skip';
  const id = readString(fields.id);
  const timestampMs = readTimestampMs(fields.created);
  const tokens = messageTokens(fields);
  if (id === undefined || timestampMs === undefined || tokens === undefined) return 'invalid';

  const estimatedCost = recordedCost(readAmount(fields.cost), 'opencode_recorded_cost');
  if (!hasUsage(tokens, estimatedCost)) return 'skip';
  const root = readString(fields.root);
  return {
    id,
    event: {
      agent: 'opencode',
      timestampMs,
      sessionId: readString(fields.sessionId),
      model: modelMetric(fields.model),
      ...reportedProvider(fields.provider),
      // A non-repository session records the filesystem root as its "root".
      project: localProject({ gitRepoRoot: root === '/' ? undefined : root, workingDirectory: readString(fields.cwd) }, home, aliases),
      tokens,
      estimatedCost,
    },
  };
};

export class OpenCodeLocalCollector implements HistoryCollector {
  readonly kind = 'history' as const;
  readonly id = OPENCODE_COLLECTOR_ID;
  readonly description = 'OpenCode usage read from its local session storage (read-only).';
  readonly version = '0.1.0';
  readonly #options: OpenCodeCollectorOptions;

  constructor(options: OpenCodeCollectorOptions = {}) {
    this.#options = options;
  }

  async collect(context: CollectorContext): Promise<CollectResult<UsageRecord>> {
    const local = localEnvironment(context, this.#options);
    const roots = openCodeDataRoots(local);
    if (roots.length === 0) {
      return collectResult<UsageRecord>('unavailable', [], [
        diagnostic('info', 'opencode_not_found', 'No OpenCode data directory found (checked XDG_DATA_HOME, ~/.local/share and %LOCALAPPDATA%).'),
      ]);
    }

    const failures = new ReadFailureTally();
    const events: LocalUsageEvent[] = [];
    const seen = new Set<string>();
    let databases = 0;
    let files = 0;
    let invalid = 0;
    for (const root of roots) {
      const read = readOpenCodeRoot(root, failures, {
        ...(this.#options.rowLimit === undefined ? {} : { rowLimit: this.#options.rowLimit }),
        ...(this.#options.maxFiles === undefined ? {} : { maxFiles: this.#options.maxFiles }),
      });
      databases += read.databases;
      files += read.files;
      for (const fields of read.messages) {
        const outcome = toEvent(fields, local.home, context.projectAliases);
        if (outcome === 'invalid') invalid += 1;
        if (typeof outcome === 'string' || seen.has(outcome.id)) continue;
        seen.add(outcome.id);
        events.push(outcome.event);
      }
    }

    const diagnostics: Diagnostic[] = [
      diagnostic('info', 'opencode_storage_read', `Read ${databases} OpenCode database(s) and ${files} message file(s); ${events.length} assistant message(s) with usage.`),
    ];
    if (invalid > 0) {
      diagnostics.push(diagnostic('warn', 'opencode_messages_skipped', `${invalid} OpenCode message(s) had unusable token counters, ids or timestamps and were skipped.`));
    }
    if (failures.total > 0) {
      diagnostics.push(diagnostic('warn', 'opencode_inputs_incomplete', `Some OpenCode storage could not be fully read (${failures.describe()}); previous totals are retained.`));
    }
    const records = buildLocalUsageRecords(
      { collectorId: OPENCODE_COLLECTOR_ID, collectorPriority: COLLECTOR_PRIORITY[OPENCODE_COLLECTOR_ID], provenance: 'exact_local', confidence: 'high' },
      events,
      {
        ...(context.timeZone === undefined ? {} : { timeZone: context.timeZone }),
        ...(this.#options.recordedAt === undefined ? {} : { recordedAt: this.#options.recordedAt }),
      },
    );
    return localCollectResult(records, diagnostics, failures.total);
  }
}
