/**
 * Read-only reader for Kiro session stores.
 *
 * Kiro CLI and Kiro IDE both write event-sourced sessions to
 * `~/.kiro/sessions/<workspace-hash>/sess_<id>/` (honouring `KIRO_HOME`):
 *  - `session.json`: session metadata, of which only `modelId`,
 *    `workspacePaths[0]`, `createdAt` and `lastModifiedAt` are read;
 *  - `messages.jsonl`: append-only events. Only two kinds are parsed:
 *    - `usage_summary` (one per completed turn): the timestamp, `executionId`
 *      and the `promptTurnSummaries[].usage` amounts whose unit is `credit`;
 *    - `session_metadata` with key `creditSplit`: the live
 *      `{ main, delegated, auxiliary }` credit split Kiro maintains while a
 *      turn is still running. It is used only for a session that has no
 *      `usage_summary` yet, so a completed turn is never counted twice.
 *
 * Kiro meters turns in credits and records no token counters. Nothing outside
 * the sessions directory is opened: Kiro's sign-in state lives elsewhere and
 * is never read, and credential-like file names are skipped by `findFiles`.
 * The workspace path is handed to the caller for hashing and never persisted.
 */

import path from 'node:path';
import { ReadFailureTally, findFiles, forEachJsonLine, readJsonFile } from '../local-fs.ts';
import { asRecord, readAmount, readString, readTimestampMs } from '../local-usage.ts';

export interface KiroTurn {
  readonly sessionId: string;
  readonly executionId: string;
  readonly timestampMs: number;
  readonly model: string | undefined;
  /** Raw workspace path from `session.json`; callers must hash it before storing anything. */
  readonly workspacePath: string | undefined;
  /** Credits charged; undefined when a credit amount was recorded but is unusable. */
  readonly credits: number | undefined;
  /** True for the in-progress `creditSplit` fallback of a session with no completed turn yet. */
  readonly live: boolean;
}

export interface KiroReadResult {
  readonly sessions: number;
  readonly turns: readonly KiroTurn[];
  /** Sessions represented only by their live `creditSplit`. */
  readonly liveSessions: number;
  /** `usage_summary` events that recorded no credit-unit amount at all. */
  readonly unmeteredTurns: number;
  readonly failures: ReadFailureTally;
}

const SESSION_METADATA_BYTES = 1024 * 1024;

interface SessionInfo {
  readonly model: string | undefined;
  readonly workspacePath: string | undefined;
  /** Fallback time for a live credit split whose event carries no timestamp. */
  readonly lastActivityMs: number | undefined;
}

/** Metadata is informational; a missing or broken file only leaves model, project and fallback time unknown. */
const sessionInfo = (sessionDirectory: string): SessionInfo => {
  const metadata = readJsonFile(path.join(sessionDirectory, 'session.json'), SESSION_METADATA_BYTES);
  const record = metadata.ok ? asRecord(metadata.value) : undefined;
  const workspaces = record?.['workspacePaths'];
  return {
    model: readString(record?.['modelId']),
    workspacePath: Array.isArray(workspaces) ? readString(workspaces[0]) : undefined,
    lastActivityMs: readTimestampMs(record?.['lastModifiedAt']) ?? readTimestampMs(record?.['createdAt']),
  };
};

type Credits = { readonly credits: number | undefined } | 'none';

/** Credits charged for one completed turn; `none` when the turn recorded no credit amount. */
const turnCredits = (payload: Record<string, unknown>): Credits => {
  const summaries = payload['promptTurnSummaries'];
  if (!Array.isArray(summaries)) return 'none';
  const credited = summaries.map(asRecord).filter((summary) => summary?.['unit'] === 'credit');
  if (credited.length === 0) return 'none';
  const amounts = credited.map((summary) => readAmount(summary?.['usage']));
  if (!amounts.every((amount) => amount !== undefined)) return { credits: undefined };
  return { credits: amounts.reduce((sum, amount) => sum + amount, 0) };
};

const SPLIT_PARTS = ['main', 'delegated', 'auxiliary'] as const;

/** `main + delegated + auxiliary`; an absent part adds nothing, a present but unusable one makes the sum unusable. */
const splitCredits = (value: unknown): Credits => {
  const split = asRecord(value);
  if (split === undefined) return 'none';
  const parts = SPLIT_PARTS.map((part) => split[part]).filter((part) => part !== undefined && part !== null);
  if (parts.length === 0) return 'none';
  const amounts = parts.map(readAmount);
  if (!amounts.every((amount) => amount !== undefined)) return { credits: undefined };
  return { credits: amounts.reduce((sum, amount) => sum + amount, 0) };
};

interface SessionScan {
  readonly turns: KiroTurn[];
  readonly executions: Set<string>;
  live: { readonly credits: number | undefined; readonly timestampMs: number | undefined } | undefined;
  /** Any `usage_summary` at all, even an unusable one, rules out the live fallback. */
  sawSummary: boolean;
  unmetered: number;
}

const scanEvent = (value: unknown, sessionId: string, info: SessionInfo, scan: SessionScan): void => {
  const event = asRecord(value);
  const payload = asRecord(event?.['payload']);
  const timestampMs = readTimestampMs(event?.['timestamp']);
  if (payload?.['type'] === 'session_metadata' && payload['key'] === 'creditSplit') {
    const split = splitCredits(payload['value']);
    // The split is cumulative, so the latest one in the append-only log wins.
    if (split !== 'none') scan.live = { credits: split.credits, timestampMs };
    return;
  }
  if (payload?.['type'] !== 'usage_summary') return;
  scan.sawSummary = true;
  const executionId = readString(payload['executionId']);
  if (executionId === undefined || timestampMs === undefined || scan.executions.has(executionId)) return;
  scan.executions.add(executionId);
  const credits = turnCredits(payload);
  if (credits === 'none') {
    scan.unmetered += 1;
    return;
  }
  scan.turns.push({ sessionId, executionId, timestampMs, model: info.model, workspacePath: info.workspacePath, credits: credits.credits, live: false });
};

export const readKiroSessions = async (sessionsRoot: string, maxSessions = 5_000): Promise<KiroReadResult> => {
  const failures = new ReadFailureTally();
  const found = findFiles(sessionsRoot, { include: (name) => name === 'messages.jsonl', maxDepth: 2, maxFiles: maxSessions });
  if (found.truncated) failures.add('capped');

  const turns: KiroTurn[] = [];
  let liveSessions = 0;
  let unmeteredTurns = 0;
  for (const file of found.files) {
    const sessionDirectory = path.dirname(file);
    const sessionId = path.basename(sessionDirectory);
    const info = sessionInfo(sessionDirectory);
    const scan: SessionScan = { turns: [], executions: new Set(), live: undefined, sawSummary: false, unmetered: 0 };
    const read = await forEachJsonLine(file, (value) => scanEvent(value, sessionId, info, scan), {
      mustContain: ['"usage_summary"', '"creditSplit"'],
    });
    if (!read.ok) failures.add(read.reason);
    else if (read.value.truncated) failures.add('capped');

    turns.push(...scan.turns);
    unmeteredTurns += scan.unmetered;
    // Completed turns already include whatever the live split was tracking.
    const liveAt = scan.live?.timestampMs ?? info.lastActivityMs;
    if (!scan.sawSummary && scan.live !== undefined && liveAt !== undefined) {
      liveSessions += 1;
      turns.push({ sessionId, executionId: 'live', timestampMs: liveAt, model: info.model, workspacePath: info.workspacePath, credits: scan.live.credits, live: true });
    }
  }
  return { sessions: found.files.length, turns, liveSessions, unmeteredTurns, failures };
};
