/**
 * Single-instance / single-writer gate.
 *
 * A second launch must restore the existing window and must not open another
 * database handle. Only the primary instance constructs the application runtime.
 */

export type InstanceRole = 'primary' | 'secondary';

export interface DesktopInstanceHost {
  requestSingleInstanceLock(): boolean;
  quit(): void;
}

export const acquireDesktopInstance = (host: DesktopInstanceHost): InstanceRole => {
  if (!host.requestSingleInstanceLock()) {
    host.quit();
    return 'secondary';
  }
  return 'primary';
};

export const startDesktopRuntime = <T>(
  host: DesktopInstanceHost,
  createRuntime: () => T,
): { role: InstanceRole; runtime?: T } => {
  const role = acquireDesktopInstance(host);
  if (role !== 'primary') return { role };
  return { role, runtime: createRuntime() };
};

export const startDesktopSession = <T>(options: {
  requestSingleInstanceLock: () => boolean;
  quit: () => void;
  createRuntime: () => T;
  createWindow: () => void;
}): { role: InstanceRole; runtime?: T } => {
  const started = startDesktopRuntime(
    {
      requestSingleInstanceLock: options.requestSingleInstanceLock,
      quit: options.quit,
    },
    options.createRuntime,
  );
  if (started.role === 'primary') options.createWindow();
  return started;
};
