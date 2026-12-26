/**
 * Cline / Roo Code native history collector (read-only).
 *
 * Counter mapping for an `api_req_started` entry:
 *  - `tokensOut` -> output; `cacheReads` -> cacheRead; `cacheWrites` -> cacheWrite.
 *  - `tokensIn` -> input. With `apiProtocol: "openai"` the extensions record
 *    the provider's prompt total, which already includes cached tokens, so the
 *    cache counters are subtracted to keep `input` uncached (an impossible
 *    negative result makes input unknown). Without `apiProtocol`, or with
 *    `"anthropic"`, `tokensIn` is already uncached.
 *  - Absent cache counters read as 0: both extensions initialise them to 0
 *    and only very old builds omit them.
 *  - `cost` is the extension's own price estimate; a recorded 0 is unknown, not free.
 * Entries without `tokensIn`/`tokensOut` are requests that never completed and are skipped.
 */

import path from 'node:path';
import { known, unknown } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import { COLLECTOR_PRIORITY } from '../../domain/records.ts';
import type { UsageRecord } from '../../domain/records.ts';
import { tokenCounts } from '../../domain/tokens.ts';
import type { TokenCounts } from '../../domain/tokens.ts';
import { ReadFailureTally, existingDirectories, localEnvironment, userConfigRoot } from '../local-fs.ts';
import type { LocalEnvironment, LocalEnvironmentOptions } from '../local-fs.ts';
import {
  buildLocalUsageRecords,
  hasUsage,
  localCollectResult,
  modelMetric,
  readAmount,
  readCount,
  recordedCost,
  reportedProvider,
} from '../local-usage.ts';
import type { LocalUsageEvent } from '../local-usage.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { CollectResult, CollectorContext, Diagnostic, HistoryCollector } from '../types.ts';
import { readClineTasks } from './reader.ts';
import type { ClineRequest, ClineTaskRoot } from './reader.ts';

export const CLINE_COLLECTOR_ID = 'cline-local';

/** VS Code-family editors that host the extensions' global storage. */
const EDITORS = ['Code', 'Code - Insiders', 'VSCodium', 'Cursor', 'Windsurf'] as const;

const EXTENSIONS: ReadonlyArray<{ readonly id: string; readonly agent: ClineTaskRoot['agent'] }> = [
  { id: 'saoudrizwan.claude-dev', agent: 'cline' },
  { id: 'rooveterinaryinc.roo-cline', agent: 'roo-code' },
];

export interface ClineCollectorOptions extends LocalEnvironmentOptions {
  readonly maxTasks?: number;
  /** Overrides `recordedAt` for deterministic tests. */
  readonly recordedAt?: string;
}

export const clineTaskRoots = (local: LocalEnvironment): ClineTaskRoot[] => {
  const configRoot = userConfigRoot(local);
  const candidates: ClineTaskRoot[] = [
    ...EDITORS.flatMap((editor) => EXTENSIONS.map((extension) => ({
      agent: extension.agent,
      directory: path.join(configRoot, editor, 'User', 'globalStorage', extension.id, 'tasks'),
    }))),
    { agent: 'cline', directory: path.join(local.home, '.cline', 'data', 'tasks') },
  ];
  const existing = new Set(existingDirectories(candidates.map((candidate) => candidate.directory)));
  return candidates.filter((candidate) => existing.has(candidate.directory));
};

const cacheCounter = (value: unknown): number | undefined => (value === undefined || value === null ? 0 : readCount(value));

const requestTokens = (request: ClineRequest): TokenCounts | 'pending' | 'invalid' => {
  if (request.tokensIn === undefined && request.tokensOut === undefined) return 'pending';
  const tokensIn = readCount(request.tokensIn);
  const output = readCount(request.tokensOut);
  const cacheRead = cacheCounter(request.cacheReads);
  const cacheWrite = cacheCounter(request.cacheWrites);
  if (tokensIn === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return 'invalid';
  const uncached = request.apiProtocol === 'openai' ? tokensIn - cacheRead - cacheWrite : tokensIn;
  const input: Metric<number> = uncached >= 0 ? known(uncached) : unknown<number>();
  return tokenCounts({ input, output: known(output), cacheRead: known(cacheRead), cacheWrite: known(cacheWrite) });
};

type RequestOutcome = LocalUsageEvent | 'skip' | 'invalid';

const toEvent = (request: ClineRequest): RequestOutcome => {
  const tokens = requestTokens(request);
  if (tokens === 'pending') return 'skip';
  if (tokens === 'invalid') return 'invalid';
  const estimatedCost = recordedCost(readAmount(request.cost), 'cline_recorded_cost');
  if (!hasUsage(tokens, estimatedCost)) return 'skip';
  return {
    agent: request.agent,
    timestampMs: request.timestampMs,
    sessionId: request.taskId,
    model: modelMetric(request.model),
    ...reportedProvider(request.provider),
    project: null,
    tokens,
    estimatedCost,
  };
};

export class ClineLocalCollector implements HistoryCollector {
  readonly kind = 'history' as const;
  readonly id = CLINE_COLLECTOR_ID;
  readonly description = 'Cline and Roo Code usage read from local extension task histories (read-only).';
  readonly version = '0.1.0';
  readonly #options: ClineCollectorOptions;

  constructor(options: ClineCollectorOptions = {}) {
    this.#options = options;
  }

  async collect(context: CollectorContext): Promise<CollectResult<UsageRecord>> {
    const roots = clineTaskRoots(localEnvironment(context, this.#options));
    if (roots.length === 0) {
      return collectResult<UsageRecord>('unavailable', [], [
        diagnostic('info', 'cline_not_found', 'No Cline or Roo Code task history found in VS Code-family editor storage or ~/.cline.'),
      ]);
    }

    const failures = new ReadFailureTally();
    const events: LocalUsageEvent[] = [];
    const seen = new Set<string>();
    let tasks = 0;
    let invalid = 0;
    for (const root of roots) {
      const read = readClineTasks(root, failures, this.#options.maxTasks);
      tasks += read.tasks;
      for (const request of read.requests) {
        const outcome = toEvent(request);
        if (outcome === 'invalid') invalid += 1;
        const key = `${request.agent}:${request.taskId}:${request.timestampMs}`;
        if (typeof outcome === 'string' || seen.has(key)) continue;
        seen.add(key);
        events.push(outcome);
      }
    }

    const diagnostics: Diagnostic[] = [
      diagnostic('info', 'cline_tasks_read', `Read ${tasks} Cline/Roo Code task(s) from ${roots.length} location(s); ${events.length} completed request(s).`),
    ];
    if (invalid > 0) {
      diagnostics.push(diagnostic('warn', 'cline_requests_skipped', `${invalid} request(s) had unusable token counters and were skipped.`));
    }
    if (failures.total > 0) {
      diagnostics.push(diagnostic('warn', 'cline_inputs_incomplete', `Some task histories could not be read (${failures.describe()}); previous totals are retained.`));
    }
    const records = buildLocalUsageRecords(
      { collectorId: CLINE_COLLECTOR_ID, collectorPriority: COLLECTOR_PRIORITY[CLINE_COLLECTOR_ID], provenance: 'exact_local', confidence: 'high' },
      events,
      {
        ...(context.timeZone === undefined ? {} : { timeZone: context.timeZone }),
        ...(this.#options.recordedAt === undefined ? {} : { recordedAt: this.#options.recordedAt }),
      },
    );
    return localCollectResult(records, diagnostics, failures.total);
  }
}
