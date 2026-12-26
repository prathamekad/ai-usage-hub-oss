/**
 * Collector status from recorded collect_runs only.
 * A missing run is not a healthy zero, and an unknown status is not nominal.
 */

export interface CollectorRunEvidence {
  readonly sourceId: string;
  readonly status: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly records: number;
}

export interface CollectorHealth {
  readonly sources: number;
  readonly nominal: number;
  readonly attention: number;
  readonly latest: readonly CollectorRunEvidence[];
  readonly evidence: 'recorded' | 'none';
}

const NOMINAL = new Set(['ok', 'partial', 'empty']);

const stamp = (run: CollectorRunEvidence): string => run.finishedAt ?? run.startedAt;

/** Newest recorded run per source. Does not invent a status for a source that has not run. */
export const summarizeCollectorHealth = (runs: readonly CollectorRunEvidence[]): CollectorHealth => {
  const latest = new Map<string, CollectorRunEvidence>();
  for (const run of runs) {
    const current = latest.get(run.sourceId);
    if (current === undefined || stamp(run) >= stamp(current)) latest.set(run.sourceId, run);
  }
  const rows = [...latest.values()].sort((left, right) => left.sourceId.localeCompare(right.sourceId));
  const nominal = rows.filter((row) => NOMINAL.has(row.status)).length;
  return {
    sources: rows.length,
    nominal,
    attention: rows.length - nominal,
    latest: rows,
    evidence: rows.length === 0 ? 'none' : 'recorded',
  };
};
