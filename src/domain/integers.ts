/**
 * Non-negative safe-integer arithmetic for provider counters.
 *
 * Provider usage/request counters are JSON integers. Known values must be
 * `Number.isSafeInteger` and >= 0. Fractional, negative, non-finite, or
 * wrong-type values are rejected; they are never coerced from strings.
 */

export type SafeIntegerResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly message: string };

export const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export const parseNonNegativeSafeInteger = (value: unknown, field: string): SafeIntegerResult => {
  if (typeof value !== 'number') {
    return { ok: false, message: `${field} was not a JSON number` };
  }
  if (!Number.isSafeInteger(value)) {
    return { ok: false, message: `${field} was not a safe integer` };
  }
  if (value < 0) {
    return { ok: false, message: `${field} was negative` };
  }
  return { ok: true, value };
};

export const addNonNegativeSafeIntegers = (left: number, right: number): SafeIntegerResult => {
  if (!isNonNegativeSafeInteger(left) || !isNonNegativeSafeInteger(right)) {
    return { ok: false, message: 'checked addition requires non-negative safe integers' };
  }
  const sum = left + right;
  if (!Number.isSafeInteger(sum) || sum < 0) {
    return { ok: false, message: 'checked addition overflowed the safe integer range' };
  }
  return { ok: true, value: sum };
};

export const assertNonNegativeSafeInteger = (value: number, field: string): number => {
  const parsed = parseNonNegativeSafeInteger(value, field);
  if (!parsed.ok) {
    throw new Error(`Unsafe provider-usage integer in ${field}`);
  }
  return parsed.value;
};
