import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asPercent, cacheMetrics, describeCacheMetrics } from '../src/metrics/cache.ts';
import { known, notApplicable, notProvided, unknown, valueOf } from '../src/domain/availability.ts';
import { tokenCounts } from '../src/domain/tokens.ts';

test('cache-read share is cacheRead / (cacheRead + input)', () => {
  const metrics = cacheMetrics(tokenCounts({ input: known(250), cacheRead: known(750) }));
  assert.equal(valueOf(metrics.cacheReadShare), 0.75);
  assert.equal(valueOf(metrics.freshInput), 250);
});

test('a fully cached input reports a share of 1, an uncached one a share of 0', () => {
  assert.equal(valueOf(cacheMetrics(tokenCounts({ input: known(0), cacheRead: known(500) })).cacheReadShare), 1);
  assert.equal(valueOf(cacheMetrics(tokenCounts({ input: known(500), cacheRead: known(0) })).cacheReadShare), 0);
});

test('a zero denominator makes the ratio not applicable, a missing numerator leaves it not provided', () => {
  const metrics = cacheMetrics(tokenCounts({ input: known(0), cacheRead: known(0), cacheWrite: known(0) }));
  assert.equal(metrics.cacheReadShare.state, 'not_applicable');
  assert.equal(metrics.cacheWriteToReadRatio.state, 'not_applicable');

  const writesUnknown = cacheMetrics(tokenCounts({ input: known(0), cacheRead: known(0) }));
  assert.equal(writesUnknown.cacheWriteToReadRatio.state, 'not_provided');
});

test('effective uncached input requires cache-write data and never silently equals input', () => {
  const withWrites = cacheMetrics(tokenCounts({ input: known(100), cacheWrite: known(40) }));
  assert.equal(valueOf(withWrites.effectiveUncachedInput), 140);

  const withoutWrites = cacheMetrics(tokenCounts({ input: known(100), cacheWrite: notProvided<number>() }));
  assert.equal(withoutWrites.effectiveUncachedInput.state, 'not_provided');

  const unknownWrites = cacheMetrics(tokenCounts({ input: known(100), cacheWrite: unknown<number>() }));
  assert.equal(unknownWrites.effectiveUncachedInput.state, 'unknown');
});

test('a ratio whose numerator is missing inherits that state, not a zero', () => {
  const metrics = cacheMetrics(tokenCounts({ input: known(100), cacheRead: known(100), cacheWrite: notProvided<number>() }));
  assert.equal(metrics.cacheWriteToReadRatio.state, 'not_provided');
});

test('unknown input or cache reads propagate into every derived metric', () => {
  const metrics = cacheMetrics(tokenCounts({ input: unknown<number>(), cacheRead: known(10), cacheWrite: known(1) }));
  assert.equal(metrics.cacheReadShare.state, 'unknown');
  assert.equal(metrics.freshInput.state, 'unknown');
  assert.equal(valueOf(metrics.effectiveUncachedInput), undefined);
});

test('percent formatting preserves availability states', () => {
  assert.equal(valueOf(asPercent(known(0.5))), 50);
  assert.equal(asPercent(unknown<number>()).state, 'unknown');
});

test('describeCacheMetrics never prints a number for a missing metric', () => {
  const text = describeCacheMetrics(cacheMetrics(tokenCounts({ input: known(100), cacheRead: known(100) })));
  assert.match(text, /cache-read share 50\.0%/);
  const missing = describeCacheMetrics(cacheMetrics(tokenCounts({ input: known(100), cacheRead: notProvided<number>() })));
  assert.match(missing, /not_provided/);
});
