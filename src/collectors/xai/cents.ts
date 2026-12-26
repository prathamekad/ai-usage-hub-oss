/**
 * Lossless parser for xAI Management monetary string integers.
 *
 * Prepaid `total.val` and invoice `total` are documented as USD cents in
 * base-10 integer strings such as `"0"`, `"-1000"`, `"22500"`. Values are
 * stored exactly as returned: the sign is never inverted, cents are never
 * converted to dollars, and unsafe integers never become JS Numbers.
 */

export type SignedCentParse =
  | { readonly status: 'ok'; readonly value: number }
  | { readonly status: 'omitted' }
  | { readonly status: 'invalid'; readonly message: string };

const SIGNED_INTEGER = /^-?(0|[1-9][0-9]*)$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Parse a documented integer-cent string. Rejects decimals, exponents,
 * whitespace, leading zeros (except `"0"`), unary plus, and values outside
 * the JS safe-integer range. Does not round, clamp, or coerce.
 */
export const parseSignedCentString = (value: unknown): SignedCentParse => {
  if (value === undefined || value === null) return { status: 'omitted' };
  if (typeof value !== 'string') {
    return { status: 'invalid', message: 'cent amount was not a string integer' };
  }
  if (!SIGNED_INTEGER.test(value)) {
    return { status: 'invalid', message: 'cent amount was not a base-10 integer string' };
  }
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    return { status: 'invalid', message: 'cent amount was not a base-10 integer string' };
  }
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER) || parsed < BigInt(Number.MIN_SAFE_INTEGER)) {
    return { status: 'invalid', message: 'cent amount is outside the safe integer range' };
  }
  return { status: 'ok', value: Number(parsed) };
};

/**
 * Accept either a documented string (`"22500"`) or the prepaid money object
 * `{ val: "-1000" }`. Unknown extra fields on the object are ignored.
 */
export const parseUsdCentAmount = (value: unknown): SignedCentParse => {
  if (value === undefined || value === null) return { status: 'omitted' };
  if (typeof value === 'string') return parseSignedCentString(value);
  if (isRecord(value)) {
    if (!Object.prototype.hasOwnProperty.call(value, 'val')) {
      return { status: 'invalid', message: 'cent amount object had no val' };
    }
    return parseSignedCentString(value['val']);
  }
  return { status: 'invalid', message: 'cent amount was not a string integer' };
};
