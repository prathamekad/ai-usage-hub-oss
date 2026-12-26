/**
 * D2 date-range behaviour: presets, custom validation, inclusive day iteration
 * and the interval-overlap rule used to filter provider usage and billing rows.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RANGE_PRESET_DAYS,
  RANGE_PRESET_IDS,
  dayKeysInRange,
  filterByRange,
  isValidDayKey,
  periodRangeStatus,
  presetRange,
  advanceLocalDay,
  rangeDays,
  rangeLabel,
  validateCustomRange,
} from '../src/desktop/shared/ranges.ts';

const NOW = new Date('2026-09-28T05:00:00.000Z');
const RANGE = { from: '2026-09-22', to: '2026-09-28' };

test('range presets include today, 7/30/90 days and custom only', () => {
  assert.deepEqual([...RANGE_PRESET_IDS], ['today', '7d', '30d', '90d', 'custom']);
  assert.equal(RANGE_PRESET_DAYS.today, 1);
  assert.equal(RANGE_PRESET_DAYS['7d'], 7);
  assert.equal(RANGE_PRESET_DAYS['30d'], 30);
  assert.equal(RANGE_PRESET_DAYS['90d'], 90);
});

test('presets produce inclusive YYYY-MM-DD ranges ending today', () => {
  assert.deepEqual(presetRange('today', NOW), { from: '2026-09-28', to: '2026-09-28' });
  assert.deepEqual(presetRange('7d', NOW), { from: '2026-09-22', to: '2026-09-28' });
  assert.deepEqual(presetRange('30d', NOW), { from: '2026-08-30', to: '2026-09-28' });
  assert.deepEqual(presetRange('90d', NOW), { from: '2026-07-01', to: '2026-09-28' });
  assert.equal(rangeDays(presetRange('90d', NOW)), 90);
  assert.equal(rangeDays(presetRange('7d', NOW)), 7);
  assert.equal(rangeDays(presetRange('today', NOW)), 1);
  for (const preset of ['today', '7d', '30d', '90d'] as const) {
    const range = presetRange(preset, NOW);
    assert.equal(isValidDayKey(range.from), true);
    assert.equal(isValidDayKey(range.to), true);
    assert.equal(range.from <= range.to, true);
  }
});

test('today advances only after the local midnight boundary', () => {
  const zone = 'Asia/Kolkata';
  const today = presetRange('today', new Date('2026-12-14T18:29:00.000Z'), zone);
  assert.deepEqual(today, { from: '2026-12-14', to: '2026-12-14' });
  assert.equal(advanceLocalDay(today, new Date('2026-12-14T18:29:59.999Z'), zone), undefined);
  assert.deepEqual(advanceLocalDay(today, new Date('2026-12-14T18:30:00.000Z'), zone), { from: '2026-12-15', to: '2026-12-15' });
});

test('the 7-day preset matches the application default range shape', () => {
  // defaultDashboardRange(now) is today-6..today in the host zone; the preset
  // must keep the same inclusive 7-calendar-day shape.
  const range = presetRange('7d', NOW);
  assert.equal(rangeDays(range), 7);
  assert.equal(range.to, '2026-09-28');
});

test('preset computation honours an explicit timezone for the end day', () => {
  const lateUtc = new Date('2026-09-27T20:00:00.000Z'); // already 2026-09-28 in Tokyo
  assert.deepEqual(presetRange('7d', lateUtc, 'Asia/Tokyo'), { from: '2026-09-22', to: '2026-09-28' });
  assert.deepEqual(presetRange('7d', lateUtc, 'UTC'), { from: '2026-09-21', to: '2026-09-27' });
});

test('custom ranges validate format and ordering without inventing dates', () => {
  const ok = validateCustomRange('2026-09-01', '2026-09-28');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.ok ? ok.range : undefined, { from: '2026-09-01', to: '2026-09-28' });
  assert.equal(ok.ok ? ok.days : 0, 28);

  const missing = validateCustomRange('', '2026-09-28');
  assert.equal(missing.ok, false);
  assert.equal(missing.ok ? undefined : missing.reason, 'missing');
  assert.equal(validateCustomRange('2026-09-01', '').ok, false);

  const malformed = validateCustomRange('2026-9-1', '2026-09-28');
  assert.equal(malformed.ok ? undefined : malformed.reason, 'invalid');

  const reversed = validateCustomRange('2026-09-28', '2026-09-01');
  assert.equal(reversed.ok ? undefined : reversed.reason, 'reversed');

  assert.equal(validateCustomRange('2026-02-31', '2026-03-01').ok, false, 'impossible calendar dates are rejected');
  assert.equal(validateCustomRange('2026-02-29', '2026-03-01').ok, false);
  assert.equal(validateCustomRange('2024-02-29', '2024-02-29').ok, true);
  assert.equal(validateCustomRange('2026-04-31', '2026-05-01').ok, false);
});

test('day iteration covers every inclusive day of the range', () => {
  const days = dayKeysInRange({ from: '2026-09-26', to: '2026-09-29' });
  assert.deepEqual([...days], ['2026-09-26', '2026-09-27', '2026-09-28', '2026-09-29']);
  assert.equal(dayKeysInRange(RANGE).length, 7);
  assert.deepEqual([...dayKeysInRange({ from: '2026-09-29', to: '2026-09-28' })], []);
  assert.equal(rangeLabel(RANGE), '2026-09-22 to 2026-09-28');
});

test('instant periods use half-open overlap against the inclusive range days', () => {
  // The range [2026-09-22, 2026-09-28] is the half-open interval [22T00:00Z, 29T00:00Z).
  assert.equal(
    periodRangeStatus({ start: '2026-09-22T00:00:00.000Z', end: '2026-09-23T00:00:00.000Z' }, RANGE),
    'overlap',
  );
  assert.equal(
    periodRangeStatus({ start: '2026-09-28T00:00:00.000Z', end: '2026-09-29T00:00:00.000Z' }, RANGE),
    'overlap',
    'a bucket on the last day is inside the range',
  );
  assert.equal(
    periodRangeStatus({ start: '2026-09-21T00:00:00.000Z', end: '2026-09-22T00:00:00.000Z' }, RANGE),
    'outside',
    'a bucket that ends exactly when the range begins does not overlap',
  );
  assert.equal(
    periodRangeStatus({ start: '2026-09-29T00:00:00.000Z', end: '2026-09-30T00:00:00.000Z' }, RANGE),
    'outside',
  );
  assert.equal(
    periodRangeStatus({ start: '2026-09-01T00:00:00.000Z', end: '2026-10-01T00:00:00.000Z' }, RANGE),
    'overlap',
    'a period that contains the range overlaps it',
  );
});

test('date-key periods treat the end day as inclusive', () => {
  assert.equal(periodRangeStatus({ start: '2026-09-22', end: '2026-09-22' }, RANGE), 'overlap');
  assert.equal(periodRangeStatus({ start: '2026-09-28', end: '2026-09-28' }, RANGE), 'overlap');
  assert.equal(
    periodRangeStatus({ start: '2026-09-01', end: '2026-09-21' }, RANGE),
    'outside',
    'a month ending the day before the range starts is out',
  );
  assert.equal(periodRangeStatus({ start: '2026-09-01', end: '2026-09-28' }, RANGE), 'overlap');
});

test('open-ended and single-sided periods overlap only when they can', () => {
  assert.equal(periodRangeStatus({ start: '2026-09-27' }, RANGE), 'overlap', 'start day inside range');
  assert.equal(periodRangeStatus({ start: '2026-09-01' }, RANGE), 'overlap', 'open end cannot have ended before the range');
  assert.equal(periodRangeStatus({ start: '2026-10-05' }, RANGE), 'outside', 'starts after the range ends');
  assert.equal(periodRangeStatus({ end: '2026-09-25' }, RANGE), 'overlap', 'ends inside the range');
  assert.equal(periodRangeStatus({ end: '2026-09-10' }, RANGE), 'outside', 'ended before the range began');
});

test('records without a usable period are reported as unknown, never guessed', () => {
  assert.equal(periodRangeStatus({}, RANGE), 'unknown');
  assert.equal(periodRangeStatus({ start: '', end: '' }, RANGE), 'unknown');
  assert.equal(periodRangeStatus({ start: 'not-a-date', end: 'also-not-a-date' }, RANGE), 'unknown');
  assert.equal(periodRangeStatus({ start: '2026-09-28T00:00:00.000Z' }, RANGE), 'overlap');
});

test('filterByRange partitions records without dropping any', () => {
  const items = [
    { id: 'in', period: { start: '2026-09-25T00:00:00.000Z', end: '2026-09-26T00:00:00.000Z' } },
    { id: 'out', period: { start: '2026-08-01T00:00:00.000Z', end: '2026-08-02T00:00:00.000Z' } },
    { id: 'noperiod', period: {} },
  ];
  const filtered = filterByRange(items, RANGE, (item) => item.period);
  assert.deepEqual(
    filtered.inRange.map((item) => item.id),
    ['in'],
  );
  assert.deepEqual(
    filtered.outsideRange.map((item) => item.id),
    ['out'],
  );
  assert.deepEqual(
    filtered.unknownPeriod.map((item) => item.id),
    ['noperiod'],
  );
  assert.equal(
    filtered.inRange.length + filtered.outsideRange.length + filtered.unknownPeriod.length,
    items.length,
    'no record is silently dropped',
  );
});
