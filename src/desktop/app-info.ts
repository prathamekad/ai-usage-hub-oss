/**
 * D4 app information for the Settings page.
 *
 * The AppInfo contract is the only place paths are allowed to cross to the
 * renderer: the product name, the version, the configured time zone, the range
 * label, the data directory, the database path and the schema version — nothing
 * else, and never inside an error message.
 */

import type { DesktopAppInfo } from './shared/protocol.ts';

export interface AppInfoInputs {
  readonly name: string;
  readonly rangeLabel: string;
  readonly version: () => string;
  readonly timeZone?: string;
  readonly dataDir: string;
  readonly databasePath: string;
  readonly schemaVersion: number;
}

export const createAppInfoProvider = (inputs: AppInfoInputs): (() => DesktopAppInfo) => () => ({
  name: inputs.name,
  version: inputs.version(),
  rangeLabel: inputs.rangeLabel,
  ...(inputs.timeZone === undefined ? {} : { timeZone: inputs.timeZone }),
  dataDir: inputs.dataDir,
  databasePath: inputs.databasePath,
  schemaVersion: inputs.schemaVersion,
});
