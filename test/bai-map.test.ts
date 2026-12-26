import { test } from 'node:test';
import assert from 'node:assert/strict';
import { valueOf } from '../src/domain/availability.ts';
import { mapBaiBalancePayload, observedAtFromProviderTimestamp } from '../src/collectors/bai/map.ts';
import {
  PROVIDER_ERROR_MARKER,
  PROVIDER_TIMESTAMP_MS,
  personalBalancePayload,
  successFalsePayload,
  teamAdminLimitedPayload,
  teamLimitedZeroAllowancePayload,
  teamMemberLimitedNoBalancePayload,
  teamMemberUnlimitedPayload,
  teamOmittedOptionalFieldsPayload,
} from './helpers/bai.ts';

const fallback = '2026-09-27T00:00:00.000Z';

test('personal balance maps to BAI_CREDIT and invents no quota', () => {
  const mapped = mapBaiBalancePayload(personalBalancePayload(1_250_000), fallback);
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(mapped.state.quotas.length, 0);
  assert.equal(mapped.state.balances.length, 1);
  const balance = mapped.state.balances[0]!;
  assert.equal(valueOf(balance.provider), 'B.AI');
  assert.equal(balance.balanceKind, 'personal-credit');
  assert.equal(valueOf(balance.balance), 1_250_000);
  assert.equal(valueOf(balance.currency), 'BAI_CREDIT');
  assert.equal(balance.provenance, 'provider_reported');
  assert.equal(balance.confidence, 'high');
  assert.equal(balance.observedAt, new Date(PROVIDER_TIMESTAMP_MS).toISOString());
});

test('personal known zero balance stays known zero, not missing', () => {
  const mapped = mapBaiBalancePayload(personalBalancePayload(0), fallback);
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  const balance = mapped.state.balances[0]!;
  assert.equal(balance.balance.state, 'known');
  assert.equal(valueOf(balance.balance), 0);
});

test('team admin limited quota keeps team balance and does not compute remaining', () => {
  const mapped = mapBaiBalancePayload(teamAdminLimitedPayload(), fallback);
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(mapped.state.quotas.length, 1);
  assert.equal(mapped.state.balances.length, 1);
  const quota = mapped.state.quotas[0]!;
  assert.equal(quota.unit, 'credits');
  assert.equal(valueOf(quota.limitMode), 'limited');
  assert.equal(valueOf(quota.role), 'admin');
  assert.equal(valueOf(quota.allowance), 3_000_000);
  assert.equal(valueOf(quota.consumed), 450_000);
  assert.equal(quota.remaining.state, 'not_provided');
  assert.equal(valueOf(quota.resetAt), '2026-09-30T16:00:00Z');
  assert.equal(valueOf(quota.resetIntervalSeconds), 2_592_000);
  const balance = mapped.state.balances[0]!;
  assert.equal(balance.balanceKind, 'team-credit');
  assert.equal(valueOf(balance.balance), 8_000_000);
  assert.equal(valueOf(balance.currency), 'BAI_CREDIT');
});

test('team member limited quota without team balance does not invent a zero balance', () => {
  const mapped = mapBaiBalancePayload(teamMemberLimitedNoBalancePayload(), fallback);
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(mapped.state.balances.length, 0);
  const quota = mapped.state.quotas[0]!;
  assert.equal(valueOf(quota.limitMode), 'limited');
  assert.equal(valueOf(quota.allowance), 1_000_000);
  assert.equal(valueOf(quota.role), 'member');
});

test('team member unlimited quota uses not_applicable allowance/remaining', () => {
  const mapped = mapBaiBalancePayload(teamMemberUnlimitedPayload(), fallback);
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  const quota = mapped.state.quotas[0]!;
  assert.equal(valueOf(quota.limitMode), 'unlimited');
  assert.equal(quota.allowance.state, 'not_applicable');
  assert.equal(quota.remaining.state, 'not_applicable');
  assert.equal(valueOf(quota.consumed), 12);
  assert.equal(quota.resetAt.state, 'not_provided');
  assert.equal(quota.resetIntervalSeconds.state, 'not_provided');
  assert.equal(mapped.state.balances.length, 0);
});

test('limited quota with explicit zero allowance stays known zero, not unlimited', () => {
  const mapped = mapBaiBalancePayload(teamLimitedZeroAllowancePayload(), fallback);
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  const quota = mapped.state.quotas[0]!;
  assert.equal(valueOf(quota.limitMode), 'limited');
  assert.equal(quota.allowance.state, 'known');
  assert.equal(valueOf(quota.allowance), 0);
  assert.equal(quota.remaining.state, 'not_provided');
});

test('omitted optional quota fields stay not_provided', () => {
  const mapped = mapBaiBalancePayload(teamOmittedOptionalFieldsPayload(), fallback);
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  const quota = mapped.state.quotas[0]!;
  assert.equal(quota.allowance.state, 'not_provided');
  assert.equal(quota.consumed.state, 'not_provided');
  assert.equal(quota.resetAt.state, 'not_provided');
  assert.equal(quota.resetIntervalSeconds.state, 'not_provided');
});

test('provider timestamp is used when valid and ignored when not', () => {
  assert.equal(observedAtFromProviderTimestamp(PROVIDER_TIMESTAMP_MS, fallback), new Date(PROVIDER_TIMESTAMP_MS).toISOString());
  assert.equal(observedAtFromProviderTimestamp('nope', fallback), fallback);
  assert.equal(observedAtFromProviderTimestamp(-1, fallback), fallback);
  assert.equal(observedAtFromProviderTimestamp(Number.NaN, fallback), fallback);
});

test('success:false is an error and does not copy the provider message', () => {
  const mapped = mapBaiBalancePayload(successFalsePayload(), fallback);
  assert.equal(mapped.status, 'error');
  if (mapped.status !== 'error') return;
  assert.equal(mapped.code, 'success_false');
  assert.equal(mapped.message.includes(PROVIDER_ERROR_MARKER), false);
});

test('unknown extra fields are ignored', () => {
  const mapped = mapBaiBalancePayload(
    personalBalancePayload(42, { future_field: 'ignore-me', nested: { bonus: 1 } }),
    fallback,
  );
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(valueOf(mapped.state.balances[0]!.balance), 42);
});

test('malformed JSON object is an error', () => {
  const mapped = mapBaiBalancePayload('not-json-object', fallback);
  assert.equal(mapped.status, 'error');
  if (mapped.status !== 'error') return;
  assert.equal(mapped.code, 'malformed_json');
});

test('personal MAX_SAFE_INTEGER balance is accepted', () => {
  const mapped = mapBaiBalancePayload(personalBalancePayload(Number.MAX_SAFE_INTEGER), fallback);
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(mapped.state.balances.length, 1);
  assert.equal(valueOf(mapped.state.balances[0]!.balance), Number.MAX_SAFE_INTEGER);
});

test('personal balance above MAX_SAFE_INTEGER is malformed', () => {
  const mapped = mapBaiBalancePayload(personalBalancePayload(Number.MAX_SAFE_INTEGER + 1), fallback);
  assert.equal(mapped.status, 'error');
  if (mapped.status !== 'error') return;
  assert.equal(mapped.code, 'malformed_payload');
  assert.equal(mapped.message.includes('integer'), true);
});

test('quota integer above MAX_SAFE_INTEGER is malformed', () => {
  const base = teamMemberLimitedNoBalancePayload();
  const mapped = mapBaiBalancePayload(
    {
      ...base,
      data: {
        ...base.data,
        team: {
          ...base.data.team,
          member_quota_used: Number.MAX_SAFE_INTEGER + 1,
        },
      },
    },
    fallback,
  );
  assert.equal(mapped.status, 'error');
  if (mapped.status !== 'error') return;
  assert.equal(mapped.code, 'malformed_payload');
});
