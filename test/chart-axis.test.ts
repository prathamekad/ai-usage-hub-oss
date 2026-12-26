import assert from 'node:assert/strict';
import test from 'node:test';
import { lineChartTickIndexes, overviewUsageChartMode, rollingKnownAverage } from '../src/desktop/shared/chart-axis.ts';

test('short ranges keep every x-axis date label', () => {
  assert.deepEqual(lineChartTickIndexes(7), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(lineChartTickIndexes(14).length, 14);
});

test('30-day ranges cap x-axis labels while preserving both endpoints', () => {
  const ticks = lineChartTickIndexes(30);
  assert.ok(ticks.length <= 10);
  assert.equal(ticks[0], 0);
  assert.equal(ticks[ticks.length - 1], 29);
});

test('31- and 90-day ranges use sparse readable labels while preserving every data point separately', () => {
  const thirtyOne = lineChartTickIndexes(31);
  const ninety = lineChartTickIndexes(90);

  assert.ok(thirtyOne.length <= 8);
  assert.equal(thirtyOne[0], 0);
  assert.equal(thirtyOne[thirtyOne.length - 1], 30);

  assert.ok(ninety.length <= 8);
  assert.equal(ninety[0], 0);
  assert.equal(ninety[ninety.length - 1], 89);
  assert.deepEqual(ninety, [0, 13, 26, 39, 52, 65, 78, 89]);
});


test('Overview usage chart mode adapts to the selected day count', () => {
  assert.equal(overviewUsageChartMode(1), 'bars');
  assert.equal(overviewUsageChartMode(7), 'bars');
  assert.equal(overviewUsageChartMode(14), 'bars');
  assert.equal(overviewUsageChartMode(15), 'bars_average');
  assert.equal(overviewUsageChartMode(30), 'bars_average');
  assert.equal(overviewUsageChartMode(45), 'bars_average');
  assert.equal(overviewUsageChartMode(46), 'heatmap');
  assert.equal(overviewUsageChartMode(90), 'heatmap');
});

test('7-day moving average fails closed across missing daily totals', () => {
  assert.deepEqual(
    rollingKnownAverage([1, 2, 3, 4, 5, 6, 7, 8], 7),
    [undefined, undefined, undefined, undefined, undefined, undefined, 4, 5],
  );
  assert.deepEqual(
    rollingKnownAverage([1, 2, 3, undefined, 5, 6, 7, 8, 9, 10], 7),
    [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined],
  );
});
