/**
 * Running the ccusage CLI.
 *
 * Integration boundary: we invoke the CLI with `--json` and parse its documented
 * output. We deliberately do not import ccusage internals or re-implement its
 * per-agent log parsers, so future ccusage collector improvements apply to this
 * app for free.
 *
 * Determinism and safety:
 *  - the child runs in a neutral working directory, so a project-local
 *    `.ccusage/ccusage.json` cannot silently change report semantics;
 *  - the child receives an explicit `HERMES_HOME` when Hermes state databases
 *    were discovered (see docs/hermes-investigation.md);
 *  - stdout is captured with a hard byte cap; a truncated capture is reported
 *    (`truncated`) and the child is killed, so partial JSON is never parsed;
 *  - timeouts kill the child and, on Windows, escalate to terminating the
 *    child's whole process tree (`taskkill /T /F`) *before* destroying the
 *    root process that identifies the tree, because a `.cmd` shim's
 *    grandchildren would otherwise keep running and holding our pipes;
 *  - stderr is only ever used for diagnostics, never persisted verbatim.
 */

import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import type { RunCommand, RunCommandResult } from '../types.ts';

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
export const MAX_STDERR_BYTES = 1024 * 1024;

export interface RunCcrUsageOptions {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly needsShell?: boolean;
  /**
   * Overrides how a timed-out child's process tree is terminated (tests inject
   * a spy; production uses `terminateProcessTree`). May be sync or async; the
   * runner waits for settlement up to `treeKillWaitMs` before falling back to
   * a direct root kill.
   */
  readonly terminateProcessTree?: ProcessTreeTerminator;
  /** Bound for waiting on the tree terminator before the fallback kill. */
  readonly treeKillWaitMs?: number;
}

export interface CommandRunOutcome extends RunCommandResult {
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly durationMs: number;
}

/** Spawner used by the Windows tree-kill helper; narrow so tests can inject it. */
export type TreeKillSpawn = (command: string, args: readonly string[]) => unknown;

export type ProcessTreeTerminator = (pid: number) => boolean | Promise<boolean>;

export const TREE_KILL_WAIT_MS = 2_000;

export interface TerminateProcessTreeOptions {
  readonly platform?: NodeJS.Platform;
  readonly spawnFn?: TreeKillSpawn;
  readonly waitMs?: number;
}

interface KillerHandle {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  unref?: () => unknown;
}

const waitForKiller = (killer: KillerHandle | undefined, waitMs: number): Promise<void> => {
  const on = killer?.on;
  if (!killer || !on) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      killer.unref?.();
      finish();
    }, waitMs);
    on.call(killer, 'close', finish);
    on.call(killer, 'exit', finish);
    on.call(killer, 'error', finish);
  });
};

/**
 * Terminates a process and its descendants on Windows (`taskkill /T /F`).
 *
 * `child.kill()` terminates only the direct child. When the direct child is a
 * `cmd.exe` shim (a `.cmd`/`.bat` install of ccusage), its own children keep
 * running and keep the stdout pipe open, so a timed-out report would not
 * actually release until they finish on their own. Escalating to `taskkill`
 * while the root process is still alive terminates the whole tree.
 *
 * The helper waits for taskkill to settle (or fail) up to `waitMs` so the
 * tree can be enumerated before any later fallback destroys the root pid.
 * Arguments are passed as an argv array; pid is never interpolated into a shell.
 *
 * Best-effort by design: any failure is ignored (the caller's direct
 * `child.kill()` still applies). Returns whether a kill was attempted.
 */
export const terminateProcessTree = async (
  pid: number,
  options: TerminateProcessTreeOptions = {},
): Promise<boolean> => {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return false;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const spawnFn = options.spawnFn ?? spawn;
  const waitMs = options.waitMs ?? TREE_KILL_WAIT_MS;
  try {
    const killer = spawnFn('taskkill', ['/pid', String(pid), '/T', '/F']) as KillerHandle | undefined;
    killer?.on?.('error', () => {
      // Best effort: a taskkill failure must never surface as a runner crash.
    });
    await waitForKiller(killer, waitMs);
    return true;
  } catch {
    return false;
  }
};

export interface TerminateTimedOutChildOptions {
  readonly pid: number | undefined;
  readonly hasExited: () => boolean;
  readonly kill: () => void;
  readonly terminateProcessTree?: ProcessTreeTerminator;
  readonly waitMs?: number;
}

const settleWithDeadline = async (work: Promise<unknown>, waitMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * Ordered Windows tree termination: wait for the tree terminator to settle (or
 * hit a bounded deadline), then fall back to a direct root kill if needed.
 */
export const terminateTimedOutChild = async (options: TerminateTimedOutChildOptions): Promise<void> => {
  const waitMs = options.waitMs ?? TREE_KILL_WAIT_MS;
  if (options.pid !== undefined && !options.hasExited()) {
    try {
      const terminator = options.terminateProcessTree;
      if (terminator) {
        await settleWithDeadline(Promise.resolve(terminator(options.pid)), waitMs);
      } else {
        await terminateProcessTree(options.pid, { waitMs });
      }
    } catch {
      // An injected or OS terminator must never break the runner.
    }
  }
  if (!options.hasExited()) {
    options.kill();
  }
};

/**
 * Node's default runner. Windows `.cmd` shims are executed through `cmd.exe /c`,
 * native binaries are spawned directly.
 */
export const runCommandDefault: RunCommand = async (command, args, options = {}) => {
  const outcome = await runProcess({
    executable: command,
    args,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    needsShell: /\.(cmd|bat)$/i.test(command),
  });
  return {
    exitCode: outcome.exitCode,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
    timedOut: outcome.timedOut,
    truncated: outcome.truncated,
  };
};

export const runProcess = async (options: RunCcrUsageOptions): Promise<CommandRunOutcome> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxStdoutBytes = options.maxStdoutBytes ?? MAX_STDOUT_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? MAX_STDERR_BYTES;
  const startedAt = Date.now();

  return await new Promise<CommandRunOutcome>((resolve) => {
    const useShell = options.needsShell ?? false;
    const command = useShell ? (process.env['COMSPEC'] ?? 'cmd.exe') : options.executable;
    const args = useShell ? ['/d', '/s', '/c', options.executable, ...options.args] : [...options.args];

    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd ?? tmpdir(),
        env: options.env ?? process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        errorCode: 'SPAWN_FAILED',
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let exited = false;

    /**
     * Terminates the child for an abnormal outcome (deadline exceeded or
     * oversized output). A `.cmd` shim runs under cmd.exe; killing only the
     * direct child would leave the real tool running and holding our pipes, so
     * the tree terminator is allowed to settle first, with the direct kill as
     * the bounded fallback.
     */
    let terminating: Promise<void> | undefined;
    const terminateChild = (): void => {
      if (terminating) return;
      terminating = terminateTimedOutChild({
        pid: child.pid,
        hasExited: () => exited,
        kill: () => {
          child.kill();
        },
        ...(options.terminateProcessTree === undefined ? {} : { terminateProcessTree: options.terminateProcessTree }),
        ...(options.treeKillWaitMs === undefined ? {} : { waitMs: options.treeKillWaitMs }),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        truncated = true;
        terminateChild();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxStderrBytes) return;
      const remaining = maxStderrBytes - stderrBytes;
      const kept = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      stderrChunks.push(kept);
      stderrBytes += kept.length;
    });

    const finish = (result: CommandRunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        exitCode: null,
        stdout: '',
        stderr: '',
        errorCode: error.code ?? 'SPAWN_ERROR',
        timedOut,
        truncated,
        durationMs: Date.now() - startedAt,
      });
    });

    child.on('exit', () => {
      exited = true;
    });

    child.on('close', (code) => {
      finish({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        ...(timedOut ? { errorCode: 'TIMEOUT' } : {}),
        timedOut,
        truncated,
        durationMs: Date.now() - startedAt,
      });
    });
  });
};

/**
 * Removes obviously sensitive or noisy content from a stderr snippet before it
 * reaches diagnostics: absolute paths are shortened to their last segments and
 * anything that looks like a credential is redacted even when the line has no
 * keyword such as token/password/secret.
 */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bsk_live_[A-Za-z0-9]{8,}\b/g,
  /\bsk_test_[A-Za-z0-9]{8,}\b/g,
  /\bxox[a-z]-[A-Za-z0-9-]{8,}/gi,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{8,}\b/gi,
  /\bxai-[A-Za-z0-9_-]{8,}\b/gi,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
  /\bbearer\s+[A-Za-z0-9._-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
];

const REDACTED_CREDENTIAL = '«redacted»';

const redactCredentialShapes = (line: string): string => {
  let redacted = line;
  for (const pattern of CREDENTIAL_SHAPES) {
    pattern.lastIndex = 0;
    redacted = redacted.replace(pattern, REDACTED_CREDENTIAL);
  }
  return redacted;
};

export const sanitizeStderr = (stderr: string, maxLength = 300): string => {
  const collapsed = stderr
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map(redactCredentialShapes)
    .filter((line) => !/(api[-_]?key|token|secret|password|authorization)/i.test(line))
    .slice(0, 3)
    .join(' | ');
  const shortened = collapsed.replace(/[A-Za-z]:\\[^\s"']+/g, (match) => `…${match.slice(-40)}`);
  return shortened.length > maxLength ? `${shortened.slice(0, maxLength)}…` : shortened;
};
