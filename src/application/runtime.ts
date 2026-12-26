/**
 * Application runtime: database ownership, serialized refresh, snapshot reads.
 *
 * Electron main is the only desktop caller allowed to construct this. Two
 * concurrent refreshNow() calls join the same in-flight run.
 *
 * D4 adds three optional, application-generic seams for the desktop main
 * process — a config provider, a context provider and a completed-collection
 * observer. They exist so live settings and app-stored credentials reach the
 * next collection without rebuilding the runtime or reopening SQLite, and so
 * main-process alerts can see per-collector outcomes. None of them is
 * Electron-aware, and none changes refreshNow() join semantics.
 */

import type { AppConfig } from '../config.ts';
import type { CollectorRegistry } from '../collectors/registry.ts';
import type { CollectorContext } from '../collectors/types.ts';
import { openDatabase } from '../storage/db.ts';
import type { DatabaseHandle } from '../storage/db.ts';
import { createProductionCollectorContext, createProductionRegistry } from './collector-registry.ts';
import { runCollection } from './collect.ts';
import type { CollectionResult } from './collect.ts';
import { loadDashboardSnapshot } from './dashboard.ts';
import type { DashboardSnapshot, DashboardSnapshotQuery, LastRefreshView, RefreshStatus } from './snapshot.ts';
import { openHistoricalValuation, parseManualPin, readHistoricalValuation } from '../metrics/historical-valuation.ts';

export interface RefreshState {
  readonly status: RefreshStatus;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly errorMessage?: string;
}

export interface ApplicationRuntimeOptions {
  readonly config: AppConfig;
  readonly registry?: CollectorRegistry;
  /**
   * The collector context, or a factory resolving it per collection. A factory
   * lets the desktop apply live settings and credentials without a new runtime.
   */
  readonly context?: CollectorContext | (() => CollectorContext);
  /**
   * Supplies the config used for each collection (registry construction and the
   * context's offline flag). Defaults to the constructor config, so existing
   * callers are unchanged.
   */
  readonly configProvider?: () => AppConfig;
  /**
   * Main-process-only observation of the most recent completed collection.
   * Called after the collector run resolves and before the refresh state is
   * published; a throwing observer cannot fail the refresh.
   */
  readonly onCollectionResult?: (result: CollectionResult) => void;
  readonly collect?: (input: {
    db: DatabaseHandle['db'];
    registry: CollectorRegistry;
    context: CollectorContext;
  }) => Promise<CollectionResult>;
  readonly now?: () => Date;
}

export class ApplicationRuntime {
  readonly #config: AppConfig;
  readonly #injectedRegistry?: CollectorRegistry;
  readonly #contextOf: () => CollectorContext;
  readonly #configOf: () => AppConfig;
  readonly #onCollectionResult?: (result: CollectionResult) => void;
  readonly #collect: NonNullable<ApplicationRuntimeOptions['collect']>;
  readonly #now: () => Date;
  #handle?: DatabaseHandle;
  #closed = false;
  #inflight?: Promise<RefreshState>;
  #state: RefreshState = { status: 'idle' };
  readonly #listeners = new Set<(state: RefreshState) => void>();

  constructor(options: ApplicationRuntimeOptions) {
    this.#config = options.config;
    this.#injectedRegistry = options.registry;
    const context = options.context ?? createProductionCollectorContext(options.config);
    this.#contextOf = typeof context === 'function' ? context : () => context;
    this.#configOf = options.configProvider ?? (() => options.config);
    this.#onCollectionResult = options.onCollectionResult;
    this.#collect =
      options.collect ??
      ((input) =>
        runCollection({
          db: input.db,
          registry: input.registry,
          context: input.context,
          now: options.now,
        }));
    this.#now = options.now ?? (() => new Date());
  }

  open(): void {
    if (this.#closed) throw new Error('runtime is closed');
    if (this.#handle) return;
    this.#handle = openDatabase({ file: this.#config.dbPath });
  }

  close(): void {
    this.#closed = true;
    this.#handle?.close();
    this.#handle = undefined;
  }

  getSnapshot(query: DashboardSnapshotQuery = {}): DashboardSnapshot {
    const db = this.#db();
    return loadDashboardSnapshot(db, query, {
      now: this.#now,
      timeZone: this.#config.timezone,
      lastRefresh: this.#lastRefreshView(),
    });
  }

  listHistoricalPins() {
    this.#db();
    return readHistoricalValuation(this.#db())?.list() ?? {rates: [], fx: [], sku: [], semantics: []};
  }

  addHistoricalPin(input: unknown) {
    const parsed = parseManualPin(input, this.#now().toISOString());
    if (!parsed) throw new Error('invalid historical pin');
    const registry = openHistoricalValuation(this.#db());
    if (parsed.kind === 'rate') return {kind: 'rate' as const, id: registry.addRate(parsed.value)};
    if (parsed.kind === 'fx') return {kind: 'fx' as const, id: registry.addFx(parsed.value)};
    return {kind: 'sku' as const, id: registry.addSku(parsed.value)};
  }

  getRefreshState(): RefreshState {
    return this.#state;
  }

  subscribe(listener: (state: RefreshState) => void): () => void {
    this.#listeners.add(listener);
    listener(this.#state);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  refreshNow(): Promise<RefreshState> {
    if (this.#closed || !this.#handle) {
      return Promise.reject(new Error('runtime is closed'));
    }
    if (!this.#inflight) {
      this.#inflight = this.#runRefresh().finally(() => {
        this.#inflight = undefined;
      });
    }
    return this.#inflight;
  }

  #db() {
    if (this.#closed || !this.#handle) throw new Error('runtime is closed');
    return this.#handle.db;
  }

  #lastRefreshView(): LastRefreshView | undefined {
    if (this.#state.status === 'idle') return undefined;
    return {
      status: this.#state.status,
      ...(this.#state.startedAt === undefined ? {} : { startedAt: this.#state.startedAt }),
      ...(this.#state.finishedAt === undefined ? {} : { finishedAt: this.#state.finishedAt }),
    };
  }

  #setState(state: RefreshState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }

  #notifyCollectionResult(result: CollectionResult): void {
    const observer = this.#onCollectionResult;
    if (observer === undefined) return;
    try {
      observer(result);
    } catch {
      // Observing a result must never fail the refresh that produced it.
    }
  }

  async #runRefresh(): Promise<RefreshState> {
    const startedAt = this.#now().toISOString();
    this.#setState({ status: 'running', startedAt });
    try {
      const config = this.#configOf();
      const registry = this.#injectedRegistry ?? createProductionRegistry(config);
      const result = await this.#collect({
        db: this.#db(),
        registry,
        context: this.#contextOf(),
      });
      this.#notifyCollectionResult(result);
      const finishedAt = this.#now().toISOString();
      const next: RefreshState = { status: 'ok', startedAt, finishedAt };
      this.#setState(next);
      return next;
    } catch (error) {
      const finishedAt = this.#now().toISOString();
      const next: RefreshState = {
        status: 'error',
        startedAt,
        finishedAt,
        errorMessage: error instanceof Error ? error.message : 'refresh failed',
      };
      this.#setState(next);
      return next;
    }
  }
}
