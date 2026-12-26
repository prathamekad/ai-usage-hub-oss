/**
 * D4 desktop settings store.
 *
 * Loads a full valid v1 object from `<dataDir>/desktop-settings.json` (or falls
 * back to documented defaults without failing), applies validated patches and
 * writes the complete object atomically. The store owns no Electron API: the
 * caller passes the defaults, the filesystem and the callback that applies the
 * new values to the running process.
 */

import path from 'node:path';
import { writeFileAtomic } from './atomic-file.ts';
import type { FileIo } from './atomic-file.ts';
import {
  defaultDesktopSettings,
  DESKTOP_SETTINGS_UNREADABLE_DIAGNOSTIC,
  parseDesktopSettingsPatch,
  parseDesktopSettingsText,
  publicDesktopSettings,
} from './settings.ts';
import type { DesktopSettingsDefaults, DesktopSettingsV1 } from './settings.ts';

export const DESKTOP_SETTINGS_FILE_NAME = 'desktop-settings.json';

export interface DesktopSettingsLoadResult {
  readonly settings: DesktopSettingsV1;
  /** True when the file was absent or invalid and defaults are in use. */
  readonly usedDefaults: boolean;
  /** Fixed, sanitized text; never file content. */
  readonly diagnostic?: string;
}

export interface DesktopSettingsStore {
  readonly current: DesktopSettingsV1;
  readonly filePath: string;
  load(): Promise<DesktopSettingsLoadResult>;
  /** Validates, writes atomically, then reports the new complete settings. */
  update(patch: unknown): Promise<DesktopSettingsV1>;
}

export const createDesktopSettingsStore = (options: {
  readonly dataDir: string;
  readonly io: FileIo;
  readonly defaults: DesktopSettingsDefaults;
  /** Called with the new complete settings after a successful write. */
  readonly onApplied?: (settings: DesktopSettingsV1) => void;
}): DesktopSettingsStore => {
  const filePath = path.join(options.dataDir, DESKTOP_SETTINGS_FILE_NAME);
  let current = defaultDesktopSettings(options.defaults);
  // Writes are serialized: two overlapping updates cannot interleave their
  // temporary files, and the last completed write is the file on disk.
  let writeChain: Promise<unknown> = Promise.resolve();

  return {
    get current(): DesktopSettingsV1 {
      return current;
    },
    filePath,
    async load(): Promise<DesktopSettingsLoadResult> {
      let text: string | undefined;
      try {
        text = await options.io.readText(filePath);
      } catch {
        current = defaultDesktopSettings(options.defaults);
        return {
          settings: current,
          usedDefaults: true,
          diagnostic: DESKTOP_SETTINGS_UNREADABLE_DIAGNOSTIC,
        };
      }
      if (text === undefined) {
        // A missing file is a first start, not a problem: use the defaults.
        current = defaultDesktopSettings(options.defaults);
        return { settings: current, usedDefaults: true };
      }
      const result = parseDesktopSettingsText(text, options.defaults);
      current = result.settings;
      return result;
    },
    update(patch: unknown): Promise<DesktopSettingsV1> {
      const write = writeChain.then(async () => {
        const next = parseDesktopSettingsPatch(patch, current);
        await writeFileAtomic(options.io, filePath, `${JSON.stringify(next, null, 2)}\n`);
        current = next;
        options.onApplied?.(next);
        return publicDesktopSettings(next);
      });
      writeChain = write.catch(() => undefined);
      return write;
    },
  };
};
