/**
 * Pure window, request, and mapping for the documented xAI Management
 * historical-usage analytics contract.
 *
 * POST /v1/billing/teams/{team_id}/usage is requested with TIME_UNIT_DAY,
 * metric `usd`, AGGREGATION_SUM, groupBy description, and no filters. Series
 * are aggregated into one team/day USD BillingRecord. Group descriptions,
 * groupLabels, and any other analytics dimensions are never copied.
 */

import { known } from '../../domain/availability.ts';
import { addCanonicalDecimalTexts, canonicalDecimalFromNumber } from '../../domain/decimal.ts';
import { costReportRecordKey, withBillingHash } from '../../domain/records.ts';
import type { BillingRecord } from '../../domain/records.ts';
import { XAI_COLLECTOR_VERSION, XAI_PROVIDER } from './map.ts';

export { XAI_COLLECTOR_VERSION };

export const XAI_HISTORICAL_COST_SOURCE_ID = 'xai-management-usage-costs';
export const XAI_HISTORICAL_COST_CURRENCY = 'USD';
export const XAI_HISTORICAL_USAGE_DAYS = 7;
export const XAI_HISTORICAL_USAGE_TIMEZONE = 'Etc/GMT';
export const XAI_HISTORICAL_USAGE_TIME_UNIT = 'TIME_UNIT_DAY';
export const XAI_HISTORICAL_USAGE_METRIC = 'usd';
export const XAI_HISTORICAL_USAGE_AGGREGATION = 'AGGREGATION_SUM';
export const XAI_HISTORICAL_USAGE_GROUP_BY = 'description';

export type XaiHistoricalCostMapResult =
  | { readonly status: 'ok'; readonly records: readonly BillingRecord[] }
  | { readonly status: 'empty' }
  | { readonly status: 'partial'; readonly code: 'cardinality_limit_reached'; readonly message: string }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const pad2 = (value: number): string => String(value).padStart(2, '0');

export const utcDayString = (date: Date): string =>
  `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;

export const utcDayStartIso = (day: string): string => `${day}T00:00:00.000Z`;

export const utcNextMidnightIso = (day: string): string => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) {
    throw new Error('utc day was not YYYY-MM-DD');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  return new Date(Date.UTC(year, month - 1, date + 1)).toISOString();
};

/**
 * Seven complete UTC calendar days ending yesterday (UTC), excluding the
 * current UTC day.
 */
export const previousCompleteUtcDays = (now: Date, count: number = XAI_HISTORICAL_USAGE_DAYS): readonly string[] => {
  const currentUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days: string[] = [];
  for (let offset = count; offset >= 1; offset -= 1) {
    days.push(utcDayString(new Date(currentUtcMidnight - offset * 86_400_000)));
  }
  return days;
};

export interface XaiHistoricalUsageRequestBody {
  readonly analyticsRequest: {
    readonly timeRange: {
      readonly startTime: string;
      readonly endTime: string;
      readonly timezone: typeof XAI_HISTORICAL_USAGE_TIMEZONE;
    };
    readonly timeUnit: typeof XAI_HISTORICAL_USAGE_TIME_UNIT;
    readonly values: readonly [{ readonly name: typeof XAI_HISTORICAL_USAGE_METRIC; readonly aggregation: typeof XAI_HISTORICAL_USAGE_AGGREGATION }];
    readonly groupBy: readonly [typeof XAI_HISTORICAL_USAGE_GROUP_BY];
    readonly filters: readonly [];
  };
}

export const buildXaiHistoricalUsageRequest = (days: readonly string[]): XaiHistoricalUsageRequestBody => {
  const startDay = days[0];
  const endDay = days[days.length - 1];
  if (startDay === undefined || endDay === undefined) {
    throw new Error('historical usage window requires at least one day');
  }
  return {
    analyticsRequest: {
      timeRange: {
        startTime: `${startDay} 00:00:00`,
        endTime: `${endDay} 23:59:59`,
        timezone: XAI_HISTORICAL_USAGE_TIMEZONE,
      },
      timeUnit: XAI_HISTORICAL_USAGE_TIME_UNIT,
      values: [{ name: XAI_HISTORICAL_USAGE_METRIC, aggregation: XAI_HISTORICAL_USAGE_AGGREGATION }],
      groupBy: [XAI_HISTORICAL_USAGE_GROUP_BY],
      filters: [],
    },
  };
};

const RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const utcDayOfTimestamp = (timestamp: string): string | undefined => {
  if (!RFC3339.test(timestamp)) return undefined;
  const instant = new Date(timestamp);
  if (Number.isNaN(instant.getTime())) return undefined;
  return utcDayString(instant);
};

const groupIdentity = (group: unknown): string | undefined => {
  if (!Array.isArray(group) || group.length !== 1) return undefined;
  const value = group[0];
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value;
};

export const mapXaiHistoricalUsage = (
  payload: unknown,
  options: {
    readonly teamId: string;
    readonly requestedDays: readonly string[];
    readonly observedAt: string;
  },
): XaiHistoricalCostMapResult => {
  if (!isRecord(payload)) {
    return { status: 'error', code: 'malformed_json', message: 'historical usage response was not an object' };
  }
  if (typeof payload['limitReached'] !== 'boolean') {
    return { status: 'error', code: 'malformed_payload', message: 'limitReached was not a boolean' };
  }
  if (payload['limitReached'] === true) {
    return {
      status: 'partial',
      code: 'cardinality_limit_reached',
      message: 'provider reported that historical usage results were truncated',
    };
  }
  const timeSeries = payload['timeSeries'];
  if (!Array.isArray(timeSeries)) {
    return { status: 'error', code: 'malformed_payload', message: 'timeSeries was not an array' };
  }
  if (timeSeries.length === 0) {
    return { status: 'empty' };
  }

  const requested = options.requestedDays;
  const totals = new Map<string, string>();
  const identities = new Set<string>();

  for (const series of timeSeries) {
    if (!isRecord(series)) {
      return { status: 'error', code: 'malformed_series', message: 'time series entry was not an object' };
    }
    const identity = groupIdentity(series['group']);
    if (identity === undefined) {
      return { status: 'error', code: 'malformed_group', message: 'time series group was missing or ambiguous' };
    }
    if (identities.has(identity)) {
      return { status: 'error', code: 'duplicate_group', message: 'time series group identities were not unique' };
    }
    identities.add(identity);

    const dataPoints = series['dataPoints'];
    if (!Array.isArray(dataPoints)) {
      return { status: 'error', code: 'malformed_points', message: 'dataPoints was not an array' };
    }
    if (dataPoints.length !== requested.length) {
      return { status: 'error', code: 'incomplete_series', message: 'time series did not contain exactly one point per requested day' };
    }

    const seenTimestamps = new Set<string>();
    const seenDays = new Set<string>();
    for (const point of dataPoints) {
      if (!isRecord(point)) {
        return { status: 'error', code: 'malformed_point', message: 'data point was not an object' };
      }
      const timestamp = point['timestamp'];
      if (typeof timestamp !== 'string') {
        return { status: 'error', code: 'invalid_timestamp', message: 'data point timestamp was not an RFC3339 string' };
      }
      if (seenTimestamps.has(timestamp)) {
        return { status: 'error', code: 'duplicate_timestamp', message: 'data point timestamps were not unique' };
      }
      seenTimestamps.add(timestamp);
      const day = utcDayOfTimestamp(timestamp);
      if (day === undefined) {
        return { status: 'error', code: 'invalid_timestamp', message: 'data point timestamp was not valid RFC3339' };
      }
      if (!requested.includes(day)) {
        return { status: 'error', code: 'out_of_window', message: 'data point timestamp was outside the requested window' };
      }
      if (seenDays.has(day)) {
        return { status: 'error', code: 'duplicate_day', message: 'time series contained more than one point for a requested day' };
      }
      seenDays.add(day);

      const values = point['values'];
      if (!Array.isArray(values) || values.length !== 1) {
        return { status: 'error', code: 'malformed_values', message: 'data point did not contain exactly one value' };
      }
      const raw = values[0];
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return { status: 'error', code: 'malformed_values', message: 'data point value was not a finite number' };
      }
      const converted = canonicalDecimalFromNumber(raw);
      if (!converted.ok) {
        return { status: 'error', code: 'malformed_values', message: converted.message };
      }
      const previous = totals.get(day);
      if (previous === undefined) {
        totals.set(day, converted.value);
        continue;
      }
      const summed = addCanonicalDecimalTexts(previous, converted.value);
      if (!summed.ok) {
        return { status: 'error', code: 'aggregation_failed', message: summed.message };
      }
      totals.set(day, summed.value);
    }

    for (const day of requested) {
      if (!seenDays.has(day)) {
        return { status: 'error', code: 'incomplete_series', message: 'time series was missing a requested day' };
      }
    }
  }

  const records: BillingRecord[] = [];
  for (const day of requested) {
    const amountText = totals.get(day);
    if (amountText === undefined) {
      return { status: 'error', code: 'incomplete_series', message: 'daily aggregate was missing a requested day' };
    }
    const periodStart = utcDayStartIso(day);
    const periodEnd = utcNextMidnightIso(day);
    records.push(
      withBillingHash({
        sourceId: XAI_HISTORICAL_COST_SOURCE_ID,
        collectorId: XAI_HISTORICAL_COST_SOURCE_ID,
        provider: XAI_PROVIDER,
        account: known(options.teamId),
        periodStart: known(periodStart),
        periodEnd: known(periodEnd),
        amount: known(amountText),
        currency: known(XAI_HISTORICAL_COST_CURRENCY),
        billingKind: 'cost_report',
        recordKey: costReportRecordKey(periodStart, periodEnd),
        invoiceId: { state: 'not_applicable' },
        invoiceStatus: { state: 'not_applicable' },
        provenance: 'provider_reported',
        confidence: 'high',
        observedAt: options.observedAt,
      }),
    );
  }
  return { status: 'ok', records };
};
