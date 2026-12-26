import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSystemStamp, systemTimeZoneLabel, formatUtcStamp } from '../src/desktop/shared/common.ts';

test('UTC storage timestamps display as IST on an India Windows clock', () => {
  assert.equal(formatSystemStamp('2026-11-07T07:11:00.000Z', 'Asia/Calcutta'), '2026-11-07 12:41 IST');
  assert.equal(formatSystemStamp('2026-11-07T07:11:00.000Z', 'Asia/Kolkata'), '2026-11-07 12:41 IST');
  assert.equal(formatSystemStamp('2026-11-07T18:30:00.000Z', 'Asia/Kolkata'), '2026-11-08 00:00 IST');
  assert.equal(formatSystemStamp('2026-11-07T07:11:00+05:30', 'Asia/Kolkata'), '2026-11-07 07:11 IST');
});

test('display tracks other system zones and UTC storage semantics remain intact', () => {
  const instant = '2026-11-07T07:11:00.000Z';
  assert.equal(formatSystemStamp(instant, 'UTC'), '2026-11-07 07:11 UTC');
  assert.equal(formatUtcStamp(instant), '2026-11-07 07:11 UTC');
  assert.equal(systemTimeZoneLabel('Asia/Calcutta'), 'Asia/Kolkata (IST, UTC+05:30) - Windows system');
  assert.equal(systemTimeZoneLabel('Asia/Kolkata'), 'Asia/Kolkata (IST, UTC+05:30) - Windows system');
  assert.equal(systemTimeZoneLabel('UTC'), 'UTC - Windows system');
});

test('missing, malformed and date-only values never receive invented local timestamps', () => {
  assert.equal(formatSystemStamp(undefined, 'Asia/Kolkata'), '');
  assert.equal(formatSystemStamp('2026-11-07', 'Asia/Kolkata'), '2026-11-07');
  assert.equal(formatSystemStamp('unknown', 'Asia/Kolkata'), 'unknown');
  assert.equal(formatSystemStamp('2026-11-07T07:11:00Z', 'Invalid/Zone'), '2026-11-07T07:11:00Z');
});
