/**
 * Compact count presentation for the D2 dashboard.
 *
 * The shared formatter is presentation only: stored values, raw metrics and
 * chart scaling keep full precision, every non-known state still renders as
 * its semantic label, and money, quota units, exact billing decimal text,
 * percentages, ratios and timestamps never pass through it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { known, notProvided, unknown } from '../src/domain/availability.ts';
import { compactCountField, formatCompactCount } from '../src/desktop/shared/common.ts';
import { buildOverviewModel } from '../src/desktop/shared/overview.ts';
import { balanceView, quotaView } from '../src/desktop/shared/providers.ts';
import { buildLocalUsageModel, buildProviderUsageLane } from '../src/desktop/shared/usage.ts';
import {
  balanceSnapshot,
  cacheMetrics,
  dashboardSnapshot,
  providerUsageRecord,
  quotaSnapshot,
  summaryRow,
  tokens,
  usageSummary,
} from './helpers/dashboard.ts';

const RANGE = { from: '2026-09-22', to: '2026-09-28' };

test('compact counts follow the shared ladder for the requested values', () => {
  const cases: ReadonlyArray<readonly [number, string]> = [
    [999, '999'],
    [1_000, '1K'],
    [1_250, '1.25K'],
    [100_000, '100K'],
    [1_000_000, '1 mil'],
    [12_450_000, '12.45 mil'],
    [1_000_000_000, '1 B'],
    [2_350_000_000, '2.35 B'],
  ];
  for (const [value, expected] of cases) {
    assert.equal(formatCompactCount(value), expected, String(value));
  }
});

test('rounding never displays 1000 of a lower unit', () => {
  assert.equal(formatCompactCount(999_999), '1 mil', '999,999 must roll over, not display 1000K');
  assert.notEqual(formatCompactCount(999_999), '1000K');
  assert.equal(formatCompactCount(999_999_999), '1 B', '999,999,999 must roll over, not display 1000 mil');
  assert.notEqual(formatCompactCount(999_999_999), '1000 mil');
  assert.equal(formatCompactCount(999_500), '999.5K', 'a value that stays below the rollover keeps its unit');
});

test('compact counts keep at most two decimals and never turn a non-zero count into zero', () => {
  assert.equal(formatCompactCount(0), '0', 'a known zero stays 0');
  assert.equal(formatCompactCount(950), '950');
  assert.equal(formatCompactCount(1_200), '1.2K', 'trailing zeros are dropped');
  assert.equal(formatCompactCount(1_234), '1.23K', 'at most two decimals');
  assert.equal(formatCompactCount(1_234_000), '1.23 mil');

  for (const value of [1, 950, 999, 1_000, 1_250, 100_000, 1_000_000, 12_450_000, 1_000_000_000, 2_350_000_000]) {
    const text = formatCompactCount(value);
    assert.notEqual(text, '0', `${value} must never display as zero`);
    assert.equal(/^0(\.0+)?/.test(text), false, `${value} must not display a zero quantity`);
  }
});

test('compact count fields carry the exact integer as title and keep unknown states as labels', () => {
  const field = compactCountField(known(1_250));
  assert.deepEqual(field, { state: 'known', text: '1.25K', title: '1,250' });
  assert.deepEqual(compactCountField(known(0)), { state: 'known', text: '0', title: '0' });
  assert.deepEqual(compactCountField(known(950)), { state: 'known', text: '950', title: '950' });

  const unavailable = compactCountField(notProvided<number>());
  const unknownState = compactCountField(unknown<number>());
  assert.equal(unavailable.state, 'not_provided');
  assert.equal(unavailable.text, 'not provided');
  assert.equal(unavailable.title, undefined);
  assert.equal(unknownState.state, 'unknown');
  assert.equal(unknownState.text, 'unknown');
  assert.equal(unknownState.title, undefined);
  for (const stateField of [unavailable, unknownState]) {
    assert.equal(/^\d/.test(stateField.text), false, 'a non-known state never becomes a numeric string');
  }
});

test('compaction is presentation only: raw metrics and chart scaling keep full precision', () => {
  const snapshot = dashboardSnapshot({
    localUsage: usageSummary({
      byAgent: [
        summaryRow({
          key: 'codex',
          tokens: tokens({ input: known(6_200_000), output: known(6_250_000), total: known(12_450_000) }),
        }),
      ],
      byDay: [summaryRow({ key: '2026-09-22', tokens: tokens({ total: known(12_450_000) }) })],
    }),
  });
  const model = buildOverviewModel(snapshot, RANGE);
  assert.equal(model.totalTokens.text, '12.45 mil');
  assert.equal(model.totalTokens.title, '12,450,000');
  assert.equal(model.dailyKnownMax, 12_450_000, 'chart scaling uses the raw value');

  const agentRow = model.agents[0];
  if (agentRow === undefined) throw new Error('expected an agent bar row');
  assert.equal(agentRow.tokens.text, '12.45 mil');
  assert.equal(agentRow.value.state, 'known');
  assert.equal(agentRow.value.state === 'known' ? agentRow.value.value : -1, 12_450_000, 'the raw bar metric is unchanged');
});

test('local usage tables compact counts while raw values and USD costs stay exact', () => {
  const local = buildLocalUsageModel(
    usageSummary({
      byAgent: [
        summaryRow({
          key: 'codex',
          tokens: tokens({ total: known(2_000) }),
          actualCostUsd: known(1_234_567.8901),
        }),
      ],
      cache: cacheMetrics({ freshInput: known(1_250), effectiveUncachedInput: known(2_350_000_000) }),
    }),
    RANGE,
  );
  const row = local.agents[0];
  assert.equal(row?.tokens.text, '2K');
  assert.equal(row?.tokens.title, '2,000');
  const raw = row?.rawValue;
  assert.equal(raw?.state, 'known');
  assert.equal(raw !== undefined && raw.state === 'known' ? raw.value : -1, 2_000, 'the raw total is unchanged');
  assert.equal(row?.actualCost.text, '1234567.8901', 'USD costs are never compacted');
  assert.notEqual(row?.actualCost.text, formatCompactCount(1_234_567.8901));

  const cacheById = new Map(local.cache.map((entry) => [entry.id, entry]));
  assert.equal(cacheById.get('fresh-input')?.value.text, '1.25K');
  assert.equal(cacheById.get('fresh-input')?.value.title, '1,250');
  assert.equal(cacheById.get('effective-uncached-input')?.value.text, '2.35 B');
});

test('provider usage token and request counts compact with exact titles', () => {
  const lane = buildProviderUsageLane(
    [
      providerUsageRecord({
        naturalKey: 'p1',
        periodStart: '2026-09-23T00:00:00.000Z',
        periodEnd: '2026-09-24T00:00:00.000Z',
        tokens: tokens({ input: known(11), output: known(20), total: known(2_000) }),
        providerInputTotal: known(1_500),
        modelRequests: known(12_000),
        webSearchRequests: notProvided<number>(),
      }),
    ],
    RANGE,
  );
  const row = lane.rows[0];
  assert.equal(row?.total.text, '2K');
  assert.equal(row?.total.title, '2,000');
  assert.equal(row?.providerInputTotal.text, '1.5K');
  assert.equal(row?.providerInputTotal.title, '1,500');
  assert.equal(row?.modelRequests.text, '12K');
  assert.equal(row?.modelRequests.title, '12,000');
  assert.equal(row?.inputUncached.text, '11');
  assert.equal(row?.webSearchRequests.text, 'not provided');
  assert.equal(row?.webSearchRequests.title, undefined);
});

test('quota units and balances never use the compact count formatter', () => {
  const quota = quotaView(quotaSnapshot({ allowance: known(1_250_000), consumed: known(2_350_000_000), remaining: known(1_250_000) }));
  assert.equal(quota.allowance.text, '1,250,000', 'quota native units keep exact grouping');
  assert.equal(quota.consumed.text, '2,350,000,000');
  assert.equal(quota.allowance.title, undefined);

  const balance = balanceView(balanceSnapshot());
  assert.equal(balance.balance.text, '1,250,000', 'a BAI_CREDIT balance is not compacted');
  assert.equal(balance.balance.title, undefined);
});
