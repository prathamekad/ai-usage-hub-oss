/**
 * D5 Squirrel.Windows maintenance events.
 *
 * Squirrel launches the freshly installed (or updated, or being-removed)
 * application once with a lifecycle flag. Those launches are maintenance runs,
 * not a user session, so they must never construct the ApplicationRuntime, open
 * SQLite, start the scheduler, run a collection or create a tray: a maintenance
 * process that opened usage.db would at best hold a second writer against a
 * database that is being moved, and at worst race the install.
 *
 * The decision is a pure argv inspection so tests, not an installer run, prove
 * that a maintenance launch cannot reach the runtime. main.ts consults it
 * before it calls startDesktopRuntime; nothing below this module is allowed to
 * decide it.
 *
 * What is deliberately NOT here: no `Update.exe --createShortcut` /
 * `--removeShortcut` spawning, and no file deletion of any kind. Shortcut
 * creation is a decision for the first validated real install (Squirrel's own
 * Setup.exe creates the Start Menu entry), and uninstalling must never touch
 * the data directory — see docs/RELEASE.md.
 */

export const SQUIRREL_MAINTENANCE_EVENTS = [
  '--squirrel-install',
  '--squirrel-updated',
  '--squirrel-uninstall',
  '--squirrel-obsolete',
] as const;

export type SquirrelMaintenanceEvent = (typeof SQUIRREL_MAINTENANCE_EVENTS)[number];

/**
 * `--squirrel-firstrun` is a normal launch and is deliberately absent: the app
 * is expected to start, not to shut down, on the first run after install.
 */
export const SQUIRREL_NORMAL_LAUNCH_FLAGS = ['--squirrel-firstrun'] as const;

/**
 * Reads the maintenance event out of a process command line. Squirrel passes
 * the flag bare (`--squirrel-install`) or with a version suffix
 * (`--squirrel-install=1.2.3.4`), and it is case-insensitive in practice, so
 * both forms and any casing resolve to the same event.
 */
export const squirrelMaintenanceEvent = (argv: readonly string[]): SquirrelMaintenanceEvent | undefined => {
  for (const raw of argv) {
    const flag = raw.trim().toLowerCase().split('=')[0];
    const match = SQUIRREL_MAINTENANCE_EVENTS.find((event) => event === flag);
    if (match !== undefined) return match;
  }
  return undefined;
};

/**
 * True when this process must not become an application. Consulted before any
 * runtime, database, scheduler or window work.
 */
export const isSquirrelMaintenanceLaunch = (argv: readonly string[]): boolean =>
  squirrelMaintenanceEvent(argv) !== undefined;

/**
 * The maintenance exit. `quit` is Electron's app.quit in production and a
 * recording function in tests; the only other effect is one fixed diagnostic
 * line, which names the event and nothing else — no path, no database name, no
 * environment value.
 */
export const runSquirrelMaintenance = (input: {
  readonly event: SquirrelMaintenanceEvent;
  readonly quit: () => void;
  readonly log?: (line: string) => void;
}): void => {
  input.log?.(`AI Usage Hub maintenance launch (${input.event}); no runtime was created.`);
  input.quit();
};
