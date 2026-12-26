/**
 * Reporting grains and period-key handling.
 *
 * A period key is a stable, timezone-resolved label for a reporting window:
 *  - daily:   YYYY-MM-DD
 *  - weekly:  YYYY-Www (ISO week)
 *  - monthly: YYYY-MM
 *  - session: the source's session identifier
 *
 * Day attribution follows the source: local-history collectors group by their
 * own locale-aware day (the collector records the timezone it used so the key
 * can be reinterpreted later).
 */

export type Grain = 'daily' | 'weekly' | 'monthly' | 'session';

export const GRAINS: readonly Grain[] = ['daily', 'weekly', 'monthly', 'session'];

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface DateParts {
  year: number;
  month: number;
  day: number;
}

export const parseDateKey = (key: string): DateParts | undefined => {
  const match = DATE_RE.exec(key);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return { year, month, day };
};

export const isDateKey = (key: string): boolean => parseDateKey(key) !== undefined;

/**
 * Formats an epoch-millisecond timestamp as YYYY-MM-DD in the given timezone.
 * When no timezone is supplied the host local zone is used.
 */
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

const dateFormatter = (timeZone?: string): Intl.DateTimeFormat => {
  const key = timeZone ?? '';
  const cached = dateFormatters.get(key);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  dateFormatters.set(key, created);
  return created;
};

export const formatDateKey = (epochMs: number, timeZone?: string): string =>
  dateFormatter(timeZone).format(new Date(epochMs));

/** Formats an epoch-millisecond timestamp as YYYY-MM in the given timezone. */
export const formatMonthKey = (epochMs: number, timeZone?: string): string => formatDateKey(epochMs, timeZone).slice(0, 7);

export const formatEpochMillis = (epochMs: number): string => new Date(epochMs).toISOString();

/**
 * The host's IANA timezone, if it can be resolved. Collectors pass this
 * explicitly to child processes so day grouping is deterministic across runs.
 */
export const detectLocalTimeZone = (): string | undefined => {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone && zone.length > 0 ? zone : undefined;
  } catch {
    return undefined;
  }
};
