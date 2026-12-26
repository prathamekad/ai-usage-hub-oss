/**
 * Availability-aware display helpers for the D2 dashboard read models.
 *
 * Every quantitative surface in this app has to distinguish four things that a
 * plain number would collapse: a measured value (including a measured zero), an
 * unknown, a field the source's schema does not have, and a metric that does
 * not apply. D2 adds two more states that are about *us*, not the provider:
 *
 *  - `no_data`      nothing has been collected for this surface yet, and
 *  - `unavailable`  a collector exists and reports the surface unavailable.
 *
 * Neither is a value, and none of the six states may ever render as `0`.
 */

import { describeMetric } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
export type { Metric } from '../../domain/availability.ts';

export type FieldState =
  | 'known'
  | 'unknown'
  | 'not_provided'
  | 'not_applicable'
  | 'no_data'
  | 'unavailable';

export interface FieldText {
  readonly state: FieldState;
  readonly text: string;
  /**
   * The exact value behind a compacted `text` (for example `1.25K` carries
   * `1,250`), for title/tooltip/accessibility text. Rendering always shows
   * `text`; this is never a substitute for the compact presentation.
   */
  readonly title?: string;
}

/** No collection has produced a row for this surface yet. */
export const NO_DATA_TEXT = 'no data';
/** A collector exists for this surface and reports it unavailable. */
export const UNAVAILABLE_TEXT = 'unavailable';

export const noDataField = (): FieldText => ({ state: 'no_data', text: NO_DATA_TEXT });
export const unavailableField = (): FieldText => ({ state: 'unavailable', text: UNAVAILABLE_TEXT });

export const formatCount = (value: number): string => value.toLocaleString('en-US');

/** toFixed(2) always yields two decimals; drop a trailing ".00" or bare "0". */
const scaledCountText = (value: number, divisor: number): string => {
  const fixed = (value / divisor).toFixed(2);
  return fixed.endsWith('.00') ? fixed.slice(0, -3) : fixed.endsWith('0') ? fixed.slice(0, -1) : fixed;
};

/**
 * Presentation-only compaction for token and request counts: `950` stays
 * `950`, `1,250` -> `1.25K`, `12,450,000` -> `12.45 mil`, `2,350,000,000` ->
 * `2.35 B`. At most two decimals with trailing zeros removed, a known zero
 * stays `0`, and a value whose rounded mantissa would be `1000` rolls over to
 * the next unit (`999,999` -> `1 mil`, never `1000K`). Never applied to money,
 * quota units, exact billing decimal text, percentages, ratios or timestamps —
 * and never to a stored or computed value: raw metrics keep full precision.
 */
export const formatCompactCount = (value: number): string => {
  const magnitude = Math.abs(value);
  if (!Number.isFinite(value) || magnitude < 1000) return formatCount(value);
  const [divisor, suffix]: [number, string] =
    magnitude >= 1_000_000_000 ? [1_000_000_000, ' B'] : magnitude >= 1_000_000 ? [1_000_000, ' mil'] : [1000, 'K'];
  const text = scaledCountText(value, divisor);
  // Rounding never shows 1000 of a lower unit: roll over to the unit above.
  if (text !== '1000') return `${text}${suffix}`;
  if (divisor === 1000) return `${scaledCountText(value, 1_000_000)} mil`;
  if (divisor === 1_000_000) return `${scaledCountText(value, 1_000_000_000)} B`;
  return `${text}${suffix}`;
};

/** Renders a metric as text, preserving every non-known state as its label. */
export const fieldText = <T>(metric: Metric<T>, format: (value: T) => string): FieldText =>
  metric.state === 'known'
    ? { state: 'known', text: format(metric.value) }
    : { state: metric.state, text: describeMetric(metric) };

export const countField = (metric: Metric<number>): FieldText => fieldText(metric, formatCount);

/**
 * Compact count field for token and request counts. Presentation only: the
 * exact integer rides along in `title` for tooltips, and every non-known state
 * still renders as its semantic label.
 */
export const compactCountField = (metric: Metric<number>): FieldText =>
  metric.state === 'known'
    ? { state: 'known', text: formatCompactCount(metric.value), title: formatCount(metric.value) }
    : fieldText(metric, formatCompactCount);

export const textField = (metric: Metric<string>): FieldText =>
  fieldText(metric, (value) => value);

export const percentField = (metric: Metric<number>): FieldText =>
  fieldText(metric, (value) => `${(value * 100).toFixed(1)}%`);

export const ratioField = (metric: Metric<number>): FieldText =>
  fieldText(metric, (value) => `${value.toFixed(2)}×`);

/**
 * Exact provider decimal text (see domain/decimal.ts). Parsing this through
 * `Number` for display would lose digits and can never be used for arithmetic:
 * the authoritative string is shown unchanged.
 */
export const exactAmountText = (metric: Metric<string>): FieldText =>
  fieldText(metric, (value) => value);

const pad2 = (value: string): string => (value.length >= 2 ? value : `0${value}`);

/** `2026-09-28T09:30:00.000Z` -> `2026-09-28 09:30 UTC`. Never guesses a zone. */
export const formatUtcStamp = (value: string | undefined): string => {
  if (value === undefined || value.length < 16) return value ?? '';
  const day = value.slice(0, 10);
  const hour = value.slice(11, 13);
  const minute = value.slice(14, 16);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}$/.test(hour) || !/^\d{2}$/.test(minute)) return value;
  return `${day} ${pad2(hour)}:${pad2(minute)} UTC`;
};

/** Windows-local display only. Stored timestamps remain ISO/UTC and are never rewritten. */
export const formatSystemStamp = (
  value: string | undefined,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string => {
  if (value === undefined) return '';
  // Date-only values represent reporting periods, not instants.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
    const shortZone = /^(Asia\/Calcutta|Asia\/Kolkata)$/.test(timeZone)
      ? 'IST'
      : new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
          .formatToParts(date).find((part) => part.type === 'timeZoneName')?.value ?? timeZone;
    return `${parts['year']}-${parts['month']}-${parts['day']} ${parts['hour']}:${parts['minute']} ${shortZone}`;
  } catch {
    // Avoid a misleading time-zone label if the runtime rejects an invalid zone.
    return value;
  }
};

const shortZoneName = (timeZone: string | undefined, now: Date): string => {
  const zone = timeZone && timeZone.trim() !== '' ? timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (/^(Asia\/Calcutta|Asia\/Kolkata)$/.test(zone)) return 'IST';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' })
      .formatToParts(now)
      .find((part) => part.type === 'timeZoneName')?.value ?? zone;
  } catch {
    return zone;
  }
};

/** Banner for the Today preset. The day key is local; the reset is local midnight. */
export const localDayResetLabel = (day: string, timeZone?: string, now = new Date()): string =>
  `Today · ${day} (resets at 12:00 AM ${shortZoneName(timeZone, now)})`;

/** The display zone follows Windows; legacy Asia/Calcutta is the same zone as Asia/Kolkata. */
export const systemTimeZoneLabel = (
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string => /^(Asia\/Calcutta|Asia\/Kolkata)$/.test(timeZone)
  ? 'Asia/Kolkata (IST, UTC+05:30) - Windows system'
  : `${timeZone} - Windows system`;

export const formatIsoDay = (value: string): string => (value.length >= 10 ? value.slice(0, 10) : value);

export type Tone = 'ok' | 'warn' | 'bad' | 'unavailable' | 'neutral';

/** Collector run statuses, as recorded in `collect_runs`. */
export const collectRunTone = (status: string): Tone => {
  switch (status) {
    case 'ok':
      return 'ok';
    case 'partial':
      return 'warn';
    case 'empty':
      return 'neutral';
    case 'unavailable':
      return 'unavailable';
    default:
      return 'bad';
  }
};

export const fieldTone = (state: FieldState): Tone => {
  switch (state) {
    case 'known':
      return 'ok';
    case 'no_data':
    case 'unavailable':
      return 'unavailable';
    default:
      return 'neutral';
  }
};

export const refreshTone = (status: string): Tone => {
  switch (status) {
    case 'ok':
      return 'ok';
    case 'running':
      return 'warn';
    case 'error':
      return 'bad';
    default:
      return 'neutral';
  }
};

/**
 * A refresh action is unavailable while the shell already has work in flight:
 * either our own snapshot load (`busy`) or a run the main process reported as
 * `running` (a refresh started here or anywhere else). Both mean a duplicate
 * click must do nothing.
 */
export const refreshActionDisabled = (state: { readonly busy: boolean; readonly refreshStatus: string }): boolean =>
  state.busy || state.refreshStatus === 'running';

export const refreshActionLabel = (state: { readonly busy: boolean; readonly refreshStatus: string }): string =>
  refreshActionDisabled(state) ? 'Refreshing…' : 'Refresh now';

/**
 * Widest known bar in a series, for chart scaling. Unknown and missing values do
 * not participate — a chart is never scaled by a value we do not have.
 */
export const knownMax = (values: readonly number[]): number => {
  let max = 0;
  for (const value of values) {
    if (Number.isFinite(value) && value > max) max = value;
  }
  return max;
};
