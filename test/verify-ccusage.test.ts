import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareStoredTotals } from '../src/cli/verify-compare.ts';

test('equal known totals on the comparable source are an exact match', () => {
  const comparison = compareStoredTotals({ comparable: true, ccusageTotal: 971_000, storedTotal: 971_000, unknownTotals: 0 });
  assert.equal(comparison.verdict, 'match');
  assert.equal(comparison.failure, false);
});

test('differing known totals are a mismatch and fail the run', () => {
  const comparison = compareStoredTotals({ comparable: true, ccusageTotal: 971_000, storedTotal: 969_000, unknownTotals: 0 });
  assert.equal(comparison.verdict, 'mismatch');
  assert.equal(comparison.failure, true);
  assert.match(comparison.detail ?? '', /969000/);
});

test('an unknown stored total prevents an exact-match claim even when the totals agree', () => {
  const comparison = compareStoredTotals({ comparable: true, ccusageTotal: 500, storedTotal: 500, unknownTotals: 1 });
  assert.equal(comparison.verdict, 'unknown_totals');
  assert.equal(comparison.label, 'UNKNOWN');
  assert.equal(comparison.failure, true, 'unknown totals must fail, never be coerced to zero and reported OK');
});

test('unknown totals outrank a numeric difference (one explicit verdict for the set)', () => {
  const comparison = compareStoredTotals({ comparable: true, ccusageTotal: 500, storedTotal: 400, unknownTotals: 2 });
  assert.equal(comparison.verdict, 'unknown_totals');
  assert.equal(comparison.failure, true);
});

test('a non-ccusage stored source is not comparable and is not counted as a failure', () => {
  const comparison = compareStoredTotals({ comparable: false, ccusageTotal: 100, storedTotal: 0, unknownTotals: 0 });
  assert.equal(comparison.verdict, 'not_comparable');
  assert.equal(comparison.label, 'NOT COMPARABLE');
  assert.equal(comparison.failure, false, 'Hermes is verified against its direct source, not ccusage');
});
