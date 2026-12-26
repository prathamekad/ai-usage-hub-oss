/**
 * Usage page read model: the local lane, the provider lane, and everything that
 * must never be added across them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { known, notApplicable, notProvided, unknown } from '../src/domain/availability.ts';
import { PROVIDER_USAGE_NOT_ADDITIVE } from '../src/desktop/shared/display.ts';
import { buildLocalUsageModel, buildProviderUsageLane, describeProviderPeriod } from '../src/desktop/shared/usage.ts';
import { cacheMetrics, providerUsageRecord, summaryRow, tokens, usageSummary } from './helpers/dashboard.ts';

const RANGE = { from: '2026-09-22', to: '2026-09-28' };

test('each local table is fed by its own UsageSummary lane', () => {
  const summary = usageSummary({
    byAgent: [summaryRow({ key: 'codex', tokens: tokens({ total: known(111) }) })],
    byModel: [summaryRow({ key: 'gpt-5-codex', tokens: tokens({ total: known(111) }) })],
    byProject: [summaryRow({ key: 'proj-1', label: 'ai-usage-hub', tokens: tokens({ total: known(111) }) })],
    bySession: [summaryRow({ key: 'sess-abc', tokens: tokens({ total: known(111) }) })],
  });
  const local = buildLocalUsageModel(summary, RANGE);
  assert.deepEqual(
    local.agents.map((row) => row.key),
    ['codex'],
  );
  assert.deepEqual(
    local.models.map((row) => row.key),
    ['gpt-5-codex'],
  );
  assert.deepEqual(
    local.projects.map((row) => [row.key, row.label]),
    [['proj-1', 'ai-usage-hub']],
  );
  assert.deepEqual(
    local.sessions.map((row) => row.key),
    ['sess-abc'],
  );
});

test('daily and session grains are never combined into a figure', () => {
  const local = buildLocalUsageModel(
    usageSummary({
      byAgent: [summaryRow({ key: 'codex', tokens: tokens({ total: known(111) }) })],
      byDay: [summaryRow({ key: '2026-09-22', tokens: tokens({ total: known(222) }) })],
      bySession: [summaryRow({ key: 'sess-1', tokens: tokens({ total: known(333) }) })],
    }),
    RANGE,
  );
  assert.equal(local.headline.totalTokens.text, '111');
  const serialized = JSON.stringify(local);
  assert.equal(serialized.includes('666'), false, 'daily + session sums must not exist anywhere');
  assert.equal(local.sessions.length, 1);
  assert.equal(local.daily.length, 7);
  assert.equal(
    local.daily.some((point) => point.day === 'sess-1'),
    false,
    'session keys are not days',
  );
});

test('local and provider lanes never meet in one figure', () => {
  const local = buildLocalUsageModel(
    usageSummary({ byAgent: [summaryRow({ key: 'codex', tokens: tokens({ total: known(1000) }) })] }),
    RANGE,
  );
  const provider = buildProviderUsageLane(
    [
      providerUsageRecord({
        naturalKey: 'p1',
        periodStart: '2026-09-23T00:00:00.000Z',
        periodEnd: '2026-09-24T00:00:00.000Z',
        tokens: tokens({ total: known(2000) }),
      }),
    ],
    RANGE,
  );
  assert.equal(local.headline.totalTokens.text, '1K');
  assert.equal(local.headline.totalTokens.title, '1,000', 'the exact integer stays available for tooltips');
  assert.equal(provider.rows[0]?.total.text, '2K');
  assert.equal(provider.rows[0]?.total.title, '2,000', 'provider row totals compact the same way');
  assert.deepEqual(
    Object.keys(provider).sort(),
    ['hasData', 'inRange', 'outsideRange', 'providers', 'range', 'rows', 'totalRecords'],
  );
  assert.equal(Object.keys(provider).includes('total'), false, 'the provider lane exposes no aggregate total');
  const combined = JSON.stringify(local).includes('3,000') || JSON.stringify(provider).includes('3,000');
  assert.equal(combined, false, 'no combined local + provider figure is computed anywhere');
});

test('provider copy is the permanent non-additive sentence', () => {
  assert.equal(PROVIDER_USAGE_NOT_ADDITIVE, 'Provider-reported usage is not additive to local agent history.');
});

test('small known local USD costs never round to displayed zero', () => {
  const local = buildLocalUsageModel(
    usageSummary({
      byAgent: [
        summaryRow({
          key: 'codex',
          tokens: tokens({ total: known(1) }),
          actualCostUsd: known(0.00045),
          estimatedCostUsd: known(12.3456),
        }),
      ],
    }),
    RANGE,
  );
  const row = local.agents[0];
  assert.equal(row?.actualCost.text, '0.0004');
  assert.notEqual(row?.actualCost.text, '0');
  assert.equal(row?.estimatedCost.text, '12.3456');
  assert.equal(row?.costLabel, 'actual');
});

test('cost states that are not known stay semantic labels in usage tables', () => {
  const local = buildLocalUsageModel(
    usageSummary({
      byAgent: [
        summaryRow({
          key: 'unknown-cost',
          tokens: tokens({ total: known(1) }),
          actualCostUsd: unknown<number>(),
          estimatedCostUsd: notProvided<number>(),
        }),
        summaryRow({
          key: 'no-cost',
          tokens: tokens({ total: known(1) }),
          actualCostUsd: notProvided<number>(),
          estimatedCostUsd: notProvided<number>(),
        }),
        summaryRow({
          key: 'n/a-cost',
          tokens: tokens({ total: known(1) }),
          actualCostUsd: notApplicable<number>(),
          estimatedCostUsd: notProvided<number>(),
        }),
        summaryRow({
          key: 'zero-cost',
          tokens: tokens({ total: known(1) }),
          actualCostUsd: known(0),
          estimatedCostUsd: notProvided<number>(),
        }),
      ],
    }),
    RANGE,
  );
  const byKey = new Map(local.agents.map((row) => [row.key, row]));

  assert.equal(byKey.get('unknown-cost')?.actualCost.state, 'unknown');
  assert.equal(byKey.get('unknown-cost')?.actualCost.text, 'unknown');
  assert.equal(byKey.get('unknown-cost')?.estimatedCost.text, 'not provided');
  assert.equal(byKey.get('no-cost')?.actualCost.text, 'not provided');
  assert.equal(byKey.get('no-cost')?.costLabel, 'not provided');
  assert.equal(byKey.get('n/a-cost')?.actualCost.text, 'n/a');
  assert.equal(byKey.get('n/a-cost')?.costLabel, 'n/a');

  assert.equal(byKey.get('zero-cost')?.actualCost.state, 'known');
  assert.equal(byKey.get('zero-cost')?.actualCost.text, '0.0000', 'a known zero cost keeps its four-decimal display');

  for (const key of ['unknown-cost', 'no-cost', 'n/a-cost']) {
    const row = byKey.get(key);
    assert.equal(/^\d/.test(row?.actualCost.text ?? ''), false, `${key} actual cost must not become a number`);
    assert.equal(/^\d/.test(row?.estimatedCost.text ?? ''), false, `${key} estimated cost must not become a number`);
  }
});

test('unavailable local metrics stay labels in tables and cache rows', () => {
  const local = buildLocalUsageModel(
    usageSummary({
      byAgent: [
        summaryRow({
          key: 'codex',
          tokens: tokens({ total: notProvided<number>(), cacheWrite: notProvided<number>() }),
        }),
      ],
      cache: cacheMetrics({
        freshInput: notProvided<number>(),
        cacheReadShare: unknown<number>(),
        effectiveUncachedInput: notProvided<number>(),
        cacheWriteToReadRatio: notProvided<number>(),
      }),
    }),
    RANGE,
  );
  const row = local.agents[0];
  assert.equal(row?.tokens.text, 'not provided');
  assert.equal(row?.tokens.state, 'not_provided');
  assert.equal(row?.cacheWrite.text, 'not provided');
  assert.notEqual(row?.tokens.text, '0');
  const cacheById = new Map(local.cache.map((entry) => [entry.id, entry]));
  assert.equal(cacheById.get('cache-read-share')?.value.text, 'unknown');
  assert.equal(cacheById.get('effective-uncached-input')?.value.text, 'not provided');
  assert.equal(JSON.stringify(local.cache).includes('"0"'), false);
});

test('cache shares are rendered as percentages only when known', () => {
  const local = buildLocalUsageModel(
    usageSummary({
      byAgent: [summaryRow({ key: 'codex', tokens: tokens({ total: known(10) }) })],
      cache: cacheMetrics({ cacheReadShare: known(0.5), cacheWriteToReadRatio: known(0.25) }),
    }),
    RANGE,
  );
  const cacheById = new Map(local.cache.map((entry) => [entry.id, entry]));
  assert.equal(cacheById.get('cache-read-share')?.value.text, '50.0%');
  assert.equal(cacheById.get('cache-write-to-read-ratio')?.value.text, '0.25×');
});

test('provider usage rows keep every reported dimension separate', () => {
  const row = providerUsageRecord({
    naturalKey: 'p1',
    periodStart: '2026-09-23T00:00:00.000Z',
    periodEnd: '2026-09-24T00:00:00.000Z',
    model: known('claude-sonnet-4-5'),
    serviceTier: known('standard'),
    providerInputTotal: notProvided<number>(),
    tokens: tokens({
      input: known(11),
      cacheRead: known(22),
      cacheWrite: known(33),
      output: known(44),
      total: known(110),
      reasoning: notProvided<number>(),
    }),
    modelRequests: known(7),
    webSearchRequests: known(2),
  });
  const lane = buildProviderUsageLane([row], RANGE);
  const view = lane.rows[0];
  assert.equal(view?.provider, 'OpenAI');
  assert.equal(view?.model.text, 'claude-sonnet-4-5');
  assert.equal(view?.serviceTier.text, 'standard');
  assert.equal(view?.inputUncached.text, '11');
  assert.equal(view?.cacheRead.text, '22');
  assert.equal(view?.cacheWrite.text, '33');
  assert.equal(view?.output.text, '44');
  assert.equal(view?.total.text, '110', 'the row total is exactly what the provider reported');
  assert.equal(view?.providerInputTotal.text, 'not provided');
  assert.equal(view?.modelRequests.text, '7');
  assert.equal(view?.webSearchRequests.text, '2');
  assert.equal(view?.periodText, '2026-09-23 (UTC day)');
  assert.equal(view?.provenance, 'provider_reported');
});

test('provider usage is filtered by real period overlap, and exclusions are counted', () => {
  const inside = providerUsageRecord({
    naturalKey: 'inside',
    periodStart: '2026-09-27T00:00:00.000Z',
    periodEnd: '2026-09-28T00:00:00.000Z',
  });
  const boundary = providerUsageRecord({
    naturalKey: 'boundary',
    periodStart: '2026-09-21T00:00:00.000Z',
    periodEnd: '2026-09-22T00:00:00.000Z',
  });
  const outside = providerUsageRecord({
    naturalKey: 'outside',
    periodStart: '2026-09-01T00:00:00.000Z',
    periodEnd: '2026-09-02T00:00:00.000Z',
  });
  const lane = buildProviderUsageLane([inside, boundary, outside], RANGE);
  assert.deepEqual(
    lane.rows.map((row) => row.key),
    ['inside'],
  );
  assert.equal(lane.inRange, 1);
  assert.equal(lane.outsideRange, 2, 'both the pre-range bucket and the far bucket are outside');
  assert.equal(lane.totalRecords, 3, 'excluded records are still counted for the page note');
  assert.equal(lane.providers.join(','), 'OpenAI');
});

test('provider usage records without a usable period are kept, not dropped or guessed', () => {
  const broken = providerUsageRecord({ naturalKey: 'broken', periodStart: '', periodEnd: '' });
  const lane = buildProviderUsageLane([broken], RANGE);
  assert.equal(lane.rows.length, 1);
  assert.equal(lane.rows[0]?.periodText, 'period not provided');
  assert.equal(lane.outsideRange, 0);
});

test('provider period text never fabricates dates for single-sided periods', () => {
  assert.equal(describeProviderPeriod('', ''), 'period not provided');
  assert.equal(describeProviderPeriod('2026-09-20T00:00:00.000Z', ''), 'from 2026-09-20 (end not provided)');
  assert.equal(describeProviderPeriod('', '2026-09-20T00:00:00.000Z'), 'to 2026-09-20 (start not provided)');
  assert.equal(
    describeProviderPeriod('2026-09-20T00:00:00.000Z', '2026-09-27T00:00:00.000Z'),
    '2026-09-20 to 2026-09-27',
    'a multi-day bucket keeps both endpoints',
  );
  assert.equal(describeProviderPeriod('2026-09-20', '2026-09-20'), '2026-09-20');
});

test('source-selection diagnostics are surfaced for the local lane', () => {
  const local = buildLocalUsageModel(
    usageSummary({
      byAgent: [summaryRow({ key: 'hermes', tokens: tokens({ total: known(5) }) })],
      selections: [{ agent: 'hermes', selectedSourceId: 'hermes-statedb', skippedSourceIds: ['ccusage'] }],
      skippedObservations: 3,
    }),
    RANGE,
  );
  assert.deepEqual(local.selections, [
    { agent: 'hermes', selectedSourceId: 'hermes-statedb', skippedSourceIds: ['ccusage'] },
  ]);
  assert.equal(local.skippedObservations, 3);
});
