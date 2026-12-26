/**
 * D3 scheduling decisions.
 *
 * Pure functions only: no Electron, no Node built-ins, no timers. They encode
 * the frozen desktop contract (research/DESKTOP_V1_ARCHITECTURE_UI_CONTRACT.md):
 * a 15 minute default cadence with a 5 minute floor, and a resume that collects
 * only when the stored data is at least one whole interval old.
 *
 * D4 turns the cadence into a persisted setting; these decisions are written so
 * that swap is the only change needed.
 */

/** Contract default cadence. */
export const DEFAULT_REFRESH_INTERVAL_MINUTES = 15;
/** Contract floor: no v1 schedule may run faster than this. */
export const MIN_REFRESH_INTERVAL_MINUTES = 5;

export const DEFAULT_REFRESH_INTERVAL_MS = DEFAULT_REFRESH_INTERVAL_MINUTES * 60_000;
export const MIN_REFRESH_INTERVAL_MS = MIN_REFRESH_INTERVAL_MINUTES * 60_000;

/** D3 refreshes on launch (fixed default; D4 makes it a setting). */
export const DEFAULT_REFRESH_ON_LAUNCH = true;

export interface ResolvedRefreshInterval {
  readonly intervalMs: number;
  /** Set when the requested cadence was below the contract floor and was raised. */
  readonly clampedFromMs?: number;
}

/**
 * Applies the 5 minute floor explicitly rather than silently: the caller can see
 * that a faster cadence was requested and raised. A value that is not a positive
 * finite number of milliseconds is not a cadence at all and falls back to the
 * default.
 */
export const resolveRefreshIntervalMs = (requested?: number): ResolvedRefreshInterval => {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) {
    return { intervalMs: DEFAULT_REFRESH_INTERVAL_MS };
  }
  const rounded = Math.round(requested);
  if (rounded < MIN_REFRESH_INTERVAL_MS) {
    return { intervalMs: MIN_REFRESH_INTERVAL_MS, clampedFromMs: rounded };
  }
  return { intervalMs: rounded };
};

export interface RefreshStaleness {
  /** A refresh is due now because the last completed run is a whole interval old. */
  readonly stale: boolean;
  /** Milliseconds until the next run is due; 0 once stale. */
  readonly remainingMs: number;
  /** When the next run is due, for a known completion time. */
  readonly dueAt?: string;
}

const finishedAtMs = (value?: string): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * Decides whether a refresh is due, from the last *completed* refresh only. An
 * unknown or unreadable completion time counts as stale: with no evidence of a
 * recent run, collecting once is the honest answer.
 */
export const refreshStaleness = (input: {
  readonly lastFinishedAt?: string;
  readonly now: number;
  readonly intervalMs: number;
}): RefreshStaleness => {
  const finished = finishedAtMs(input.lastFinishedAt);
  if (finished === undefined) return { stale: true, remainingMs: 0 };
  const dueAt = finished + input.intervalMs;
  const remainingMs = dueAt - input.now;
  if (remainingMs <= 0) return { stale: true, remainingMs: 0, dueAt: new Date(dueAt).toISOString() };
  return { stale: false, remainingMs, dueAt: new Date(dueAt).toISOString() };
};

export type ResumeAction = 'refresh' | 'schedule' | 'skip';

/**
 * What to do after the machine wakes, or after background refresh is resumed by
 * the user. Pause and offline are decided first — a wake-up never overrides
 * either — then one refresh is due once the data has aged a whole interval, and
 * when nothing has completed yet (no evidence either way, so collect once).
 */
export const resumeRefreshAction = (input: {
  readonly paused: boolean;
  readonly offline: boolean;
  readonly lastFinishedAt?: string;
  readonly now: number;
  readonly intervalMs: number;
}): ResumeAction => {
  if (input.paused) return 'skip';
  if (input.offline) return 'skip';
  return refreshStaleness(input).stale ? 'refresh' : 'schedule';
};
