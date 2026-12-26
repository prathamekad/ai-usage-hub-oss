import test from 'node:test';
import assert from 'node:assert/strict';
import { known, notProvided } from '../src/domain/availability.ts';
import { previousEquivalentRange } from '../src/desktop/shared/ranges.ts';
import { buildOverviewDeltas } from '../src/desktop/shared/overview-deltas.ts';
import { cacheMetrics, dashboardSnapshot, summaryRow, tokens, usageSummary } from './helpers/dashboard.ts';

const local = (total?: number, cacheShare?: number, pricedModelTokens?: number) =>
  dashboardSnapshot({
    localUsage: usageSummary({
      byAgent: total === undefined ? [] : [
        summaryRow({ key: 'hermes', tokens: tokens({ total: known(total) }) }),
      ],
      cache: cacheMetrics({ cacheReadShare: cacheShare === undefined ? notProvided<number>() : known(cacheShare) }),
      byModel: pricedModelTokens === undefined ? [] : [
        summaryRow({
          key: 'gpt-6.1-sol',
          tokens: tokens({
            input: known(pricedModelTokens), cacheRead: known(0),
            output: known(0), cacheWrite: known(0), reasoning: known(0),
            total: known(pricedModelTokens),
          }),
        }),
      ],
    }),
  });

test('previous range has identical inclusive day count across boundaries', () => {
  assert.deepEqual(previousEquivalentRange({ from: '2026-10-06', to: '2026-10-12' }),
    { from: '2026-09-29', to: '2026-10-05' });
  assert.deepEqual(previousEquivalentRange({ from: '2026-03-01', to: '2026-03-01' }),
    { from: '2026-02-28', to: '2026-02-28' });
  assert.deepEqual(previousEquivalentRange({ from: '2024-03-01', to: '2024-03-01' }),
    { from: '2024-02-29', to: '2024-02-29' });
  assert.deepEqual(previousEquivalentRange({ from: '2026-01-01', to: '2026-01-07' }),
    { from: '2025-12-25', to: '2025-12-31' });
});

test('local usage, cache-share points, and priced cost each use metric-aware color', () => {
  const result = buildOverviewDeltas(local(150, 0.85, 2_000_000), local(100, 0.8, 4_000_000));
  assert.equal(result.total.label, '▲ +50.0%');
  assert.equal(result.total.tone, 'positive');
  assert.equal(result.cacheShare.label, '▲ +5.0 pp');
  assert.equal(result.cacheShare.tone, 'positive');
  assert.equal(result.estimatedCost.label, '▼ −50.0%');
  assert.equal(result.estimatedCost.tone, 'positive');
  assert.equal(result.providers.tone, 'neutral');
  assert.match(result.providers.title, /not stored/);
});

test('cost increase is negative but token and cache share decreases are negative', () => {
  const result = buildOverviewDeltas(local(80, 0.5, 4_000_000), local(100, 0.75, 2_000_000));
  assert.equal(result.total.tone, 'negative');
  assert.equal(result.cacheShare.label, '▼ −25.0 pp');
  assert.equal(result.cacheShare.tone, 'negative');
  assert.equal(result.estimatedCost.label, '▲ +100.0%');
  assert.equal(result.estimatedCost.tone, 'negative');
});

test('missing history, zero denominator and unchanged values never invent change', () => {
  const current = local(10, 0.8);
  assert.equal(buildOverviewDeltas(current, undefined).total.label, 'No prior comparison');
  assert.equal(buildOverviewDeltas(current, local(0, 0.8)).total.label, 'New activity');
  assert.equal(buildOverviewDeltas(current, local(10, 0.8)).total.label, 'No change');
  assert.equal(buildOverviewDeltas(current, local()).total.label, 'No prior comparison');
});

test('pricing coverage gaps cannot produce misleading cost percentage', () => {
  const current = local(100, 0.9, 1_000_000);
  const prior = dashboardSnapshot({
    localUsage: usageSummary({
      byModel: [
        summaryRow({ key: 'unknown-pricing-model', tokens: tokens({ total: known(1_000_000) }) }),
      ],
    }),
  });
  assert.equal(buildOverviewDeltas(current, prior).estimatedCost.label, 'No prior comparison');
  assert.equal(buildOverviewDeltas(current, prior).estimatedCost.tone, 'neutral');
});

