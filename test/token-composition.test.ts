import assert from 'node:assert/strict';
import test from 'node:test';
import { known, notProvided, unknown } from '../src/domain/availability.ts';
import { composeTokenParts } from '../src/desktop/shared/token-composition.ts';
import { estimateMagnitude, relativePercent } from '../src/desktop/shared/cost-bars.ts';
import { timeOfDayGreeting } from '../src/desktop/shared/greeting.ts';

test('token composition is complete only when shown parts reconstruct the total', () => {
  const complete = composeTokenParts({
    input: known(20),
    output: known(30),
    cacheRead: known(50),
    total: known(100),
  });
  assert.equal(complete.state, 'complete');
  if (complete.state !== 'complete') return;
  assert.equal(complete.parts.length, 3);
  assert.equal(complete.parts[2]?.shareOfShown, 0.5);
});

test('missing cache-read is omitted rather than drawn as zero', () => {
  const partial = composeTokenParts({
    input: known(40),
    output: known(60),
    cacheRead: unknown(),
    total: known(100),
  });
  assert.equal(partial.state, 'partial');
  if (partial.state !== 'partial') return;
  assert.equal(partial.parts.some((entry) => entry.id === 'cache_read'), false);
  assert.match(partial.note, /not shown as zero/);
});

test('a composition is withheld when input or output is unknown', () => {
  const missing = composeTokenParts({
    input: notProvided(),
    output: known(10),
    cacheRead: known(1),
    total: known(11),
  });
  assert.equal(missing.state, 'unavailable');
});

test('cost bar scale ignores unreadable text and does not treat it as zero', () => {
  assert.equal(estimateMagnitude('$12.50'), 12.5);
  assert.equal(estimateMagnitude('~$12.50'), undefined);
  assert.equal(estimateMagnitude('not priced'), undefined);
  assert.equal(relativePercent(undefined, 10), undefined);
  assert.equal(relativePercent(0, 10), 0);
  assert.equal(relativePercent(5, 10), 50);
});

test('greeting follows the local hour and invents no name', () => {
  assert.equal(timeOfDayGreeting(8), 'Good morning');
  assert.equal(timeOfDayGreeting(13), 'Good afternoon');
  assert.equal(timeOfDayGreeting(19), 'Good evening');
  assert.equal(timeOfDayGreeting(23), 'Good night');
  assert.equal(timeOfDayGreeting(Number.NaN), 'Welcome back');
  assert.equal(timeOfDayGreeting(8).includes('ExampleUser'), false);
});
