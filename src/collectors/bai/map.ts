/**
 * Pure mapping of a documented B.AI GET /v1/balance JSON body onto separate
 * QuotaSnapshot and BalanceSnapshot records.
 *
 * Credits stay Credits. Remaining is never computed and stored as if B.AI
 * reported it. Unknown extra fields are ignored.
 */

import { known, notApplicable, notProvided } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import { withBalanceHash, withQuotaHash } from '../../domain/records.ts';
import type { BalanceSnapshot, QuotaSnapshot } from '../../domain/records.ts';

export const BAI_PROVIDER = 'B.AI';
export const BAI_CURRENCY = 'BAI_CREDIT';
export const BAI_QUOTA_SOURCE_ID = 'bai-quota';
export const BAI_BALANCE_SOURCE_ID = 'bai-balance';
export const BAI_WINDOW_KIND = 'member-quota';
export const BAI_PERSONAL_BALANCE_KIND = 'personal-credit';
export const BAI_TEAM_BALANCE_KIND = 'team-credit';

const KEY_TYPE = 'api_key_type';

export type BaiMappedState = {
  readonly quotas: readonly QuotaSnapshot[];
  readonly balances: readonly BalanceSnapshot[];
};

export type BaiMapResult =
  | { readonly status: 'ok'; readonly state: BaiMappedState }
  | { readonly status: 'error'; readonly code: string; readonly message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const integerWhenPresent = (value: unknown): Metric<number> | 'invalid' | 'omitted' => {
  if (value === undefined || value === null) return 'omitted';
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return 'invalid';
  return known(value);
};

const textWhenPresent = (value: unknown): Metric<string> => {
  if (typeof value !== 'string' || value.trim().length === 0) return notProvided<string>();
  return known(value);
};

export const observedAtFromProviderTimestamp = (timestamp: unknown, fallback: string): string => {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return fallback;
  const milliseconds = timestamp > 1e12 ? timestamp : timestamp * 1000;
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.toISOString();
};

const accountFrom = (data: Record<string, unknown>): Metric<string> => textWhenPresent(data['user_id']);

const mapPersonalBalance = (data: Record<string, unknown>, observedAt: string): BaiMapResult => {
  const parsed = integerWhenPresent(data['personal_balance']);
  if (parsed === 'invalid') {
    return { status: 'error', code: 'malformed_payload', message: 'personal balance was not an integer' };
  }
  if (parsed === 'omitted') {
    return { status: 'ok', state: { quotas: [], balances: [] } };
  }
  return {
    status: 'ok',
    state: {
      quotas: [],
      balances: [
        withBalanceHash({
          sourceId: BAI_BALANCE_SOURCE_ID,
          collectorId: BAI_BALANCE_SOURCE_ID,
          provider: known(BAI_PROVIDER),
          account: accountFrom(data),
          balanceKind: BAI_PERSONAL_BALANCE_KIND,
          balance: parsed,
          currency: known(BAI_CURRENCY),
          provenance: 'provider_reported',
          confidence: 'high',
          observedAt,
        }),
      ],
    },
  };
};

const mapTeam = (data: Record<string, unknown>, team: Record<string, unknown>, observedAt: string): BaiMapResult => {
  const limitType = team['quota_limit_type'];
  const quotas: QuotaSnapshot[] = [];
  const balances: BalanceSnapshot[] = [];

  if (typeof limitType === 'string' && limitType.length > 0) {
    const unlimited = limitType === 'unlimited';
    const limited = limitType === 'limited';
    const consumedParsed = integerWhenPresent(team['member_quota_used']);
    const allowanceParsed = integerWhenPresent(team['member_quota_limit']);
    if (consumedParsed === 'invalid' || allowanceParsed === 'invalid') {
      return { status: 'error', code: 'malformed_payload', message: 'quota metric was not an integer' };
    }

    const resetAt = textWhenPresent(team['quota_reset_at']);
    const resetInterval = integerWhenPresent(team['member_reset_interval']);
    if (resetInterval === 'invalid') {
      return { status: 'error', code: 'malformed_payload', message: 'reset interval was not an integer' };
    }

    quotas.push(
      withQuotaHash({
        sourceId: BAI_QUOTA_SOURCE_ID,
        collectorId: BAI_QUOTA_SOURCE_ID,
        provider: known(BAI_PROVIDER),
        account: accountFrom(data),
        windowKind: BAI_WINDOW_KIND,
        unit: 'credits',
        limitMode: known(limitType),
        role: textWhenPresent(team['team_role']),
        allowance: unlimited ? notApplicable<number>() : allowanceParsed === 'omitted' ? notProvided<number>() : allowanceParsed,
        consumed: consumedParsed === 'omitted' ? notProvided<number>() : consumedParsed,
        remaining: unlimited || limited ? (unlimited ? notApplicable<number>() : notProvided<number>()) : notProvided<number>(),
        windowStart: notProvided<string>(),
        windowEnd: notProvided<string>(),
        resetAt,
        resetIntervalSeconds: resetInterval === 'omitted' ? notProvided<number>() : resetInterval,
        provenance: 'provider_reported',
        confidence: 'high',
        observedAt,
      }),
    );
  }

  const teamBalance = integerWhenPresent(team['team_balance']);
  if (teamBalance === 'invalid') {
    return { status: 'error', code: 'malformed_payload', message: 'team balance was not an integer' };
  }
  if (teamBalance !== 'omitted') {
    balances.push(
      withBalanceHash({
        sourceId: BAI_BALANCE_SOURCE_ID,
        collectorId: BAI_BALANCE_SOURCE_ID,
        provider: known(BAI_PROVIDER),
        account: accountFrom(data),
        balanceKind: BAI_TEAM_BALANCE_KIND,
        balance: teamBalance,
        currency: known(BAI_CURRENCY),
        provenance: 'provider_reported',
        confidence: 'high',
        observedAt,
      }),
    );
  }

  return { status: 'ok', state: { quotas, balances } };
};

export const mapBaiBalancePayload = (payload: unknown, observedFallback: string): BaiMapResult => {
  if (!isRecord(payload)) {
    return { status: 'error', code: 'malformed_json', message: 'provider response was not an object' };
  }
  if (payload['success'] === false) {
    return { status: 'error', code: 'success_false', message: 'provider reported an unsuccessful response' };
  }
  if (payload['success'] !== true) {
    return { status: 'error', code: 'malformed_payload', message: 'provider response did not report success' };
  }
  const data = payload['data'];
  if (!isRecord(data)) {
    return { status: 'error', code: 'malformed_payload', message: 'provider response data was missing' };
  }

  const observedAt = observedAtFromProviderTimestamp(data['timestamp'], observedFallback);
  const keyType = data[KEY_TYPE];

  if (keyType === 'personal') {
    return mapPersonalBalance(data, observedAt);
  }
  if (keyType === 'team') {
    const team = data['team'];
    if (!isRecord(team)) {
      return { status: 'error', code: 'malformed_payload', message: 'team payload was missing' };
    }
    return mapTeam(data, team, observedAt);
  }
  if (typeof keyType === 'string') {
    // Forward-compatible key type: do not invent snapshots.
    return { status: 'ok', state: { quotas: [], balances: [] } };
  }
  return { status: 'error', code: 'malformed_payload', message: 'credential type was missing' };
};
