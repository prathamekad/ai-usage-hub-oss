/**
 * Synthetic local-tool homes for collector tests. Every test builds its own
 * temporary home and passes it as `context.home`, so no collector under test
 * can reach the real user profile.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/storage/db.ts';
import { ingestRecords } from '../../src/storage/ingest.ts';
import { loadObservations, selectPreferredObservations } from '../../src/storage/query.ts';
import type { UsageRecord } from '../../src/domain/records.ts';

export const RECORDED_AT = '2026-03-01T00:00:00.000Z';

export interface SyntheticHome {
  readonly home: string;
  write(relativePath: string, content: string): string;
  cleanup(): void;
}

export const syntheticHome = (): SyntheticHome => {
  const home = mkdtempSync(path.join(tmpdir(), 'aiuh-collector-home-'));
  return {
    home,
    write: (relativePath, content) => {
      const file = path.join(home, relativePath);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
      return file;
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
};

export const withSyntheticHome = async (run: (home: SyntheticHome) => Promise<void> | void): Promise<void> => {
  const home = syntheticHome();
  try {
    await run(home);
  } finally {
    home.cleanup();
  }
};

export const jsonl = (entries: readonly unknown[]): string => `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;

export const byGrain = (records: readonly UsageRecord[], grain: UsageRecord['grain']): UsageRecord[] =>
  records.filter((record) => record.grain === grain);

/** Ingests records into a throwaway store and returns the source ids dedup selects. */
export const selectedSources = (records: readonly UsageRecord[]): { selected: string[]; skipped: string[] } => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-collector-store-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    ingestRecords(handle.db, records);
    const selection = selectPreferredObservations(loadObservations(handle.db, { grains: ['daily'] }));
    return {
      selected: [...new Set(selection.selected.map((observation) => observation.sourceId))].sort(),
      skipped: [...new Set(selection.skipped.map((observation) => observation.sourceId))].sort(),
    };
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
};
