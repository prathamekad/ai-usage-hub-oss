import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addCanonicalDecimalTexts, canonicalDecimalFromNumber, canonicalizeDecimalText } from '../src/domain/decimal.ts';

const canon = (input: string): string => {
  const result = canonicalizeDecimalText(input);
  assert.ok(result.ok, `expected ${input} to parse: ${result.ok ? '' : result.message}`);
  return result.ok ? result.value : '';
};

test('canonical decimal: zero and negative zero collapse to 0', () => {
  assert.equal(canon('0'), '0');
  assert.equal(canon('-0'), '0');
});

test('canonical decimal: integers, leading zeros and trailing fractional zeros', () => {
  assert.equal(canon('00012'), '12');
  assert.equal(canon('-00012'), '-12');
  assert.equal(canon('00012.3400'), '12.34');
  assert.equal(canon('0.00010'), '0.0001');
  assert.equal(canon('-001.2300'), '-1.23');
  assert.equal(canon('12.5'), '12.5');
  assert.equal(canon('-1000'), '-1000');
});

test('canonical decimal: tiny and bounded large decimals', () => {
  assert.equal(canon('0.000001'), '0.000001');
  assert.equal(canon('123.78912'), '123.78912');
  assert.equal(canon('123456789012345678'), '123456789012345678');
  assert.equal(canon('-123456789012345678'), '-123456789012345678');
});

test('canonical decimal: rejects malformed, whitespace, exponent, junk, and over-bound values', () => {
  for (const bad of [
    '',
    ' 12',
    '12 ',
    '1e5',
    '1E-5',
    '+12',
    '12.34.56',
    '12.',
    '.5',
    '--12',
    'abc',
    'NaN',
    'Infinity',
    '-',
    '.',
    '0x10',
    '1234567890123456789',
    '1.0000000000000000001',
    '12,5',
  ]) {
    const result = canonicalizeDecimalText(bad);
    assert.equal(result.ok, false, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test('canonical decimal from number: finite numbers convert deterministically', () => {
  expectNumber(0, '0');
  expectNumber(-0, '0');
  expectNumber(1000, '1000');
  expectNumber(-1000, '-1000');
  expectNumber(12.5, '12.5');
  expectNumber(0.1, '0.1');
  expectNumber(0.000001, '0.000001');
});

const expectNumber = (value: number, expected: string): void => {
  const result = canonicalDecimalFromNumber(value);
  assert.ok(result.ok, `expected ${value} to convert: ${result.ok ? '' : result.message}`);
  if (result.ok) assert.equal(result.value, expected);
};

test('canonical decimal from number: expands exponent notation into plain decimal text', () => {
  // 1e-7 renders as "1e-7" in JS; the stored form must be plain decimal.
  const small = canonicalDecimalFromNumber(1e-7);
  assert.ok(small.ok);
  if (small.ok) {
    assert.equal(small.value, '0.0000001');
    assert.equal(small.value.includes('e'), false);
  }
  const mixed = canonicalDecimalFromNumber(2.5e-7);
  assert.ok(mixed.ok);
  if (mixed.ok) {
    assert.equal(mixed.value, '0.00000025');
    assert.equal(mixed.value.includes('e'), false);
  }
  // 1e21 renders as "1e+21"; its plain expansion (22 integer digits) exceeds
  // the documented bounded-size limit and is rejected, not truncated.
  assert.equal(canonicalDecimalFromNumber(1e21).ok, false);
});

test('canonical decimal from number: rejects NaN and Infinity', () => {
  assert.equal(canonicalDecimalFromNumber(Number.NaN).ok, false);
  assert.equal(canonicalDecimalFromNumber(Number.POSITIVE_INFINITY).ok, false);
  assert.equal(canonicalDecimalFromNumber(Number.NEGATIVE_INFINITY).ok, false);
});

test('exact decimal addition is lossless where floats are not', () => {
  const sum = addCanonicalDecimalTexts('0.1', '0.2');
  assert.ok(sum.ok);
  if (sum.ok) assert.equal(sum.value, '0.3');

  const cents = addCanonicalDecimalTexts('123.78912', '0.00008');
  assert.ok(cents.ok);
  if (cents.ok) assert.equal(cents.value, '123.7892');

  const negative = addCanonicalDecimalTexts('-0.5', '0.25');
  assert.ok(negative.ok);
  if (negative.ok) assert.equal(negative.value, '-0.25');

  const zero = addCanonicalDecimalTexts('-0.5', '0.5');
  assert.ok(zero.ok);
  if (zero.ok) assert.equal(zero.value, '0');

  const integer = addCanonicalDecimalTexts('9007199254740991', '1');
  assert.ok(integer.ok);
  if (integer.ok) assert.equal(integer.value, '9007199254740992');
});

test('exact decimal addition rejects malformed inputs', () => {
  assert.equal(addCanonicalDecimalTexts('1e5', '1').ok, false);
  assert.equal(addCanonicalDecimalTexts('1', ' 1').ok, false);
});
