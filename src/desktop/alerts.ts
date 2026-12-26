/**
 * D4 alert controller.
 *
 * Pure and testable: notifications are plain data handed to an injected sink
 * (Electron's Notification lives in the main-process adapter, not here). Alerts
 * are informational only — nothing in this module mutates provider state, the
 * database or the runtime.
 *
 * Two independent alerts:
 *
 *  - collection failure: only *scheduled* refreshes count, per collector. The
 *    second consecutive scheduled error for one collector notifies once, then
 *    dedupes until a healthy status re-arms it. `unavailable` breaks the streak
 *    without counting as an error and without re-arming a fired alert. Manual,
 *    startup, tray and resume runs never touch the counters.
 *  - low balance: opt-in, per balance natural key, evaluated after any newly
 *    completed collection. Only a known balance at or below a valid configured
 *    threshold notifies, once per crossing; recovery above the threshold re-arms.
 *    Unknown and unavailable balances are never treated as zero and never re-arm.
 *
 * Notification text carries fixed wording plus, for low balance, the safe
 * normalized fields only: provider, balance kind, native unit, current value and
 * the threshold. No diagnostics, paths or credentials can reach it: the input
 * types have no field for them.
 */

import { isValidThresholdValue } from './settings.ts';

export type AlertKind = 'collection_failure' | 'low_balance' | 'quota_threshold';

export interface AlertNotification {
  readonly kind: AlertKind;
  readonly title: string;
  readonly body: string;
}

export interface AlertNotificationSink {
  notify(notification: AlertNotification): void;
}

export interface AlertSettingsInput {
  readonly collectionFailure: boolean;
  readonly lowBalance: boolean;
  readonly lowBalanceThresholds: Readonly<Record<string, string>>;
}

/** One collector's outcome in a completed collection. */
export interface CollectionStatusRow {
  readonly collector: string;
  readonly status: string;
}

/**
 * The safe slice of a stored balance the alert logic may see. No raw payload, no
 * account identity, no diagnostics.
 */
export interface BalanceObservation {
  readonly naturalKey: string;
  readonly collectorId: string;
  readonly provider?: string;
  readonly balanceKind: string;
  /** Native unit (currency), when the provider stated one. */
  readonly unit?: string;
  readonly state: string;
  /** Present only when `state` is `known`. */
  readonly value?: number;
}

export interface AlertRunObservation {
  readonly trigger: string;
  readonly rows: readonly CollectionStatusRow[];
  readonly balances: readonly BalanceObservation[];
  readonly settings: AlertSettingsInput;
}

export const COLLECTION_FAILURE_TITLE = 'AI Usage Hub collection issue';
export const LOW_BALANCE_TITLE = 'AI Usage Hub low balance';

/** Fixed wording: the collector id is the only variable part, and it is safe. */
export const collectionFailureBody = (collector: string): string =>
  `${collector} failed on two consecutive scheduled refreshes.`;

/**
 * Fixed wording plus the safe normalized balance fields. The unit labels the
 * numbers on both sides so nothing can be read as a conversion.
 */
export const lowBalanceBody = (input: {
  readonly provider: string;
  readonly balanceKind: string;
  readonly unit: string;
  readonly value: number;
  readonly threshold: number;
}): string =>
  `${input.provider} ${input.balanceKind} balance is ${input.value} ${input.unit}; the configured threshold is ${input.threshold} ${input.unit}.`;

/** Consecutive scheduled errors needed before a collector notifies once. */
export const FAILURE_THRESHOLD = 2;
const MAX_TRACKED_FAILURES = 10;

/** A quota window may notify again only after this gap, even when it re-arms. */
export const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60 * 1000;

export const QUOTA_TITLE = 'AI Usage Hub quota';

/**
 * One measured quota window. Windows are independent: a percentage here is
 * never combined with another window or read as routing status.
 */
export interface QuotaWindowObservation {
  /** Stable per account + window; the cooldown key. */
  readonly key: string;
  /** Safe display label: account alias plus the window name. */
  readonly label: string;
  readonly measured: boolean;
  /** 0..100 measured utilization, or null when it was not observed. */
  readonly usedPct: number | null;
  readonly exhausted: boolean;
}

export interface QuotaAlertInput {
  readonly windows: readonly QuotaWindowObservation[];
  readonly thresholdPct: number;
  /** Privacy mode masks monetary amounts in the notification body. */
  readonly privacy: boolean;
  readonly now: number;
  readonly cooldownMs?: number;
}

export const quotaAlertBody = (label: string, usedPct: number, thresholdPct: number): string =>
  `${label} is at ${Math.round(usedPct)}% of its independent window; the configured threshold is ${thresholdPct}%.`;

/** Display-only masking; the stored observation is unchanged. */
export const maskAlertText = (text: string): string =>
  text.replace(/(?:USD|INR|Rs\.?|[$₹])\s*-?\d[\d,]*(?:\.\d+)?/gi, '••••');

/** A null or unreadable timestamp never blocks the first notification. */
export const notificationCooldownAllows = (lastFiredAt: number | null, now: number, cooldownMs: number): boolean =>
  lastFiredAt === null || !Number.isFinite(lastFiredAt) || !Number.isFinite(now) || now - lastFiredAt >= cooldownMs;

/**
 * Maps one stored quota snapshot to a threshold-eligible window. Returns null
 * when the window cannot carry a percentage: an unlimited limit mode, a missing
 * or non-positive allowance, or a missing consumed count. Unknown is never
 * treated as zero, and the label never contains a credential.
 */
export const quotaWindowFrom = (input: {
  readonly key: string;
  readonly label: string;
  readonly limitMode: string | null;
  readonly allowance: number | null;
  readonly consumed: number | null;
  readonly remaining: number | null;
}): QuotaWindowObservation | null => {
  if (input.limitMode === 'unlimited') return null;
  if (input.allowance === null || !Number.isFinite(input.allowance) || input.allowance <= 0) return null;
  if (input.consumed === null || !Number.isFinite(input.consumed) || input.consumed < 0) return null;
  const usedPct = Math.min(100, (input.consumed / input.allowance) * 100);
  const exhausted = input.remaining !== null && Number.isFinite(input.remaining) && input.remaining <= 0;
  return { key: input.key, label: input.label, measured: true, usedPct, exhausted };
};

interface FailureState {
  count: number;
  /** True once this collector has notified; a healthy status re-arms it. */
  fired: boolean;
}

export class AlertController {
  readonly #sink: AlertNotificationSink;
  readonly #failures = new Map<string, FailureState>();
  /** naturalKey -> armed. Absent means armed (the initial state). */
  readonly #lowBalanceArmed = new Map<string, boolean>();
  /** quota key -> armed. Absent means armed (the initial state). */
  readonly #quotaArmed = new Map<string, boolean>();
  /** quota key -> last notification timestamp, for cooldown. */
  readonly #quotaLastFired = new Map<string, number>();

  constructor(sink: AlertNotificationSink) {
    this.#sink = sink;
  }

  /**
   * Feeds one completed collection to both alerts and returns what was notified.
   * The caller supplies the trigger, so a run started by the renderer or the tray
   * is never counted as a scheduled one.
   */
  observeRun(observation: AlertRunObservation): readonly AlertNotification[] {
    const notified: AlertNotification[] = [];
    this.#observeCollectionFailures(observation, notified);
    this.#observeLowBalances(observation, notified);
    return notified;
  }

  #notify(notification: AlertNotification, notified: AlertNotification[]): void {
    notified.push(notification);
    this.#sink.notify(notification);
  }

  #observeCollectionFailures(observation: AlertRunObservation, notified: AlertNotification[]): void {
    if (observation.trigger !== 'scheduled') return;
    if (!observation.settings.collectionFailure) return;
    for (const row of observation.rows) {
      const previous = this.#failures.get(row.collector) ?? { count: 0, fired: false };
      if (row.status === 'error') {
        const count = Math.min(previous.count + 1, MAX_TRACKED_FAILURES);
        if (count >= FAILURE_THRESHOLD && !previous.fired) {
          this.#failures.set(row.collector, { count, fired: true });
          this.#notify(
            { kind: 'collection_failure', title: COLLECTION_FAILURE_TITLE, body: collectionFailureBody(row.collector) },
            notified,
          );
          continue;
        }
        this.#failures.set(row.collector, { count, fired: previous.fired });
        continue;
      }
      if (row.status === 'ok' || row.status === 'empty' || row.status === 'partial') {
        // A healthy outcome resets the streak and re-arms the notification.
        this.#failures.set(row.collector, { count: 0, fired: false });
        continue;
      }
      if (row.status === 'unavailable') {
        // Not an error, and it does not re-arm an alert that already fired.
        this.#failures.set(row.collector, { count: 0, fired: previous.fired });
        continue;
      }
      // Any unknown status is treated conservatively: the streak breaks, and an
      // already-fired alert stays fired until a healthy outcome re-arms it.
      this.#failures.set(row.collector, { count: 0, fired: previous.fired });
    }
  }

  #observeLowBalances(observation: AlertRunObservation, notified: AlertNotification[]): void {
    if (!observation.settings.lowBalance) return;
    for (const balance of observation.balances) {
      const thresholdText = observation.settings.lowBalanceThresholds[balance.naturalKey];
      if (thresholdText === undefined) continue;
      if (!isValidThresholdValue(thresholdText)) continue;
      if (balance.state !== 'known') continue;
      const value = balance.value;
      if (value === undefined || !Number.isSafeInteger(value)) continue;
      // The unit must be known to label the numbers; without it nothing is said.
      const unit = balance.unit;
      if (unit === undefined || unit.trim().length === 0) continue;
      const threshold = Number(thresholdText);
      const armed = this.#lowBalanceArmed.get(balance.naturalKey) ?? true;
      if (value <= threshold) {
        if (armed) {
          this.#lowBalanceArmed.set(balance.naturalKey, false);
          this.#notify(
            {
              kind: 'low_balance',
              title: LOW_BALANCE_TITLE,
              body: lowBalanceBody({
                provider: balance.provider ?? balance.collectorId,
                balanceKind: balance.balanceKind,
                unit,
                value,
                threshold,
              }),
            },
            notified,
          );
        }
        continue;
      }
      // Known and above the threshold: a new crossing may notify again.
      this.#lowBalanceArmed.set(balance.naturalKey, true);
    }
  }

  /**
   * Feeds measured quota windows. A window notifies once per upward crossing,
   * re-arms only after it drops back below the threshold, and never repeats
   * inside its cooldown. Unmeasured windows are skipped, never treated as zero,
   * and two windows are never combined into one percentage.
   */
  observeQuota(input: QuotaAlertInput): readonly AlertNotification[] {
    const notified: AlertNotification[] = [];
    if (!Number.isFinite(input.thresholdPct) || input.thresholdPct <= 0 || input.thresholdPct > 100) return notified;
    const cooldownMs = input.cooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
    for (const window of input.windows) {
      if (!window.measured) continue;
      if (window.usedPct === null || !Number.isFinite(window.usedPct)) continue;
      const used = Math.min(100, Math.max(0, window.usedPct));
      if (!window.exhausted && used < input.thresholdPct) {
        this.#quotaArmed.set(window.key, true);
        continue;
      }
      if (!(this.#quotaArmed.get(window.key) ?? true)) continue;
      if (!notificationCooldownAllows(this.#quotaLastFired.get(window.key) ?? null, input.now, cooldownMs)) continue;
      this.#quotaArmed.set(window.key, false);
      this.#quotaLastFired.set(window.key, input.now);
      const body = quotaAlertBody(window.label, used, input.thresholdPct);
      this.#notify(
        { kind: 'quota_threshold', title: QUOTA_TITLE, body: input.privacy ? maskAlertText(body) : body },
        notified,
      );
    }
    return notified;
  }
}
