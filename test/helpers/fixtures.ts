/**
 * Test helpers: fixture loading and synthetic command runners.
 * All fixtures are hand-written synthetic data - no captured user data.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { RunCommand, RunCommandResult } from '../../src/collectors/types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const fixturesRoot = path.resolve(here, '..', '..', 'fixtures');

export const readFixture = (relativePath: string): string =>
  readFileSync(path.join(fixturesRoot, relativePath), 'utf8');

export const readFixtureJson = <T>(relativePath: string): T => JSON.parse(readFixture(relativePath)) as T;

export interface ScriptedRun {
  /** Matches when the command line starts with these arguments, in order. */
  readonly match: readonly string[];
  readonly result: Partial<RunCommandResult> & { stdout?: string; timedOut?: boolean; truncated?: boolean };
  readonly delayMs?: number;
}

/**
 * Builds a RunCommand that returns scripted results. When several scripts match
 * a command line, the most specific one (longest match list) wins, so a test can
 * script `['daily','--json']` as a fallback and `['claude','daily']` for the
 * focused report. Unknown command lines produce a non-zero exit so tests fail
 * loudly instead of silently.
 */
export const scriptedRunner = (
  scripts: readonly ScriptedRun[],
  options: { defaultResult?: Partial<RunCommandResult> } = {},
): { run: RunCommand; calls: string[][] } => {
  const calls: string[][] = [];
  const run: RunCommand = async (command, args, options2 = {}) => {
    calls.push([command, ...args]);
    const flattened = args.join(' ');
    const matches = scripts
      .filter((script) => flattened.startsWith(script.match.join(' ')))
      .sort((left, right) => right.match.length - left.match.length);
    const script = matches[0];
    if (script) {
      if (script.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, script.delayMs));
      }
      return {
        exitCode: script.result.exitCode ?? 0,
        stdout: script.result.stdout ?? '',
        stderr: script.result.stderr ?? '',
        ...(script.result.errorCode === undefined ? {} : { errorCode: script.result.errorCode }),
        ...(script.result.timedOut === undefined ? {} : { timedOut: script.result.timedOut }),
        ...(script.result.truncated === undefined ? {} : { truncated: script.result.truncated }),
      };
    }
    if (options.defaultResult) {
      return {
        exitCode: options.defaultResult.exitCode ?? 1,
        stdout: options.defaultResult.stdout ?? '',
        stderr: options.defaultResult.stderr ?? '',
      };
    }
    return { exitCode: 1, stdout: '', stderr: `unscripted command: ${command} ${flattened}` };
  };
  return { run, calls };
};

export const versionOutput = 'ccusage 20.0.24';
