/**
 * Claude Code session-log lines -> usage events.
 *
 * Claude Code appends one JSON object per line to
 * `<config>/projects/<encoded-cwd>/<session>.jsonl`. Only assistant entries
 * that carry `message.usage` are usage; everything else (user turns, tool
 * results, summaries) is ignored. From a usage line only these fields are
 * read: `timestamp`, `sessionId`, `cwd`, `requestId`, `costUSD`,
 * `message.id`, `message.model` and the `message.usage` counters. Message
 * content is never read.
 *
 * Counter mapping (Anthropic usage semantics):
 *  - `input_tokens`                -> input (uncached)
 *  - `output_tokens`               -> output
 *  - `cache_read_input_tokens`     -> cacheRead
 *  - `cache_creation_input_tokens` -> cacheWrite
 * The API reports absent or null cache counters when no cache activity
 * occurred, so those read as 0 (ccusage reads them the same way, which keeps
 * the two sources reconcilable). A present but invalid counter rejects the line.
 */

import { known, notProvided, unknown } from '../../domain/availability.ts';
import { usd } from '../../domain/cost.ts';
import { tokenCounts } from '../../domain/tokens.ts';
import { asRecord, hasUsage, localProject, readAmount, readCount, readString, readTimestampMs } from '../local-usage.ts';
import type { LocalUsageEvent } from '../local-usage.ts';

export interface ClaudeLineContext {
  /** Session id from the file name, used when a line omits `sessionId`. */
  readonly fallbackSessionId: string;
  readonly home: string;
  readonly projectAliases?: Readonly<Record<string, string>>;
}

export type ClaudeLine =
  | { readonly kind: 'usage'; readonly dedupKey: string | undefined; readonly event: LocalUsageEvent }
  | { readonly kind: 'ignored' }
  | { readonly kind: 'invalid' };

const IGNORED: ClaudeLine = { kind: 'ignored' };
const INVALID: ClaudeLine = { kind: 'invalid' };

/** Synthetic placeholder turns Claude Code writes locally without calling a model. */
const SYNTHETIC_MODEL = '<synthetic>';

const cacheCounter = (value: unknown): number | undefined => (value === undefined || value === null ? 0 : readCount(value));

export const parseClaudeLine = (value: unknown, context: ClaudeLineContext): ClaudeLine => {
  const entry = asRecord(value);
  const message = asRecord(entry?.['message']);
  const usage = asRecord(message?.['usage']);
  if (entry === undefined || message === undefined || usage === undefined) return IGNORED;

  const model = readString(message['model']);
  if (model === SYNTHETIC_MODEL) return IGNORED;

  const input = readCount(usage['input_tokens']);
  const output = readCount(usage['output_tokens']);
  const cacheRead = cacheCounter(usage['cache_read_input_tokens']);
  const cacheWrite = cacheCounter(usage['cache_creation_input_tokens']);
  const timestampMs = readTimestampMs(entry['timestamp']);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined ||
    timestampMs === undefined
  ) {
    return INVALID;
  }

  const tokens = tokenCounts({
    input: known(input),
    output: known(output),
    cacheRead: known(cacheRead),
    cacheWrite: known(cacheWrite),
  });
  const cost = readAmount(entry['costUSD']);
  const estimatedCost = cost === undefined ? null : usd('estimated', cost, 'estimated', 'medium', 'claude_code_cost_usd');
  if (!hasUsage(tokens, estimatedCost)) return IGNORED;

  const messageId = readString(message['id']);
  const requestId = readString(entry['requestId']);
  return {
    kind: 'usage',
    // Claude Code rewrites the same response on several lines while streaming;
    // message id + request id identifies one billed response (ccusage uses the same key).
    dedupKey: messageId !== undefined && requestId !== undefined ? `${messageId}:${requestId}` : undefined,
    event: {
      agent: 'claude',
      timestampMs,
      sessionId: readString(entry['sessionId']) ?? context.fallbackSessionId,
      model: model === undefined ? unknown<string>() : known(model),
      provider: unknown<string>(),
      channel: notProvided<string>(),
      project: localProject({ workingDirectory: readString(entry['cwd']) }, context.home, context.projectAliases),
      tokens,
      estimatedCost,
    },
  };
};
