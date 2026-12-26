import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  combine,
  describeMetric,
  known,
  notApplicable,
  notProvided,
  sumMetrics,
  unknown,
  valueOf,
} from '../src/domain/availability.ts';
import { tokenCounts, withComputedTotal, tokenCountsEqual } from '../src/domain/tokens.ts';
import { money, sumCosts, unpricedUsd, usd } from '../src/domain/cost.ts';
import {
  balanceNaturalKey,
  billingNaturalKey,
  hashProviderUsageRecord,
  naturalKey,
  providerUsageNaturalKey,
  quotaNaturalKey,
  withBalanceHash,
  withProviderUsageHash,
  withQuotaHash,
} from '../src/domain/records.ts';
import { addNonNegativeSafeIntegers, parseNonNegativeSafeInteger } from '../src/domain/integers.ts';
import { completeUtcDaysWindow, rfc3339ToCanonicalUtc } from '../src/domain/period.ts';

test('known zero is distinguishable from unknown and not provided', () => {
  const zero = known(0);
  const missing = unknown<number>();
  assert.equal(zero.state, 'known');
  assert.equal(valueOf(zero), 0);
  assert.equal(missing.state, 'unknown');
  assert.equal(valueOf(missing), undefined);
  assert.notEqual(describeMetric(zero), describeMetric(missing));
  assert.equal(describeMetric(zero), '0');
  assert.equal(describeMetric(missing), 'unknown');
  assert.equal(describeMetric(notProvided<number>()), 'not provided');
  assert.equal(describeMetric(notApplicable<number>()), 'n/a');
});

test('combine never produces a number when an input is not known, and keeps the most informative state', () => {
  assert.equal(valueOf(combine(known(2), known(3), (a, b) => a + b)), 5);
  assert.equal(combine(known(2), unknown<number>(), (a, b) => a + b).state, 'unknown');
  assert.equal(
    combine(notProvided<number>(), unknown<number>(), (a, b) => a + b).state,
    'unknown',
    'unknown (no value) outranks not_provided (no such field)',
  );
  assert.equal(combine(notProvided<number>(), notApplicable<number>(), (a, b) => a + b).state, 'not_provided');
});

test('sumMetrics is known only when every component is known', () => {
  assert.equal(valueOf(sumMetrics([known(1), known(2), known(3)])), 6);
  assert.equal(sumMetrics([known(1), unknown<number>()]).state, 'unknown');
  assert.equal(sumMetrics([known(0), known(0)]).state, 'known');
});

test('withComputedTotal sums known components and stays unknown when a counter is unknown', () => {
  const totals = withComputedTotal(
    tokenCounts({ input: known(100), output: known(50), cacheRead: known(10), cacheWrite: known(5) }),
  );
  assert.equal(valueOf(totals.total), 165);

  const withUnknown = withComputedTotal(tokenCounts({ input: unknown<number>(), output: known(50) }));
  assert.equal(withUnknown.total.state, 'unknown');

  const explicit = withComputedTotal(tokenCounts({ input: known(1), total: known(999) }));
  assert.equal(valueOf(explicit.total), 999, 'a source-reported total is never recomputed');
});

test('tokenCountsEqual distinguishes availability states with equal values', () => {
  const a = tokenCounts({ input: known(0) });
  const b = tokenCounts({ input: notProvided<number>() });
  assert.equal(tokenCountsEqual(a, b), false);
  assert.equal(tokenCountsEqual(a, tokenCounts({ input: known(0) })), true);
});

test('unpriced usage is an unknown cost, never a zero cost', () => {
  const unpriced = unpricedUsd('estimated', 'estimated', 'missing_pricing');
  assert.equal(unpriced.amount.state, 'unknown');
  assert.equal(unpriced.note, 'missing_pricing');

  const summed = sumCosts('estimated', 'USD', [usd('estimated', 1.5, 'estimated', 'medium'), unpriced]);
  assert.equal(summed.amount.state, 'unknown', 'a partially priced sum must not look confident');
  assert.match(summed.note ?? '', /incomplete/);

  const fullyPriced = sumCosts('estimated', 'USD', [
    usd('estimated', 1.5, 'estimated', 'medium'),
    usd('estimated', 2.5, 'estimated', 'medium'),
  ]);
  assert.equal(valueOf(fullyPriced.amount), 4);
});

test('money keeps provenance and confidence attached to amounts', () => {
  const recorded = money('actual', known(3), 'exact_local', 'high', { note: 'recorded_by_tool' });
  assert.equal(recorded.provenance, 'exact_local');
  assert.equal(recorded.confidence, 'high');
  assert.equal(recorded.currency, 'USD');
});

test('natural keys separate grains, models and sources', () => {
  const base = { sourceId: 'ccusage', agent: 'codex', grain: 'daily' as const, periodKey: '2026-09-24' };
  const a = naturalKey({ ...base, model: known('gpt-6-astra') });
  const b = naturalKey({ ...base, model: known('gpt-5.6-luna') });
  const c = naturalKey({ ...base, model: notApplicable<string>() });
  const d = naturalKey({ ...base, model: known('gpt-6-astra'), grain: 'session' });
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.equal(a, naturalKey({ ...base, model: known('gpt-6-astra') }));
});

test('natural keys keep same-day model observations separate by project', () => {
  const base = {
    sourceId: 'hermes-statedb',
    agent: 'hermes',
    grain: 'daily' as const,
    periodKey: '2026-09-26',
    model: known('deepseek-v4.1-flash'),
  };
  const a = naturalKey({ ...base, project: { projectId: 'p_a', label: 'A', basis: 'working_directory' } });
  const b = naturalKey({ ...base, project: { projectId: 'p_b', label: 'B', basis: 'working_directory' } });
  assert.notEqual(a, b);
});

test('natural keys keep identical project/model observations separate by account', () => {
  const base = {
    sourceId: 'hermes-statedb',
    agent: 'hermes',
    grain: 'daily' as const,
    periodKey: '2026-09-26',
    model: known('gpt-6-sol'),
    project: { projectId: 'p_a', label: 'A', basis: 'working_directory' as const },
  };
  const a = naturalKey({ ...base, account: known('profile-a') });
  const b = naturalKey({ ...base, account: known('profile-b') });
  assert.notEqual(a, b);
});

test('natural keys keep identical model/project/account observations separate by provider and channel', () => {
  const base = {
    sourceId: 'hermes-statedb',
    agent: 'hermes',
    grain: 'daily' as const,
    periodKey: '2026-09-26',
    model: known('shared-model'),
    project: { projectId: 'p_a', label: 'A', basis: 'working_directory' as const },
    account: known('default'),
  };
  const providerA = naturalKey({ ...base, provider: known('openai'), channel: notProvided<string>() });
  const providerB = naturalKey({ ...base, provider: known('xai'), channel: notProvided<string>() });
  const channelA = naturalKey({ ...base, provider: unknown<string>(), channel: known('b-ai') });
  const channelB = naturalKey({ ...base, provider: unknown<string>(), channel: known('custom') });
  assert.notEqual(providerA, providerB);
  assert.notEqual(channelA, channelB);
});

test('quota unit vocabulary includes credits as a first-class unit, distinct from usd', () => {
  const snapshot = withQuotaHash({
    sourceId: 'bai-quota',
    collectorId: 'bai-quota',
    provider: known('B.AI'),
    account: known('user_123'),
    windowKind: 'member-quota',
    unit: 'credits',
    limitMode: known('limited'),
    role: known('admin'),
    allowance: known(3_000_000),
    consumed: known(450_000),
    remaining: notProvided<number>(),
    windowStart: notProvided<string>(),
    windowEnd: notProvided<string>(),
    resetAt: known('2026-09-30T16:00:00Z'),
    resetIntervalSeconds: known(2_592_000),
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt: '2026-09-27T00:00:00.000Z',
  });
  assert.equal(snapshot.unit, 'credits');
  assert.notEqual(snapshot.unit, 'usd');
  assert.equal(snapshot.remaining.state, 'not_provided');
  assert.equal(snapshot.limitMode.state, 'known');
  assert.equal(valueOf(snapshot.limitMode), 'limited');
});

test('unlimited quota uses not_applicable allowance/remaining rather than numeric magic', () => {
  const snapshot = withQuotaHash({
    sourceId: 'bai-quota',
    collectorId: 'bai-quota',
    provider: known('B.AI'),
    account: known('user_456'),
    windowKind: 'member-quota',
    unit: 'credits',
    limitMode: known('unlimited'),
    role: known('member'),
    allowance: notApplicable<number>(),
    consumed: known(12),
    remaining: notApplicable<number>(),
    windowStart: notProvided<string>(),
    windowEnd: notProvided<string>(),
    resetAt: notProvided<string>(),
    resetIntervalSeconds: notProvided<number>(),
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt: '2026-09-27T00:00:00.000Z',
  });
  assert.equal(snapshot.allowance.state, 'not_applicable');
  assert.equal(snapshot.remaining.state, 'not_applicable');
  assert.equal(valueOf(snapshot.consumed), 12);
  assert.equal(valueOf(snapshot.limitMode), 'unlimited');
});

test('quota and balance natural keys stay independent of history keys and of each other', () => {
  const quotaKey = quotaNaturalKey({
    sourceId: 'bai-quota',
    provider: known('B.AI'),
    account: known('user_123'),
    windowKind: 'member-quota',
  });
  const otherAccount = quotaNaturalKey({
    sourceId: 'bai-quota',
    provider: known('B.AI'),
    account: known('user_456'),
    windowKind: 'member-quota',
  });
  const balanceKey = balanceNaturalKey({
    sourceId: 'bai-balance',
    provider: known('B.AI'),
    account: known('user_123'),
    balanceKind: 'personal-credit',
  });
  const historyKey = naturalKey({
    sourceId: 'bai-quota',
    agent: 'hermes',
    grain: 'daily',
    periodKey: '2026-09-27',
    model: notApplicable<string>(),
  });
  assert.notEqual(quotaKey, otherAccount);
  assert.notEqual(quotaKey, balanceKey);
  assert.notEqual(quotaKey, historyKey);
  assert.match(quotaKey, /member-quota$/);
  assert.match(balanceKey, /personal-credit$/);
});

test('B.AI balance snapshots keep native Credits rather than converting to USD', () => {
  const snapshot = withBalanceHash({
    sourceId: 'bai-balance',
    collectorId: 'bai-balance',
    provider: known('B.AI'),
    account: known('user_123'),
    balanceKind: 'personal-credit',
    balance: known(1_250_000),
    currency: known('BAI_CREDIT'),
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt: '2026-09-27T00:00:00.000Z',
  });
  assert.equal(valueOf(snapshot.currency), 'BAI_CREDIT');
  assert.equal(valueOf(snapshot.balance), 1_250_000);
  assert.notEqual(valueOf(snapshot.currency), 'USD');
});

test('billing natural keys stay independent of history, quota and balance keys', () => {
  const invoice = billingNaturalKey({
    sourceId: 'xai-management-billing',
    provider: 'xAI',
    account: known('team-a'),
    billingKind: 'invoice',
    recordKey: 'invoice:inv-1',
  });
  const otherInvoice = billingNaturalKey({
    sourceId: 'xai-management-billing',
    provider: 'xAI',
    account: known('team-a'),
    billingKind: 'invoice',
    recordKey: 'invoice:inv-2',
  });
  const quotaKey = quotaNaturalKey({
    sourceId: 'xai-management-billing',
    provider: known('xAI'),
    account: known('team-a'),
    windowKind: 'member-quota',
  });
  const historyKey = naturalKey({
    sourceId: 'xai-management-billing',
    agent: 'grok',
    grain: 'daily',
    periodKey: '2026-09-27',
    model: notApplicable<string>(),
  });
  assert.notEqual(invoice, otherInvoice);
  assert.notEqual(invoice, quotaKey);
  assert.notEqual(invoice, historyKey);
});

test('provider usage natural keys separate provider/model/tier/period and keep account not_provided', () => {
  const base = {
    sourceId: 'openai-org-usage',
    provider: 'OpenAI',
    account: notProvided<string>(),
    usageKind: 'model_tokens' as const,
    periodStart: '2026-09-20T00:00:00.000Z',
    periodEnd: '2026-09-21T00:00:00.000Z',
    model: known('gpt-4.1'),
    serviceTier: known('default'),
  };
  const a = providerUsageNaturalKey(base);
  const otherModel = providerUsageNaturalKey({ ...base, model: known('gpt-4o') });
  const otherTier = providerUsageNaturalKey({ ...base, serviceTier: known('priority') });
  const otherPeriod = providerUsageNaturalKey({ ...base, periodStart: '2026-09-21T00:00:00.000Z', periodEnd: '2026-09-22T00:00:00.000Z' });
  const otherProvider = providerUsageNaturalKey({ ...base, provider: 'Anthropic', sourceId: 'anthropic-org-usage' });
  const otherAccount = providerUsageNaturalKey({ ...base, account: known('org-alias') });
  assert.notEqual(a, otherModel);
  assert.notEqual(a, otherTier);
  assert.notEqual(a, otherPeriod);
  assert.notEqual(a, otherProvider);
  assert.notEqual(a, otherAccount);
  assert.equal(a, providerUsageNaturalKey(base));
  assert.match(a, /\|\*/);
  const historyKey = naturalKey({
    sourceId: 'openai-org-usage',
    agent: 'openai-api',
    grain: 'daily',
    periodKey: '2026-09-20',
    model: known('gpt-4.1'),
  });
  const billingKey = billingNaturalKey({
    sourceId: 'openai-org-usage',
    provider: 'OpenAI',
    account: notProvided<string>(),
    billingKind: 'cost_report',
    recordKey: 'cost:2026-09-20:2026-09-21',
  });
  assert.notEqual(a, historyKey);
  assert.notEqual(a, billingKey);
});

test('provider usage rawHash excludes observedAt so recollection does not churn', () => {
  const tokens = tokenCounts({ input: known(1), output: known(2), cacheRead: known(0), cacheWrite: known(0) });
  const base = {
    sourceId: 'openai-org-usage',
    collectorId: 'openai-org-usage',
    provider: 'OpenAI',
    account: notProvided<string>(),
    usageKind: 'model_tokens' as const,
    periodStart: '2026-09-20T00:00:00.000Z',
    periodEnd: '2026-09-21T00:00:00.000Z',
    model: known('gpt-4.1'),
    serviceTier: known('default'),
    tokens,
    providerInputTotal: known(1),
    modelRequests: known(3),
    webSearchRequests: notProvided<number>(),
    provenance: 'provider_reported' as const,
    confidence: 'high' as const,
  };
  const first = hashProviderUsageRecord({ ...base, observedAt: '2026-09-27T00:00:00.000Z' });
  const later = hashProviderUsageRecord({ ...base, observedAt: '2026-09-28T12:00:00.000Z' });
  assert.equal(first, later);
  const changed = hashProviderUsageRecord({ ...base, observedAt: '2026-09-27T00:00:00.000Z', modelRequests: known(4) });
  assert.notEqual(first, changed);
  const hashed = withProviderUsageHash({ ...base, observedAt: '2026-09-27T00:00:00.000Z' });
  assert.equal(hashed.rawHash, first);
});

test('non-negative safe integers reject fractional, negative, unsafe and wrong-type values', () => {
  assert.equal(parseNonNegativeSafeInteger(0, 'n').ok, true);
  assert.equal(parseNonNegativeSafeInteger(Number.MAX_SAFE_INTEGER, 'n').ok, true);
  assert.equal(parseNonNegativeSafeInteger(-1, 'n').ok, false);
  assert.equal(parseNonNegativeSafeInteger(1.5, 'n').ok, false);
  assert.equal(parseNonNegativeSafeInteger(Number.MAX_SAFE_INTEGER + 1, 'n').ok, false);
  assert.equal(parseNonNegativeSafeInteger('1', 'n').ok, false);
  assert.equal(parseNonNegativeSafeInteger(null, 'n').ok, false);
  const overflow = addNonNegativeSafeIntegers(Number.MAX_SAFE_INTEGER, 1);
  assert.equal(overflow.ok, false);
  const summed = addNonNegativeSafeIntegers(2, 3);
  assert.equal(summed.ok, true);
  if (summed.ok) assert.equal(summed.value, 5);
});

test('complete UTC day window excludes the incomplete current day', () => {
  const now = new Date('2026-09-28T15:30:00.000Z');
  const window = completeUtcDaysWindow(now, 7);
  assert.equal(window.end.toISOString(), '2026-09-28T00:00:00.000Z');
  assert.equal(window.start.toISOString(), '2026-09-21T00:00:00.000Z');
  assert.equal(rfc3339ToCanonicalUtc('2026-09-21T00:00:00Z'), '2026-09-21T00:00:00.000Z');
});
