/**
 * Dashboard day ranges and elapsed-time windows.
 */

import { formatDateKey, parseDateKey } from '../domain/grain.ts';
import { MS_PER_DAY, type InstantWindow } from '../domain/period.ts';

export interface DateRange {
  readonly from: string;
  readonly to: string;
}


export const rolling24hWindow = (now: Date): InstantWindow => ({
  start: new Date(now.getTime() - MS_PER_DAY).toISOString(),
  end: now.toISOString(),
});

/** Inclusive local calendar day containing `now`. The 24H preset uses this, not a rolling instant. */
export const localCalendarDay = (now: Date, timeZone?: string): DateRange => {
  const day = formatDateKey(now.getTime(), timeZone);
  return { from: day, to: day };
};

export const windowDayRange = (window: InstantWindow, timeZone?: string): DateRange => ({
  from: formatDateKey(Date.parse(window.start), timeZone),
  to: formatDateKey(Date.parse(window.end), timeZone),
});


export const defaultDashboardRange = (now: Date, timeZone?: string): DateRange => {
  const to = formatDateKey(now.getTime(), timeZone);
  const parts = parseDateKey(to);
  if (parts === undefined) {
    const fallbackTo = formatDateKey(now.getTime());
    const fallbackFrom = formatDateKey(now.getTime() - 6 * MS_PER_DAY);
    return { from: fallbackFrom, to: fallbackTo };
  }
  const toUtc = Date.UTC(parts.year, parts.month - 1, parts.day);
  const from = formatDateKey(toUtc - 6 * MS_PER_DAY, 'UTC');
  return { from, to };
};
