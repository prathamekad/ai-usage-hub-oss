import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import path from 'node:path';
import type { ReleaseSignerInvocation, SigningProcess } from '../src/desktop/release-signing.ts';

type PublicSignerInvocation = Omit<ReleaseSignerInvocation, 'stdin'>;
type SpawnProcess = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

const SAFE_ENVIRONMENT_KEYS = ['SystemRoot', 'WINDIR', 'ComSpec', 'TEMP', 'TMP', 'PSModulePath'] as const;

export const resolveWindowsPowerShellPath = (environment: NodeJS.ProcessEnv): string => {
  const systemRoot = environment['SystemRoot'] ?? environment['WINDIR'];
  return systemRoot === undefined
    ? 'powershell.exe'
    : path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
};

export const buildSafePowerShellEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const safeEnvironment: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENVIRONMENT_KEYS) {
    const value = environment[key];
    if (value !== undefined) safeEnvironment[key] = value;
  }
  return safeEnvironment;
};

export const startWindowsPowerShellSigner = (input: {
  readonly publicInvocation: PublicSignerInvocation;
  readonly cwd: string;
  readonly sourceEnvironment?: NodeJS.ProcessEnv;
  readonly spawnProcess?: SpawnProcess;
}): SigningProcess => {
  const sourceEnvironment = input.sourceEnvironment ?? process.env;
  const spawnProcess = input.spawnProcess ?? spawn;
  const child = spawnProcess(resolveWindowsPowerShellPath(sourceEnvironment), input.publicInvocation.args, {
    cwd: input.cwd,
    env: buildSafePowerShellEnvironment(sourceEnvironment),
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  const completed = new Promise<number | null>((resolve) => {
    child.once('error', () => {
      resolve(null);
    });
    // Wait for close, not only exit: captured stdout/stderr must be fully
    // drained before the sanitized result is observed by callers or tests.
    child.once('close', (code) => resolve(code));
  });
  const childStdin = child.stdin;
  if (childStdin === null) {
    return {
      writeSecret: () => {
        throw new Error('signing process stdin unavailable');
      },
      completed,
    };
  }
  childStdin.on('error', () => {});
  return {
    writeSecret: (secret) => childStdin.end(secret, 'utf8'),
    completed,
  };
};
