/**
 * D6 Squirrel shortcut work. The event classifier stays pure and import-free.
 * Squirrel-aware executables own shortcut requests; Setup's shortcut fallback
 * only applies to non-aware apps. Join the bounded updater before exiting so
 * its handles are closed before Squirrel removes the install tree.
 * No file deletion or data-directory access belongs in this module.
 */
import { execFile, type ExecFileOptions } from 'node:child_process';
import path from 'node:path';
import { PACKAGED_EXECUTABLE_FILE, SQUIRREL_PACKAGE_ID } from './release-metadata.ts';
import type { SquirrelMaintenanceEvent } from './squirrel-lifecycle.ts';

export interface SquirrelShortcutRequest {
  readonly updater: string;
  readonly args: readonly string[];
}

/** Resolve only the sibling updater in our installed, versioned Windows tree. */
export const squirrelShortcutRequest = (
  event: SquirrelMaintenanceEvent,
  execPath: string,
): SquirrelShortcutRequest | undefined => {
  if (event === '--squirrel-obsolete') return undefined;
  const appDir = path.win32.dirname(execPath);
  const installDir = path.win32.dirname(appDir);
  if (
    !path.win32.isAbsolute(execPath) ||
    path.win32.basename(execPath) !== PACKAGED_EXECUTABLE_FILE ||
    !/^app-\d+(?:\.\d+){2,3}(?:-[\da-z.-]+)?$/i.test(path.win32.basename(appDir)) ||
    path.win32.basename(installDir).toLowerCase() !== SQUIRREL_PACKAGE_ID
  ) {
    throw new Error('Invalid Squirrel installation layout.');
  }
  return {
    updater: path.win32.join(installDir, 'Update.exe'),
    args: [
      event === '--squirrel-uninstall' ? '--removeShortcut' : '--createShortcut',
      PACKAGED_EXECUTABLE_FILE,
      '--shortcut-locations=StartMenu',
    ],
  };
};

export type SquirrelShortcutExecutor = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  complete: (error: Error | null) => void,
) => void;

const execute: SquirrelShortcutExecutor = (file, args, options, complete) => {
  execFile(file, args, options, (error) => complete(error));
};

/**
 * execFile joins exit AND stdio closure, including spawn errors, nonzero exits
 * and timeout termination. Nothing is detached/unreferenced, no shell is used,
 * and no app/process-start command can turn this child into a user session.
 * Five seconds leaves room inside Squirrel's ten-second uninstall-hook budget.
 */
export const executeSquirrelShortcut = (
  request: SquirrelShortcutRequest,
  executor: SquirrelShortcutExecutor = execute,
): Promise<void> => new Promise((resolve, reject) => {
  const failed = (): void => reject(new Error('Squirrel shortcut operation failed.'));
  try {
    executor(request.updater, request.args, {
      cwd: path.win32.dirname(request.updater),
      windowsHide: true,
      shell: false,
      timeout: 5_000,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
    }, (error) => {
      if (error !== null) failed();
      else resolve();
    });
  } catch {
    failed();
  }
});

/** Exit is Electron app.exit: no cancellable normal-app quit lifecycle. */
export const runSquirrelMaintenance = async (input: {
  readonly event: SquirrelMaintenanceEvent;
  readonly execPath: string;
  readonly exit: (code: number) => void;
  readonly runShortcut?: (request: SquirrelShortcutRequest) => Promise<void>;
  readonly log?: (line: string) => void;
}): Promise<void> => {
  input.log?.(`AI Usage Hub maintenance launch (${input.event}); no runtime was created.`);
  let code = 0;
  try {
    const request = squirrelShortcutRequest(input.event, input.execPath);
    if (request !== undefined) await (input.runShortcut ?? executeSquirrelShortcut)(request);
  } catch {
    input.log?.('AI Usage Hub maintenance shortcut operation failed; no runtime was created.');
    code = 1;
  }
  input.exit(code);
};
