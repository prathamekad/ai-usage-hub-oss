/**
 * Deterministic D3 test doubles.
 *
 * Nothing here waits for real time: the clock and the timer host are driven by
 * hand, so a 15 minute cadence is exercised in microseconds.
 */

import type { RefreshState } from '../../src/application/runtime.ts';
import type { RefreshAuthority, TimerHost } from '../../src/desktop/background.ts';

export const D3_START_MS = Date.UTC(2026, 8, 29, 12, 0, 0);
export const FIFTEEN_MINUTES_MS = 15 * 60_000;

/** A clock that is also the timer host, so "now" and "due" can never disagree. */
export class FakeSchedulerClock implements TimerHost {
  #nowMs: number;
  #nextHandle = 1;
  #handles = new Map<number, { at: number; handler: () => void }>();
  readonly delays: number[] = [];

  constructor(startMs: number = D3_START_MS) {
    this.#nowMs = startMs;
  }

  now = (): number => this.#nowMs;

  get currentMs(): number {
    return this.#nowMs;
  }

  get activeCount(): number {
    return this.#handles.size;
  }

  iso(atMs: number = this.#nowMs): string {
    return new Date(atMs).toISOString();
  }

  setTimeout(handler: () => void, delayMs: number): unknown {
    const handle = this.#nextHandle;
    this.#nextHandle += 1;
    this.#handles.set(handle, { at: this.#nowMs + delayMs, handler });
    this.delays.push(delayMs);
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.#handles.delete(handle as number);
  }

  /** Moves time forward, firing every timer that comes due, in time order. */
  advance(ms: number): void {
    const target = this.#nowMs + ms;
    for (let guard = 0; guard < 1000; guard += 1) {
      const due = [...this.#handles.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (due === undefined) break;
      this.#handles.delete(due[0]);
      this.#nowMs = due[1].at;
      due[1].handler();
    }
    this.#nowMs = target;
  }
}

/** Drains pending microtasks and immediates so a settled run is observable. */
export const settle = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve));
};

/**
 * Stands in for ApplicationRuntime's refresh authority. It joins simultaneous
 * requests exactly like the runtime does and can be told to hold a run open, so
 * "a refresh requested while a run is in flight" is deterministic.
 */
export class FakeRefreshAuthority implements RefreshAuthority {
  readonly #clock: { now(): number };
  readonly #listeners = new Set<(state: RefreshState) => void>();
  readonly subscriberCountsAtCall: number[] = [];
  #state: RefreshState = { status: 'idle' };
  #inflight?: Promise<RefreshState>;
  #pending?: { startedAt: string; resolve: (state: RefreshState) => void };

  /** When true a run stays in flight until settle() or failRun() is called. */
  deferred = false;
  /** When true the next request rejects without running (a closed runtime does). */
  rejectNext = false;
  /** Outcome reported by the next run that settles. */
  outcome: 'ok' | 'error' = 'ok';
  /** Internal text a real runtime keeps to itself; the tray must never show it. */
  errorMessage = 'SQLITE_BUSY: database is locked at C:\\Users\\example\\usage.db';
  calls = 0;

  constructor(clock: { now(): number }) {
    this.#clock = clock;
  }

  get state(): RefreshState {
    return this.#state;
  }

  get inFlight(): boolean {
    return this.#pending !== undefined;
  }

  get subscriberCount(): number {
    return this.#listeners.size;
  }

  refreshNow(): Promise<RefreshState> {
    this.calls += 1;
    this.subscriberCountsAtCall.push(this.#listeners.size);
    if (this.rejectNext) {
      this.rejectNext = false;
      return Promise.reject(new Error('runtime is closed'));
    }
    if (this.#inflight === undefined) {
      this.#inflight = (this.deferred ? this.#deferredRun() : this.#immediateRun()).finally(() => {
        this.#inflight = undefined;
      });
    }
    return this.#inflight;
  }

  /** Finishes the in-flight run with the configured outcome. */
  settle(): void {
    this.#release(this.outcome);
  }

  /** Finishes the in-flight run as a failure. */
  failRun(): void {
    this.#release('error');
  }

  /** A refresh the controller never asked for: the renderer's own Refresh. */
  externalRefresh(): RefreshState {
    const startedAt = new Date(this.#clock.now()).toISOString();
    this.#emit({ status: 'running', startedAt });
    return this.#finish(startedAt, this.outcome);
  }

  subscribe(listener: (state: RefreshState) => void): () => void {
    this.#listeners.add(listener);
    listener(this.#state);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #release(outcome: 'ok' | 'error'): void {
    const pending = this.#pending;
    if (pending === undefined) throw new Error('no deferred run is in flight');
    this.#pending = undefined;
    pending.resolve(this.#finish(pending.startedAt, outcome));
  }

  #immediateRun(): Promise<RefreshState> {
    const startedAt = new Date(this.#clock.now()).toISOString();
    this.#emit({ status: 'running', startedAt });
    // Finishes on a microtask, like a real collection: the run is genuinely in
    // flight for a moment, so "requested while running" is testable.
    return Promise.resolve().then(() => this.#finish(startedAt, this.outcome));
  }

  async #deferredRun(): Promise<RefreshState> {
    const startedAt = new Date(this.#clock.now()).toISOString();
    this.#emit({ status: 'running', startedAt });
    return new Promise<RefreshState>((resolve) => {
      this.#pending = { startedAt, resolve };
    });
  }

  #finish(startedAt: string, outcome: 'ok' | 'error'): RefreshState {
    const finishedAt = new Date(this.#clock.now()).toISOString();
    const state: RefreshState =
      outcome === 'error'
        ? { status: 'error', startedAt, finishedAt, errorMessage: this.errorMessage }
        : { status: 'ok', startedAt, finishedAt };
    this.#emit(state);
    return state;
  }

  #emit(state: RefreshState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }
}
