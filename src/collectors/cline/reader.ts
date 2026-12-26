/**
 * Read-only reader for Cline and Roo Code task histories.
 *
 * Both extensions keep one directory per task under the editor's
 * `globalStorage/<extension-id>/tasks/<taskId>/` (Cline's standalone builds use
 * `~/.cline/data/tasks`). Each model request appears in `ui_messages.json` as
 * a `say: "api_req_started"` entry whose `text` is a JSON document with
 * `tokensIn`, `tokensOut`, `cacheWrites`, `cacheReads`, `cost` and, in newer
 * versions, `apiProtocol`. Cline also writes `task_metadata.json` with
 * `model_usage` entries naming the model and provider used from a point in time.
 *
 * Only those fields are kept. The request text inside the same document, and
 * every other message, is parsed in memory and dropped.
 */

import path from 'node:path';
import { ReadFailureTally, findFiles, readJsonFile } from '../local-fs.ts';
import { asRecord, readString, readTimestampMs } from '../local-usage.ts';

export interface ClineTaskRoot {
  readonly agent: 'cline' | 'roo-code';
  readonly directory: string;
}

/** One `api_req_started` entry, before counter validation. */
export interface ClineRequest {
  readonly agent: ClineTaskRoot['agent'];
  readonly taskId: string;
  readonly timestampMs: number;
  readonly model: string | undefined;
  readonly provider: string | undefined;
  readonly tokensIn: unknown;
  readonly tokensOut: unknown;
  readonly cacheReads: unknown;
  readonly cacheWrites: unknown;
  readonly cost: unknown;
  readonly apiProtocol: string | undefined;
}

export interface ClineReadResult {
  readonly tasks: number;
  readonly requests: readonly ClineRequest[];
}

const UI_MESSAGES_BYTES = 64 * 1024 * 1024;
const METADATA_BYTES = 4 * 1024 * 1024;

interface ModelUse {
  readonly fromMs: number;
  readonly model: string | undefined;
  readonly provider: string | undefined;
}

const modelUsage = (taskDirectory: string): ModelUse[] => {
  const metadata = readJsonFile(path.join(taskDirectory, 'task_metadata.json'), METADATA_BYTES);
  const entries = metadata.ok ? asRecord(metadata.value)?.['model_usage'] : undefined;
  if (!Array.isArray(entries)) return [];
  return entries
    .map(asRecord)
    .flatMap((entry) => {
      const fromMs = readTimestampMs(entry?.['ts']);
      if (fromMs === undefined) return [];
      return [{ fromMs, model: readString(entry?.['model_id']), provider: readString(entry?.['model_provider_id']) }];
    })
    .sort((left, right) => left.fromMs - right.fromMs);
};

/** The model in use at `timestampMs`: the latest entry that started at or before it, else the first. */
const modelAt = (uses: readonly ModelUse[], timestampMs: number): ModelUse | undefined =>
  uses.filter((use) => use.fromMs <= timestampMs).at(-1) ?? uses[0];

const requestInfo = (message: unknown): { timestampMs: number; info: Record<string, unknown> } | undefined => {
  const entry = asRecord(message);
  if (entry?.['type'] !== 'say' || entry['say'] !== 'api_req_started' || typeof entry['text'] !== 'string') return undefined;
  const timestampMs = readTimestampMs(entry['ts']);
  if (timestampMs === undefined) return undefined;
  try {
    const info = asRecord(JSON.parse(entry['text']));
    return info === undefined ? undefined : { timestampMs, info };
  } catch {
    return undefined;
  }
};

export const readClineTasks = (root: ClineTaskRoot, failures: ReadFailureTally, maxTasks = 5_000): ClineReadResult => {
  const found = findFiles(root.directory, { include: (name) => name === 'ui_messages.json', maxDepth: 1, maxFiles: maxTasks });
  if (found.truncated) failures.add('capped');
  const requests: ClineRequest[] = [];
  for (const file of found.files) {
    const read = readJsonFile(file, UI_MESSAGES_BYTES);
    if (!read.ok) {
      failures.add(read.reason);
      continue;
    }
    if (!Array.isArray(read.value)) {
      failures.add('malformed');
      continue;
    }
    const taskDirectory = path.dirname(file);
    const taskId = path.basename(taskDirectory);
    const uses = modelUsage(taskDirectory);
    for (const { timestampMs, info } of read.value.flatMap((message) => requestInfo(message) ?? [])) {
      const use = modelAt(uses, timestampMs);
      requests.push({
        agent: root.agent,
        taskId,
        timestampMs,
        model: use?.model,
        provider: use?.provider,
        tokensIn: info['tokensIn'],
        tokensOut: info['tokensOut'],
        cacheReads: info['cacheReads'],
        cacheWrites: info['cacheWrites'],
        cost: info['cost'],
        apiProtocol: readString(info['apiProtocol']),
      });
    }
  }
  return { tasks: found.files.length, requests };
};
