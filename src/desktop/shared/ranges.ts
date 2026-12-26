/**
 * Dashboard date-range handling, shared by the bridge types and the renderer.
 *
 * Calendar selections use inclusive `YYYY-MM-DD` day keys. A rolling range
 * also has absolute endpoints; its day keys are only for display/grouping.
 *
 * ## Period overlap
 *
 * Provider-reported usage and billing carry their own periods, which the
 * selected range must be applied to without string guessing:
 *  - an RFC 3339 value is an instant; a period end instant is exclusive, which
 *    is how the provider usage and cost-report buckets are defined;
 *  - a bare `YYYY-MM-DD` value is a whole day; a period end day is inclusive
 *    (an invoice cycle "2026-08-01 .. 2026-08-31" covers August 31); a day
 *    start is midnight UTC of that day.
 * A period with a known start and no end is treated as open ended (it overlaps
 * every range that ends after it began); a period with a known end and no start
 * overlaps every range that begins before it ended. A period with no known
 * boundary is `unknown` and is never guessed into or out of a range.
 */

import { formatDateKey, parseDateKey } from '../../domain/grain.ts';
import { MS_PER_DAY, parseSourceInstant, type InstantWindow } from '../../domain/period.ts';

export { MS_PER_DAY };

export interface DashboardRange {
  readonly from: string;
  readonly to: string;
  readonly rolling24h?: InstantWindow;
}

export type RangePresetId = 'today' | '7d' | '30d' | '90d' | 'custom';

export interface RangePreset {
  readonly id: RangePresetId;
  readonly label: string;
  readonly days?: number;
}

export const RANGE_PRESETS: readonly RangePreset[] = [
  { id: 'today', label: 'Today', days: 1 },
  { id: '7d', label: '7 days', days: 7 },
  { id: '30d', label: '30 days', days: 30 },
  { id: '90d', label: '90 days', days: 90 },
  { id: 'custom', label: 'Custom' },
];

export const RANGE_PRESET_IDS: readonly RangePresetId[] = RANGE_PRESETS.map((preset) => preset.id);

export type FixedRangePresetId = Exclude<RangePresetId, 'custom'>;

export const RANGE_PRESET_DAYS: Readonly<Record<FixedRangePresetId, number>> = {
  today: 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
};

const utcKeyToMs = (key: string): number | undefined => {
  const parts = parseDateKey(key);
  if (parts === undefined) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  if (date.getUTCFullYear() !== parts.year || date.getUTCMonth() !== parts.month - 1 || date.getUTCDate() !== parts.day) return undefined;
  return date.getTime();
};

/** A `YYYY-MM-DD` day key for an epoch-millisecond instant, in UTC. */
export const dayKeyFromUtcMs = (ms: number): string => formatDateKey(ms, 'UTC');

/** Shifts a day key by whole days; `undefined` when the input is not a day key. */
export const addDays = (key: string, delta: number): string | undefined => {
  const ms = utcKeyToMs(key);
  if (ms === undefined) return undefined;
  return dayKeyFromUtcMs(ms + delta * MS_PER_DAY);
};

/** The inclusive preset range ending today: 7d means today and the six days before it. */
export const presetRange = (preset: FixedRangePresetId, now: Date, timeZone?: string): DashboardRange => {
  const to = formatDateKey(now.getTime(), timeZone);
  const days = RANGE_PRESET_DAYS[preset];
  const from = addDays(to, -(days - 1)) ?? to;
  return { from, to };
};

/** The next local calendar day when a Today selection has crossed local midnight. */
export const advanceLocalDay = (requested: DashboardRange, now: Date, timeZone?: string): DashboardRange | undefined => {
  const next = presetRange('today', now, timeZone);
  return requested.from === next.from && requested.to === next.to ? undefined : next;
};

export const MAX_CUSTOM_RANGE_DAYS = 1000;

export interface RangeValidationOk {
  readonly ok: true;
  readonly range: DashboardRange;
  readonly days: number;
}

export interface RangeValidationError {
  readonly ok: false;
  readonly reason: 'missing' | 'invalid' | 'reversed';
  readonly message: string;
}

export type RangeValidation = RangeValidationOk | RangeValidationError;

export const isValidDayKey = (value: string): boolean => utcKeyToMs(value) !== undefined;

/** Validates custom from/to inputs. Inclusive; `from` must not be after `to`. */
export const validateCustomRange = (fromInput: string, toInput: string): RangeValidation => {
  const from = fromInput.trim();
  const to = toInput.trim();
  if (from === '' || to === '') {
    return { ok: false, reason: 'missing', message: 'Enter both a from and a to date.' };
  }
  if (!isValidDayKey(from) || !isValidDayKey(to)) {
    return { ok: false, reason: 'invalid', message: 'Dates must be valid YYYY-MM-DD values.' };
  }
  if (from > to) {
    return { ok: false, reason: 'reversed', message: 'The from date must not be after the to date.' };
  }
  return { ok: true, range: { from, to }, days: rangeDays({ from, to }) };
};

export const rangeDays = (range: DashboardRange): number => {
  const from = utcKeyToMs(range.from);
  const to = utcKeyToMs(range.to);
  if (from === undefined || to === undefined || to < from) return 0;
  return Math.round((to - from) / MS_PER_DAY) + 1;
};

/** Every day key in the inclusive range, in order. Bounded by the range size. */
export const dayKeysInRange = (range: DashboardRange): readonly string[] => {
  const keys: string[] = [];
  let cursor = range.from;
  let guard = 0;
  while (isValidDayKey(cursor) && cursor <= range.to && guard < MAX_CUSTOM_RANGE_DAYS) {
    keys.push(cursor);
    const next = addDays(cursor, 1);
    if (next === undefined) break;
    cursor = next;
    guard += 1;
  }
  return keys;
};

/** Immediately preceding inclusive window of equal duration, including leap/year boundaries. */
export const previousEquivalentRange = (range: DashboardRange): DashboardRange | undefined => {
  if (range.rolling24h) return undefined;
  const days = rangeDays(range);
  if (days <= 0) return undefined;
  const from = addDays(range.from, -days);
  const to = addDays(range.from, -1);
  return from === undefined || to === undefined ? undefined : { from, to };
};

export const rangeLabel = (range: DashboardRange): string => range.rolling24h
  ? `${range.rolling24h.start} to ${range.rolling24h.end}`
  : `${range.from} to ${range.to}`;

export const sameRange = (left: DashboardRange, right: DashboardRange): boolean =>
  left.from === right.from && left.to === right.to &&
  left.rolling24h?.start === right.rolling24h?.start && left.rolling24h?.end === right.rolling24h?.end;

export interface PeriodInput {
  readonly start?: string | undefined;
  readonly end?: string | undefined;
}

export interface PeriodBoundary {
  readonly kind: 'date_key' | 'instant';
  readonly ms: number;
}

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses one stored period boundary. RFC 3339 (or any value with a time part)
 * is an instant; a strict date key is a whole day.
 */
export const parsePeriodBoundary = (value: string): PeriodBoundary | undefined => {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (DATE_KEY_RE.test(trimmed)) {
    const ms = utcKeyToMs(trimmed);
    return ms === undefined ? undefined : { kind: 'date_key', ms };
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) return undefined;
  return { kind: 'instant', ms };
};

export interface RangeBounds {
  readonly startMs: number;
  readonly endMs: number;
}

const rangeBounds = (range: DashboardRange): RangeBounds | undefined => {
  if (range.rolling24h) {
    const startMs = parseSourceInstant(range.rolling24h.start), endMs = parseSourceInstant(range.rolling24h.end);
    return startMs !== undefined && endMs !== undefined && endMs - startMs === MS_PER_DAY ? { startMs, endMs } : undefined;
  }
  const from = utcKeyToMs(range.from);
  const to = utcKeyToMs(range.to);
  if (from === undefined || to === undefined || to < from) return undefined;
  // Inclusive day range -> half-open [start, end) in instants.
  return { startMs: from, endMs: to + MS_PER_DAY };
};

export type PeriodRangeStatus = 'overlap' | 'outside' | 'unknown';

/** Timestamped samples use completion time; saved day buckets are calendar-only. */
export const completionInRange = (completedAt: string | null, periodKey: string, range: DashboardRange): boolean => {
  if (!range.rolling24h) return periodRangeStatus({ start: periodKey, end: periodKey }, range) === 'overlap';
  const bounds = rangeBounds(range), completion = parseSourceInstant(completedAt);
  return !!bounds && completion !== undefined && completion >= bounds.startMs && completion <= bounds.endMs;
};

/**
 * Applies the selected range to a record whose period may be partly or wholly
 * unavailable. Only known boundaries participate; an unresolvable period is
 * reported as `unknown` so the caller can surface it instead of dropping it.
 */
export const periodRangeStatus = (period: PeriodInput, range: DashboardRange): PeriodRangeStatus => {
  const bounds = rangeBounds(range);
  const start = period.start === undefined || period.start.trim() === '' ? undefined : parsePeriodBoundary(period.start);
  const end = period.end === undefined || period.end.trim() === '' ? undefined : parsePeriodBoundary(period.end);

  if (start === undefined && end === undefined) return 'unknown';
  if (bounds === undefined) return 'unknown';

  if (start !== undefined && end !== undefined) {
    // A date-key end is the last included day; an instant end is exclusive.
    const endMsExclusive = end.kind === 'date_key' ? end.ms + MS_PER_DAY : end.ms;
    if (endMsExclusive <= start.ms) return 'unknown';
    // Half-open [periodStart, periodEnd) against half-open [rangeStart, rangeEnd).
    return start.ms < bounds.endMs && endMsExclusive > bounds.startMs ? 'overlap' : 'outside';
  }

  if (start !== undefined) {
    // Open ended: it began at `start.ms` and no end is known.
    return start.ms < bounds.endMs ? 'overlap' : 'outside';
  }

  // End known, start unknown: it ended at `end` (exclusive for instants).
  const endOnly = end as PeriodBoundary;
  const endMsExclusive = endOnly.kind === 'date_key' ? endOnly.ms + MS_PER_DAY : endOnly.ms;
  return endMsExclusive > bounds.startMs ? 'overlap' : 'outside';
};

export interface RangeFilterResult<T> {
  readonly inRange: readonly T[];
  readonly outsideRange: readonly T[];
  readonly unknownPeriod: readonly T[];
}

export const filterByRange = <T>(
  items: readonly T[],
  range: DashboardRange,
  periodOf: (item: T) => PeriodInput,
): RangeFilterResult<T> => {
  const inRange: T[] = [];
  const outsideRange: T[] = [];
  const unknownPeriod: T[] = [];
  for (const item of items) {
    const status = periodRangeStatus(periodOf(item), range);
    if (status === 'overlap') inRange.push(item);
    else if (status === 'outside') outsideRange.push(item);
    else unknownPeriod.push(item);
  }
  return { inRange, outsideRange, unknownPeriod };
};

/** Billing inclusion is stricter than evidence-list overlap.
 * UTC date keys are inclusive; offset-bearing instants have exclusive ends.
 * Open, malformed and reversed intervals cannot be attributed in full.
 */
export const billingPeriodStatus = (period: PeriodInput, range: DashboardRange): 'contained'|'partial'|'outside'|'unknown' => {
  const bounds=rangeBounds(range);
  const strict=(value:string|undefined):PeriodBoundary|undefined=>{
    if(!value)return undefined;
    if(DATE_KEY_RE.test(value))return parsePeriodBoundary(value);
    if (range.rolling24h) {
      const ms = parseSourceInstant(value);
      return ms === undefined ? undefined : { kind: 'instant', ms };
    }
    if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)||!isValidDayKey(value.slice(0,10)))return undefined;
    return parsePeriodBoundary(value);
  };
  const start=strict(period.start),end=strict(period.end);
  if(!bounds||!start||!end)return 'unknown';
  const endMs=end.kind==='date_key'?end.ms+MS_PER_DAY:end.ms;
  if(endMs<=start.ms)return 'unknown';
  if(start.ms>=bounds.endMs||endMs<=bounds.startMs)return 'outside';
  return start.ms>=bounds.startMs&&endMs<=bounds.endMs?'contained':'partial';
};