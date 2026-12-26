/**
 * Exact decimal money text utilities.
 *
 * Provider billing amounts are canonical plain base-10 decimal TEXT. Floating
 * point arithmetic is never used on provider decimal strings: canonicalization
 * and addition are performed on digit strings with BigInt scaling.
 *
 * Canonical form:
 *  - optional single leading '-' (no unary '+');
 *  - integer part with no leading zeros (a lone `0` is allowed);
 *  - optional fraction with no trailing zeros;
 *  - no exponent notation, no whitespace, no trailing decimal point;
 *  - negative zero collapses to `0`.
 *
 * Documented bounded-size limit: at most 18 integer digits and 18 fraction
 * digits. Values beyond the bound are rejected rather than guessed.
 */

export type DecimalParse =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string };

const DECIMAL_TEXT = /^-?(\d+)(?:\.(\d+))?$/;
const MAX_INTEGER_DIGITS = 18;
const MAX_FRACTION_DIGITS = 18;

const ok = (value: string): DecimalParse => ({ ok: true, value });
const bad = (message: string): DecimalParse => ({ ok: false, message });

const canonicalizeParts = (negative: boolean, rawInt: string, rawFrac: string | undefined): DecimalParse => {
  const intDigits = rawInt.replace(/^0+/, '') || '0';
  const fracDigits = (rawFrac ?? '').replace(/0+$/, '');
  if (intDigits.length > MAX_INTEGER_DIGITS) {
    return bad('decimal integer part exceeds the bounded-size limit');
  }
  if (fracDigits.length > MAX_FRACTION_DIGITS) {
    return bad('decimal fraction part exceeds the bounded-size limit');
  }
  const isZero = intDigits === '0' && fracDigits.length === 0;
  if (isZero) return ok('0');
  const sign = negative ? '-' : '';
  return ok(fracDigits.length === 0 ? `${sign}${intDigits}` : `${sign}${intDigits}.${fracDigits}`);
};

/**
 * Canonicalize a provider-provided decimal string without any float
 * conversion. Rejects whitespace, exponent notation, empty strings, multiple
 * decimal points, unary plus, and arbitrary junk. The mathematical value is
 * preserved exactly.
 */
export const canonicalizeDecimalText = (input: string): DecimalParse => {
  if (typeof input !== 'string') return bad('decimal amount was not a string');
  if (input.length === 0) return bad('decimal amount was empty');
  if (!DECIMAL_TEXT.test(input)) {
    return bad('decimal amount was not plain base-10 decimal text');
  }
  const negative = input.startsWith('-');
  const unsigned = negative ? input.slice(1) : input;
  const dot = unsigned.indexOf('.');
  const rawInt = dot === -1 ? unsigned : unsigned.slice(0, dot);
  const rawFrac = dot === -1 ? undefined : unsigned.slice(dot + 1);
  return canonicalizeParts(negative, rawInt, rawFrac);
};

/**
 * Expand a JS `String(number)` that uses exponent notation into mathematically
 * equivalent plain decimal text. `String()` of a finite number is the
 * shortest round-trip representation, so this preserves the parsed numeric
 * value exactly (the original JSON lexical form is never claimed).
 */
const expandExponentText = (text: string): string => {
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (!match) return text;
  const sign = match[1] ?? '';
  const rawInt = match[2] ?? '0';
  const rawFrac = match[3] ?? '';
  const rawExp = match[4] ?? '+0';
  const digits = rawInt + rawFrac;
  const point = rawInt.length + Number(rawExp);
  let expanded: string;
  if (point <= 0) {
    expanded = `0.${'0'.repeat(-point)}${digits}`;
  } else if (point >= digits.length) {
    expanded = `${digits}${'0'.repeat(point - digits.length)}`;
  } else {
    expanded = `${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  return `${sign}${expanded}`;
};

/**
 * Deterministically convert a finite JS number (e.g. OpenAI's `amount.value`
 * after JSON parsing) into canonical plain decimal text. Rejects
 * NaN/Infinity and values outside the bounded-size limit.
 */
export const canonicalDecimalFromNumber = (value: number): DecimalParse => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return bad('decimal amount was not a finite number');
  }
  const text = String(value);
  return canonicalizeDecimalText(/[eE]/.test(text) ? expandExponentText(text) : text);
};

/**
 * Exact addition of two canonical decimal texts (e.g. deliberate same-currency
 * bucket aggregation). Implemented with BigInt scaling; no floating point.
 * The result is canonicalized and re-bounded.
 */
export const addCanonicalDecimalTexts = (left: string, right: string): DecimalParse => {
  const a = canonicalizeDecimalText(left);
  const b = canonicalizeDecimalText(right);
  if (!a.ok) return a;
  if (!b.ok) return b;
  const partsOf = (canonical: string): { negative: boolean; int: string; frac: string } => {
    const negative = canonical.startsWith('-');
    const unsigned = negative ? canonical.slice(1) : canonical;
    const dot = unsigned.indexOf('.');
    return {
      negative,
      int: dot === -1 ? unsigned : unsigned.slice(0, dot),
      frac: dot === -1 ? '' : unsigned.slice(dot + 1),
    };
  };
  const pa = partsOf(a.value);
  const pb = partsOf(b.value);
  const scale = Math.max(pa.frac.length, pb.frac.length);
  const scaled = (parts: { negative: boolean; int: string; frac: string }): bigint =>
    BigInt(`${parts.negative ? '-' : ''}${parts.int}${parts.frac.padEnd(scale, '0')}`);
  const sum = scaled(pa) + scaled(pb);
  let rendered = sum.toString();
  let negative = false;
  if (rendered.startsWith('-')) {
    negative = true;
    rendered = rendered.slice(1);
  }
  if (rendered.length <= scale) {
    rendered = rendered.padStart(scale + 1, '0');
  }
  const intPart = scale === 0 ? rendered : rendered.slice(0, rendered.length - scale);
  const fracPart = scale === 0 ? undefined : rendered.slice(rendered.length - scale);
  return canonicalizeParts(negative, intPart, fracPart);
};
