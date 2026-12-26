import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSignedCentString, parseUsdCentAmount } from '../src/collectors/xai/cents.ts';

test('signed cent strings parse zero, positive and negative exactly', () => {
  assert.deepEqual(parseSignedCentString('0'), { status: 'ok', value: 0 });
  assert.deepEqual(parseSignedCentString('22500'), { status: 'ok', value: 22_500 });
  assert.deepEqual(parseSignedCentString('-1000'), { status: 'ok', value: -1000 });
  assert.equal(parseSignedCentString('-1000').status === 'ok' && parseSignedCentString('-1000').status === 'ok', true);
  const negative = parseSignedCentString('-1000');
  assert.equal(negative.status, 'ok');
  if (negative.status === 'ok') {
    assert.equal(negative.value, -1000);
    assert.notEqual(negative.value, 1000);
  }
});

test('MAX_SAFE_INTEGER cent strings are accepted and unsafe strings are rejected', () => {
  const max = parseSignedCentString(String(Number.MAX_SAFE_INTEGER));
  assert.equal(max.status, 'ok');
  if (max.status === 'ok') assert.equal(max.value, Number.MAX_SAFE_INTEGER);

  const min = parseSignedCentString(String(Number.MIN_SAFE_INTEGER));
  assert.equal(min.status, 'ok');
  if (min.status === 'ok') assert.equal(min.value, Number.MIN_SAFE_INTEGER);

  const unsafePositive = parseSignedCentString('9007199254740992');
  assert.equal(unsafePositive.status, 'invalid');
  const unsafeNegative = parseSignedCentString('-9007199254740992');
  assert.equal(unsafeNegative.status, 'invalid');
});

test('signed cent parser rejects decimals, exponents, whitespace and non-numeric strings', () => {
  for (const value of ['1.5', '1.0', '1e3', '1E3', ' 0', '0 ', '0\n', '+1000', '01000', '', '--1', 'abc', 'NaN', 'Infinity']) {
    const parsed = parseSignedCentString(value);
    assert.equal(parsed.status, 'invalid', `${value} must be rejected`);
  }
  assert.equal(parseSignedCentString(1000).status, 'invalid');
  assert.equal(parseSignedCentString(undefined).status, 'omitted');
  assert.equal(parseSignedCentString(null).status, 'omitted');
});

test('prepaid money objects parse val and ignore extra fields', () => {
  assert.deepEqual(parseUsdCentAmount({ val: '-1000', currency: 'USD' }), { status: 'ok', value: -1000 });
  assert.deepEqual(parseUsdCentAmount('22500'), { status: 'ok', value: 22_500 });
  assert.equal(parseUsdCentAmount({}).status, 'invalid');
  assert.equal(parseUsdCentAmount({ val: '1.25' }).status, 'invalid');
  assert.equal(parseUsdCentAmount(undefined).status, 'omitted');
});
