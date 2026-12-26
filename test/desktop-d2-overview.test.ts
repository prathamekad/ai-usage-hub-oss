/**
 * Overview read model: headline sources, chart gaps, top models and provider
 * health. Every assertion here is about semantics, not markup: which lane a
 * figure comes from, and that an unavailable value never becomes a number.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { known, notProvided } from '../src/domain/availability.ts';
import { TOP_MODEL_LIMIT, buildDailySeries, buildOverviewModel } from '../src/desktop/shared/overview.ts';
import {
  balanceSnapshot,
  billingRecord,
  cacheMetrics,
  collectRun,
  dashboardSnapshot,
  providerUsageRecord,
  quotaSnapshot,
  summaryRow,
  tokens,
  usageSummary,
} from './helpers/dashboard.ts';

const RANGE = { from: '2026-09-22', to: '2026-09-28' };
const range = RANGE;

test('headline cards read the agent grain, never the daily or session grains', () => {
  const snapshot = dashboardSnapshot({
    localUsage: usageSummary({
      byAgent: [summaryRow({ key: 'codex', tokens: tokens({ input: known(100), output: known(200), total: known(300) }) })],
      byDay: [summaryRow({ key: '2026-09-22', tokens: tokens({ total: known(999_999) }) })],
      bySession: [summaryRow({ key: 'session-1', tokens: tokens({ total: known(555_555) }) })],
    }),
  });
  const model = buildOverviewModel(snapshot, range);
  assert.equal(model.totalTokens.text, '300');
  assert.equal(model.inputTokens.text, '100');
  assert.equal(model.outputTokens.text, '200');
  assert.equal(model.totalTokens.text.includes('999'), false, 'daily grain must not feed the headline');
  assert.equal(model.totalTokens.text.includes('555'), false, 'session grain must not feed the headline');
});

test('provider-reported usage never contributes to any overview card', () => {
  const snapshot = dashboardSnapshot({
    localUsage: usageSummary({
      byAgent: [summaryRow({ key: 'claude', tokens: tokens({ total: known(42) }) })],
    }),
    providerUsage: [
      providerUsageRecord({ naturalKey: 'p1', provider: 'Anthropic', tokens: tokens({ total: known(9_000_000) }) }),
    ],
  });
  const model = buildOverviewModel(snapshot, range);
  assert.equal(model.totalTokens.text, '42');
  assert.equal(JSON.stringify(model).includes('9,000,000'), false, 'provider totals must not leak into overview text');
});

test('unavailable local metrics render as their state text, never zero', () => {
  const empty = buildOverviewModel(
    dashboardSnapshot({ localUsage: usageSummary({ byAgent: [] }) }),
    range,
  );
  assert.equal(empty.totalTokens.state, 'not_provided');
  assert.equal(empty.totalTokens.text, 'not provided');
  assert.notEqual(empty.totalTokens.text, '0');
  assert.equal(empty.cost.label === 'actual' || empty.cost.text.includes('0'), false, 'no invented zero cost');
  assert.equal(empty.hasLocalData, false);

  const unknownTotals = buildOverviewModel(
    dashboardSnapshot({
      localUsage: usageSummary({
        byAgent: [summaryRow({ key: 'codex', tokens: tokens({ input: known(5), total: notProvided<number>() }) })],
      }),
    }),
    range,
  );
  assert.equal(unknownTotals.totalTokens.state, 'not_provided');
  assert.equal(unknownTotals.totalTokens.text, 'not provided');
  assert.equal(unknownTotals.inputTokens.text, '5', 'a known sibling metric is unaffected');
});

test('cost card keeps the actual/estimated label and never fabricates a value', () => {
  const estimatedOnly = buildOverviewModel(
    dashboardSnapshot({
      localUsage: usageSummary({
        byAgent: [
          summaryRow({
            key: 'hermes',
            tokens: tokens({ total: known(10) }),
            estimatedCostUsd: known(1.25),
            actualCostUsd: notProvided<number>(),
          }),
        ],
      }),
    }),
    range,
  );
  assert.equal(estimatedOnly.cost.label, 'estimated');
  assert.equal(estimatedOnly.cost.text, '$1.2500');

  const actualKnown = buildOverviewModel(
    dashboardSnapshot({
      localUsage: usageSummary({
        byAgent: [
          summaryRow({
            key: 'hermes',
            tokens: tokens({ total: known(10) }),
            estimatedCostUsd: known(1.25),
            actualCostUsd: known(0.75),
          }),
        ],
      }),
    }),
    range,
  );
  assert.equal(actualKnown.cost.label, 'actual');
  assert.equal(actualKnown.cost.text, '$0.7500');
  assert.equal(actualKnown.actualCost.text, '$0.7500');
  assert.equal(actualKnown.estimatedCost.text, '$1.2500', 'estimated stays visible and separate from actual');
});

test('overview exposes measured cache-read tokens and share without inventing an approximation', () => {
  const model = buildOverviewModel(
    dashboardSnapshot({
      localUsage: usageSummary({
        byAgent: [
          summaryRow({
            key: 'hermes',
            tokens: tokens({
              input: known(200),
              cacheRead: known(800),
              total: known(1_000),
            }),
          }),
        ],
        cache: cacheMetrics({ cacheReadShare: known(0.8) }),
      }),
    }),
    range,
  );

  assert.equal(model.cacheReadTokens.text, '800');
  assert.equal(model.cacheReadTokens.state, 'known');
  assert.equal(model.cacheReadShare.text, '80.0%');
});

test('the daily chart gap-fills missing days as gaps, not zeros', () => {
  const snapshot = dashboardSnapshot({
    localUsage: usageSummary({
      byDay: [
        summaryRow({ key: '2026-09-22', tokens: tokens({ total: known(100) }) }),
        summaryRow({ key: '2026-09-24', tokens: tokens({ input: known(3), total: notProvided<number>() }) }),
        summaryRow({ key: '2026-09-25', tokens: tokens({ total: known(0) }) }),
      ],
    }),
  });
  const model = buildOverviewModel(snapshot, range);
  assert.equal(model.daily.length, 7, 'one column per day in the selected range');
  const byDay = new Map(model.daily.map((point) => [point.day, point]));

  const missing = byDay.get('2026-09-23');
  assert.equal(missing?.hasObservation, false);
  assert.equal(missing?.total.state, 'not_provided');
  assert.equal(missing?.total.value, undefined, 'a missing day carries no numeric value');

  const rowWithoutTotal = byDay.get('2026-09-24');
  assert.equal(rowWithoutTotal?.hasObservation, true);
  assert.equal(rowWithoutTotal?.total.state, 'not_provided');
  assert.equal(rowWithoutTotal?.total.value, undefined);

  const measuredZero = byDay.get('2026-09-25');
  assert.equal(measuredZero?.total.state, 'known');
  assert.equal(measuredZero?.total.value, 0, 'a measured zero stays a real zero');

  assert.equal(model.dailyKnownMax, 100, 'charts are scaled only by known values');
  assert.equal(model.dailyDaysWithObservation, 3);
});

test('daily series follows the selected range exactly', () => {
  const series = buildDailySeries(
    usageSummary({ byDay: [summaryRow({ key: '2026-09-27', tokens: tokens({ total: known(5) }) })] }),
    { from: '2026-09-26', to: '2026-09-28' },
  );
  assert.deepEqual(
    series.map((point) => point.day),
    ['2026-09-26', '2026-09-27', '2026-09-28'],
  );
  assert.equal(series[1]?.total.value, 5);
  assert.equal(series[0]?.hasObservation, false);
  assert.equal(series[2]?.hasObservation, false);
});

test('top models are capped, counted and never merged with agent rows', () => {
  const models = Array.from({ length: TOP_MODEL_LIMIT + 3 }, (_, index) =>
    summaryRow({ key: `model-${index}`, tokens: tokens({ total: known(1000 - index) }) }),
  );
  const model = buildOverviewModel(
    dashboardSnapshot({
      localUsage: usageSummary({
        byAgent: [summaryRow({ key: 'codex', tokens: tokens({ total: known(5000) }) })],
        byModel: models,
      }),
    }),
    range,
  );
  assert.equal(model.topModels.length, TOP_MODEL_LIMIT);
  assert.equal(model.modelCount, TOP_MODEL_LIMIT + 3);
  assert.equal(model.additionalModels, 3);
  assert.equal(model.agents.length, 1);
  assert.equal(model.agents[0]?.key, 'codex');
});

test('shares are percentages of the known local total and unavailable otherwise', () => {
  const complete = buildOverviewModel(
    dashboardSnapshot({
      localUsage: usageSummary({
        byAgent: [
          summaryRow({ key: 'a', tokens: tokens({ total: known(75) }) }),
          summaryRow({ key: 'b', tokens: tokens({ total: known(25) }) }),
        ],
      }),
    }),
    range,
  );
  assert.equal(complete.agents.find((row) => row.key === 'a')?.share.text, '75.0%');
  assert.equal(complete.agents.find((row) => row.key === 'b')?.share.text, '25.0%');

  const partial = buildOverviewModel(
    dashboardSnapshot({
      localUsage: usageSummary({
        byAgent: [
          summaryRow({ key: 'a', tokens: tokens({ total: known(75) }) }),
          summaryRow({ key: 'c', tokens: tokens({ total: notProvided<number>() }) }),
        ],
      }),
    }),
    range,
  );
  const agentA = partial.agents.find((row) => row.key === 'a');
  assert.equal(agentA?.share.state === 'known', false, 'a denominator with an unknown part yields no numeric share');
  assert.equal(agentA?.share.text, 'share unavailable');

  const allZero = buildOverviewModel(
    dashboardSnapshot({
      localUsage: usageSummary({ byAgent: [summaryRow({ key: 'z', tokens: tokens({ total: known(0) }) })] }),
    }),
    range,
  );
  assert.equal(allZero.agents[0]?.share.state, 'not_applicable');
  assert.equal(allZero.agents[0]?.share.text, 'n/a', 'a share of zero is n/a, not 0% or infinity');
});

test('provider health cards come from collected data and never infer credentials', () => {
  const snapshot = dashboardSnapshot({
    providerState: {
      quotas: [quotaSnapshot()],
      balances: [balanceSnapshot()],
    },
    providerUsage: [providerUsageRecord({ naturalKey: 'p1' })],
    billing: [billingRecord({ naturalKey: 'b1' })],
    collection: {
      runs: [
        collectRun({ sourceId: 'bai-quota' }),
        collectRun({ sourceId: 'chatgpt-subscription', status: 'unavailable', records: 0 }),
      ],
    },
  });
  const model = buildOverviewModel(snapshot, range);
  const byId = new Map(model.providerCards.map((card) => [card.id, card]));

  const bai = byId.get('b-ai');
  assert.equal(bai?.quotaLane.state, 'known');
  assert.equal(bai?.balances.length, 1);
  assert.equal(bai?.balanceLane.text.startsWith('latest observed'), true);
  assert.equal(bai?.providerUsageLane.state, 'unavailable', 'no provider-usage collector for B.AI in this build');
  assert.equal(bai?.latestCollection?.status, 'ok');

  const openai = byId.get('openai');
  assert.equal(openai?.providerUsage.records, 1);
  assert.equal(openai?.billing.costReports, 1);
  assert.equal(openai?.quotaLane.state, 'unavailable');

  const xai = byId.get('xai');
  assert.equal(xai?.quotaLane.state, 'unavailable');
  assert.equal(xai?.balanceLane.state, 'no_data', 'no balance collected yet is no data, not a zero balance');
  assert.equal(xai?.balances.length, 0);

  assert.equal(byId.has('chatgpt-subscription'), true, 'consumer collector appears only because a run exists');
  assert.equal(byId.get('chatgpt-subscription')?.quotaLane.state, 'unavailable');
  assert.equal(byId.has('claude-subscription'), false, 'no run, no card');

  const serialized = JSON.stringify(model.providerCards);
  for (const word of ['credential', 'configured', 'api key', 'missing key']) {
    assert.equal(serialized.toLowerCase().includes(word), false, `cards must not claim ${word} state`);
  }
});

test('skipped duplicate-source rows are surfaced without being added to totals', () => {
  const model = buildOverviewModel(
    dashboardSnapshot({
      localUsage: usageSummary({
        byAgent: [summaryRow({ key: 'hermes', tokens: tokens({ total: known(10) }) })],
        skippedObservations: 4,
      }),
    }),
    range,
  );
  assert.equal(model.skippedObservations, 4);
  assert.equal(model.totalTokens.text, '10');
});
