/**
 * Background refresh controller (D3).
 *
 * The controller owns the desktop's schedule and nothing else. Every run it
 * starts goes through the single ApplicationRuntime.refreshNow(): it never opens
 * SQLite, never runs a collector, never constructs another runtime and never
 * holds a second refresh path. That is what makes a scheduled run, the startup
 * refresh, a tray click and the renderer's own Refresh converge on one
 * collection whenever they overlap — the runtime joins them all.
 *
 * Clock and timer functions are injected, so the 15 minute cadence is exercised
 * deterministically and no test waits for one.
 */

import type { RefreshState } from '../application/runtime.ts';
import type { RefreshStatus } from '../application/snapshot.ts';
import { DEFAULT_REFRESH_ON_LAUNCH, resolveRefreshIntervalMs, resumeRefreshAction } from './scheduling.ts';
import type { ResumeAction } from './scheduling.ts';

/** Why a run was asked for. The tray does not show this; tests and diagnosis do. */
export type RefreshTrigger = 'startup' | 'scheduled' | 'manual' | 'resume';

export interface BackgroundRefreshState {
  readonly paused: boolean;
  readonly status: RefreshStatus;
  /** Completion time of the last refresh that actually finished, if any. */
  readonly lastFinishedAt?: string;
  /** When the next periodic refresh is due, while one is scheduled. */
  readonly nextScheduledAt?: string;
  readonly lastTrigger?: RefreshTrigger;
}

/** The refresh authority: the runtime, and only the runtime. */
export interface RefreshAuthority {
  refreshNow(): Promise<RefreshState>;
  subscribe(listener: (state: RefreshState) => void): () => void;
}

export interface TimerHost {
  setTimeout(handler: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface BackgroundRefreshOptions {
  readonly runtime: RefreshAuthority;
  readonly intervalMs?: number;
  readonly refreshOnLaunch?: boolean;
  readonly isOffline?: () => boolean;
  readonly now?: () => number;
  readonly timers?: TimerHost;
  readonly onChange?: (state: BackgroundRefreshState) => void;
  /**
   * Called at the start of every run request that this controller makes
   * (startup, scheduled, resume, manual), with the trigger. The desktop uses it
   * to attribute the completed collection to its trigger for alerts; the call is
   * informational and never affects the run.
   */
  readonly onRunStart?: (trigger: RefreshTrigger) => void;
}

const SYSTEM_TIMERS: TimerHost = {
  setTimeout: (handler, delayMs) => setTimeout(handler, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class BackgroundRefreshController {
  readonly #runtime: RefreshAuthority;
  #intervalMs: number;
  #clampedFromMs?: number;
  readonly #refreshOnLaunch: boolean;
  readonly #isOffline: () => boolean;
  readonly #now: () => number;
  readonly #timers: TimerHost;
  readonly #onChange?: (state: BackgroundRefreshState) => void;
  readonly #onRunStart?: (trigger: RefreshTrigger) => void;
  readonly #listeners = new Set<(state: BackgroundRefreshState) => void>();

  #unsubscribe?: () => void;
  #timer?: unknown;
  #nextDueAtMs?: number;
  #lastFinishedAt?: string;
  #lastAttemptAtMs?: number;
  #lastStatus: RefreshStatus = 'idle';
  #lastTrigger?: RefreshTrigger;
  #started = false;
  #paused = false;
  #disposed = false;

  constructor(options: BackgroundRefreshOptions) {
    const resolved = resolveRefreshIntervalMs(options.intervalMs);
    this.#intervalMs = resolved.intervalMs;
    this.#clampedFromMs = resolved.clampedFromMs;
    this.#runtime = options.runtime;
    this.#refreshOnLaunch = options.refreshOnLaunch ?? DEFAULT_REFRESH_ON_LAUNCH;
    this.#isOffline = options.isOffline ?? (() => false);
    this.#now = options.now ?? (() => Date.now());
    this.#timers = options.timers ?? SYSTEM_TIMERS;
    this.#onChange = options.onChange;
    this.#onRunStart = options.onRunStart;
  }

  /** Cadence in effect, with the 5 minute contract floor already applied. */
  get intervalMs(): number {
    return this.#intervalMs;
  }

  /** Set when the requested cadence was below the floor and was raised to it. */
  get clampedIntervalFromMs(): number | undefined {
    return this.#clampedFromMs;
  }

  /**
   * Applies a new cadence live, without recreating the controller or the runtime.
   * The next due time is recalculated from the last completed refresh (or the
   * last attempt while one is in flight), so an interval change never triggers an
   * extra run — in particular it must not re-run the startup refresh. The 5
   * minute floor is re-applied by resolveRefreshIntervalMs. Exactly one timer
   * exists before and after: scheduling always clears whatever came before.
   */
  setIntervalMs(intervalMs: number): { intervalMs: number; clampedFromMs?: number } {
    const resolved = resolveRefreshIntervalMs(intervalMs);
    this.#intervalMs = resolved.intervalMs;
    this.#clampedFromMs = resolved.clampedFromMs;
    if (this.#started && !this.#disposed) this.#scheduleNext();
    return {
      intervalMs: resolved.intervalMs,
      ...(resolved.clampedFromMs === undefined ? {} : { clampedFromMs: resolved.clampedFromMs }),
    };
  }

  /**
   * Re-evaluates the schedule against the current state after a settings change
   * that is not a cadence change — today the offline flag. Going offline parks
   * the timer (manual refresh keeps working); coming back online re-evaluates
   * staleness through the same anchor arithmetic the scheduler always uses, so a
   * stale schedule fires once, and a fresh one waits out its remaining time. No
   * run is ever started here, so there is no duplicate refresh.
   */
  syncSchedule(): void {
    if (!this.#started || this.#disposed) return;
    this.#scheduleNext();
  }

  /**
   * Starts the schedule: subscribes to the runtime first, so a completion that
   * lands while the first run is still in flight is already accounted for, then
   * kicks off the startup refresh without waiting for it — main shows the window
   * immediately, and a startup run is deliberately allowed while offline because
   * local collection is still useful.
   */
  start(): void {
    if (this.#started || this.#disposed) return;
    this.#started = true;
    this.#unsubscribe = this.#runtime.subscribe((state) => this.#observe(state));
    this.#emit();
    if (this.#refreshOnLaunch) {
      void this.#run('startup');
      return;
    }
    this.#scheduleNext();
  }

  /** Cancels the timer and the runtime subscription; nothing is called afterwards. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#started = false;
    this.#clearTimer();
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#listeners.clear();
  }

  /**
   * Pause is process-local (D3 keeps no persisted settings): it cancels the
   * scheduled wake-up and changes nothing else. A manual or tray refresh stays
   * available, and no collector loses its offline protection.
   */
  pause(): void {
    if (this.#disposed || this.#paused) return;
    this.#paused = true;
    this.#clearTimer();
    this.#emit();
  }

  /**
   * Resume re-enables periodic scheduling. With the data already a whole
   * interval old, one refresh runs immediately; otherwise only the remaining
   * part of the interval is scheduled.
   */
  resume(): void {
    if (this.#disposed || !this.#paused) return;
    this.#paused = false;
    const action = this.#resumeAction();
    if (action === 'refresh') {
      void this.#run('resume');
      return;
    }
    this.#emit();
    this.#scheduleNext();
  }

  /**
   * System suspend. No durable state changes and an in-flight collection is left
   * alone — the runtime owns it, and it is not cancelled or duplicated. The
   * pending wake-up is dropped so a due time that elapsed while the machine
   * slept cannot fire the moment it wakes; resume decides what is really due.
   */
  suspend(): void {
    if (this.#disposed) return;
    this.#clearTimer();
    this.#emit();
  }

  /**
   * System resume. Paused or offline does nothing at all; otherwise a refresh
   * runs only when the last completed refresh is at least one interval old (and,
   * with no completed refresh known, one refresh is eligible), and a fresh
   * schedule keeps whatever time is left of the current interval. The run goes
   * through runtime.refreshNow(), so it joins an existing run if one is active.
   */
  resumeFromSuspend(): ResumeAction {
    if (this.#disposed) return 'skip';
    const action = this.#resumeAction();
    if (action === 'refresh') void this.#run('resume');
    else if (action === 'schedule') this.#scheduleNext();
    return action;
  }

  /**
   * Manual refresh — the tray's `Refresh now` and any main-process caller. It is
   * the same runtime.refreshNow() the renderer reaches through IPC, with the same
   * join semantics, and it works while background refresh is paused. It never
   * rejects: a refused request (for example a closed runtime) records the failure
   * and resolves `undefined`, so a tray click cannot become an unhandled
   * rejection, and no completion time is invented for a run that never existed.
   */
  refreshNow(): Promise<RefreshState | undefined> {
    if (this.#disposed) return Promise.resolve(undefined);
    return this.#run('manual');
  }

  getState(): BackgroundRefreshState {
    return {
      paused: this.#paused,
      status: this.#lastStatus,
      ...(this.#lastFinishedAt === undefined ? {} : { lastFinishedAt: this.#lastFinishedAt }),
      ...(this.#nextDueAtMs === undefined ? {} : { nextScheduledAt: new Date(this.#nextDueAtMs).toISOString() }),
      ...(this.#lastTrigger === undefined ? {} : { lastTrigger: this.#lastTrigger }),
    };
  }

  subscribe(listener: (state: BackgroundRefreshState) => void): () => void {
    this.#listeners.add(listener);
    listener(this.getState());
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async #run(trigger: RefreshTrigger): Promise<RefreshState | undefined> {
    this.#clearTimer();
    this.#lastTrigger = trigger;
    this.#lastAttemptAtMs = this.#now();
    this.#onRunStart?.(trigger);
    this.#emit();
    try {
      const state = await this.#runtime.refreshNow();
      this.#record(state);
      return state;
    } catch {
      // The request itself failed, so no run exists and no completion time may be
      // invented. Keep the failure visible and keep the schedule alive so the
      // next eligible attempt still happens.
      this.#lastStatus = 'error';
      this.#emit();
      return undefined;
    } finally {
      this.#scheduleNext();
    }
  }

  #record(state: RefreshState): void {
    if (this.#disposed) return;
    this.#lastStatus = state.status;
    if (state.finishedAt !== undefined) this.#lastFinishedAt = state.finishedAt;
    this.#emit();
  }

  /**
   * Every runtime transition, whoever caused it. A finished run — scheduled,
   * startup, tray or the renderer's own Refresh — restarts the periodic clock, so
   * a fresh manual run is never followed immediately by a scheduled one.
   */
  #observe(state: RefreshState): void {
    if (this.#disposed || state.status === 'idle') return;
    this.#lastStatus = state.status;
    if (state.finishedAt !== undefined) this.#lastFinishedAt = state.finishedAt;
    this.#emit();
    if (state.status === 'running') return;
    this.#scheduleNext();
  }

  /** At most one timer exists: every scheduling event clears whatever came before. */
  #scheduleNext(): void {
    this.#clearTimer();
    if (this.#disposed || !this.#started) return;
    if (this.#paused || this.#isOffline()) {
      // Scheduled runs are skipped while offline; a manual refresh is not.
      this.#emit();
      return;
    }
    const now = this.#now();
    const anchor = this.#anchorMs();
    const delayMs = anchor === undefined ? this.#intervalMs : Math.max(0, anchor + this.#intervalMs - now);
    this.#nextDueAtMs = now + delayMs;
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = undefined;
      this.#nextDueAtMs = undefined;
      this.#onDue();
    }, delayMs);
    this.#emit();
  }

  #onDue(): void {
    if (this.#disposed || !this.#started) return;
    if (this.#paused || this.#isOffline()) {
      // Skipped, not queued: the next pause/resume or wake-up re-evaluates.
      this.#emit();
      return;
    }
    void this.#run('scheduled');
  }

  /**
   * Where the next cadence is measured from: the last completed run, never
   * earlier than the last attempt, so a request that fails before producing a run
   * still moves the schedule forward instead of retrying in a loop.
   */
  #anchorMs(): number | undefined {
    const parsed = this.#lastFinishedAt === undefined ? undefined : Date.parse(this.#lastFinishedAt);
    const finished = parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined;
    if (finished === undefined) return this.#lastAttemptAtMs;
    if (this.#lastAttemptAtMs === undefined) return finished;
    return Math.max(finished, this.#lastAttemptAtMs);
  }

  #resumeAction(): ResumeAction {
    return resumeRefreshAction({
      paused: this.#paused,
      offline: this.#isOffline(),
      lastFinishedAt: this.#lastFinishedAt,
      now: this.#now(),
      intervalMs: this.#intervalMs,
    });
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      this.#timers.clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#nextDueAtMs = undefined;
  }

  #emit(): void {
    const state = this.getState();
    for (const listener of this.#listeners) listener(state);
    this.#onChange?.(state);
  }
}
