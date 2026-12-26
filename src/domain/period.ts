/**
 * UTC period helpers for provider-usage reconciliation buckets.
 *
 * Provider organization usage uses complete UTC calendar days. The default
 * window is seven complete days ending at the current UTC midnight, so the
 * incomplete current day is never collected.
 */

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface InstantWindow {
  readonly start: string;
  readonly end: string;
}

/** Parse a source instant without accepting a day key, implicit zone or rounded sub-ms stamp. */
export const parseSourceInstant = (value: string | null | undefined): number | undefined => {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,3})0*)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (match === null || match[0] !== value) return undefined;
  const [, dateTime, fraction, zone] = match;
  const day = value.slice(0, 10);
  const midnight = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) return undefined;
  const ms = Date.parse(`${dateTime}${fraction === undefined ? '' : `.${fraction}`}${zone}`);
  return Number.isFinite(ms) ? ms : undefined;
};

export const utcMidnight = (date: Date): Date =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

export interface UtcDayWindow {
  readonly start: Date;
  readonly end: Date;
}

/** Seven complete UTC days: [end - 7d, end) where end is the current UTC midnight. */
export const completeUtcDaysWindow = (now: Date, days = 7): UtcDayWindow => {
  const end = utcMidnight(now);
  const start = new Date(end.getTime() - days * MS_PER_DAY);
  return { start, end };
};

export const canonicalUtcRfc3339 = (date: Date): string => date.toISOString();

export const unixSecondsToUtcRfc3339 = (seconds: number): string | undefined => {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return undefined;
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
};

export const rfc3339ToCanonicalUtc = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
};
