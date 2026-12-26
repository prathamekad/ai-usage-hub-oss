/**
 * Claude Code native history collector (read-only, streamed).
 *
 * Reads the session logs Claude Code writes under `~/.claude/projects` (and
 * `~/.config/claude/projects`, or the roots named by `CLAUDE_CONFIG_DIR`)
 * without spawning ccusage. ccusage parses the same logs and keeps dedup
 * precedence (see `COLLECTOR_PRIORITY`), so this collector fills in Claude
 * history when ccusage is not installed and never double counts with it.
 */

import path from 'node:path';
import { COLLECTOR_PRIORITY } from '../../domain/records.ts';
import type { UsageRecord } from '../../domain/records.ts';
import { ReadFailureTally, envPath, existingDirectories, findFiles, forEachJsonLine, localEnvironment } from '../local-fs.ts';
import type { LocalEnvironment, LocalEnvironmentOptions } from '../local-fs.ts';
import { buildLocalUsageRecords, localCollectResult } from '../local-usage.ts';
import type { LocalUsageEvent } from '../local-usage.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { CollectResult, CollectorContext, Diagnostic, HistoryCollector } from '../types.ts';
import { parseClaudeLine } from './parse.ts';
import type { ClaudeLine, ClaudeLineContext } from './parse.ts';

export const CLAUDE_CODE_COLLECTOR_ID = 'claude-code-local';

export interface ClaudeCodeCollectorOptions extends LocalEnvironmentOptions {
  /** Cap on session log files per collection (default 10,000). */
  readonly maxFiles?: number;
  readonly maxLineBytes?: number;
  /** Overrides `recordedAt` for deterministic tests. */
  readonly recordedAt?: string;
}

export const claudeProjectRoots = (local: LocalEnvironment): string[] => {
  const configured = envPath(local, 'CLAUDE_CONFIG_DIR');
  const configRoots = configured === undefined
    ? [path.join(local.home, '.config', 'claude'), path.join(local.home, '.claude')]
    : configured.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  return existingDirectories(configRoots.map((root) => path.join(root, 'projects')));
};

interface ClaudeScan {
  readonly events: LocalUsageEvent[];
  readonly seen: Set<string>;
  readonly failures: ReadFailureTally;
  files: number;
  duplicates: number;
  invalid: number;
  malformed: number;
  oversized: number;
}

const keepLine = (scan: ClaudeScan, line: ClaudeLine): void => {
  if (line.kind === 'invalid') scan.invalid += 1;
  if (line.kind !== 'usage') return;
  if (line.dedupKey !== undefined && scan.seen.has(line.dedupKey)) {
    scan.duplicates += 1;
    return;
  }
  if (line.dedupKey !== undefined) scan.seen.add(line.dedupKey);
  scan.events.push(line.event);
};

const scanLog = async (scan: ClaudeScan, file: string, lineContext: ClaudeLineContext, maxLineBytes?: number): Promise<void> => {
  scan.files += 1;
  const read = await forEachJsonLine(file, (value) => keepLine(scan, parseClaudeLine(value, lineContext)), {
    mustContain: '"usage"',
    ...(maxLineBytes === undefined ? {} : { maxLineBytes }),
  });
  if (!read.ok) {
    scan.failures.add(read.reason);
    return;
  }
  scan.malformed += read.value.malformed;
  scan.oversized += read.value.oversized;
  if (read.value.truncated) scan.failures.add('capped');
};

const scanDiagnostics = (scan: ClaudeScan): Diagnostic[] => {
  const diagnostics = [
    diagnostic('info', 'claude_code_logs_read', `Read ${scan.files} Claude Code session log(s); ${scan.events.length} usage line(s) kept.`),
  ];
  if (scan.duplicates > 0) {
    diagnostics.push(diagnostic('info', 'claude_code_duplicate_lines_skipped', `${scan.duplicates} repeated streaming line(s) for an already counted response were skipped.`));
  }
  const skipped = scan.invalid + scan.malformed + scan.oversized;
  if (skipped > 0) {
    diagnostics.push(diagnostic('warn', 'claude_code_lines_skipped', `Skipped ${skipped} unusable log line(s) (malformed=${scan.malformed}, invalid_usage=${scan.invalid}, oversized=${scan.oversized}).`));
  }
  if (scan.failures.total > 0) {
    diagnostics.push(diagnostic('warn', 'claude_code_inputs_incomplete', `Some Claude Code logs could not be fully read (${scan.failures.describe()}); previous totals are retained.`));
  }
  return diagnostics;
};

export class ClaudeCodeLocalCollector implements HistoryCollector {
  readonly kind = 'history' as const;
  readonly id = CLAUDE_CODE_COLLECTOR_ID;
  readonly description = 'Claude Code usage read from its local session logs (read-only, streamed).';
  readonly version = '0.1.0';
  readonly #options: ClaudeCodeCollectorOptions;

  constructor(options: ClaudeCodeCollectorOptions = {}) {
    this.#options = options;
  }

  async collect(context: CollectorContext): Promise<CollectResult<UsageRecord>> {
    const local = localEnvironment(context, this.#options);
    const roots = claudeProjectRoots(local);
    if (roots.length === 0) {
      return collectResult<UsageRecord>('unavailable', [], [
        diagnostic('info', 'claude_code_not_found', 'No Claude Code projects directory found (checked CLAUDE_CONFIG_DIR, ~/.config/claude, ~/.claude).'),
      ]);
    }

    const scan: ClaudeScan = { events: [], seen: new Set(), failures: new ReadFailureTally(), files: 0, duplicates: 0, invalid: 0, malformed: 0, oversized: 0 };
    for (const root of roots) {
      const found = findFiles(root, { include: (name) => name.endsWith('.jsonl'), maxFiles: this.#options.maxFiles ?? 10_000 });
      if (found.truncated) scan.failures.add('capped');
      for (const file of found.files) {
        await scanLog(scan, file, {
          fallbackSessionId: path.basename(file, '.jsonl'),
          home: local.home,
          ...(context.projectAliases === undefined ? {} : { projectAliases: context.projectAliases }),
        }, this.#options.maxLineBytes);
      }
    }

    const records = buildLocalUsageRecords(
      { collectorId: CLAUDE_CODE_COLLECTOR_ID, collectorPriority: COLLECTOR_PRIORITY[CLAUDE_CODE_COLLECTOR_ID], provenance: 'exact_local', confidence: 'high' },
      scan.events,
      {
        ...(context.timeZone === undefined ? {} : { timeZone: context.timeZone }),
        ...(this.#options.recordedAt === undefined ? {} : { recordedAt: this.#options.recordedAt }),
      },
    );
    return localCollectResult(records, scanDiagnostics(scan), scan.failures.total);
  }
}
