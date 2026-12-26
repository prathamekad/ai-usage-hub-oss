/**
 * Shared mapping helpers for grouped provider-usage pages.
 *
 * Grouped identity fields (model, service tier) must be present as non-empty
 * strings after the requested grouping. Missing/wrong-type values fail closed
 * for that result. Duplicate identities within one page are not aggregated.
 */

import type { Metric } from '../../domain/availability.ts';
import { known, notProvided } from '../../domain/availability.ts';
import { parseNonNegativeSafeInteger } from '../../domain/integers.ts';
import { providerUsageNaturalKey } from '../../domain/records.ts';
import type { ProviderUsageRecord } from '../../domain/records.ts';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export type OptionalInteger =
  | { readonly kind: 'known'; readonly value: number }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' };

export const readOptionalNonNegativeInteger = (value: unknown, field: string): OptionalInteger => {
  if (value === undefined || value === null) return { kind: 'missing' };
  const parsed = parseNonNegativeSafeInteger(value, field);
  return parsed.ok ? { kind: 'known', value: parsed.value } : { kind: 'invalid' };
};

export const metricFromOptionalInteger = (value: OptionalInteger): Metric<number> =>
  value.kind === 'known' ? known(value.value) : notProvided<number>();

export type GroupedLabel = { readonly ok: true; readonly metric: Metric<string> } | { readonly ok: false };

/** Grouped dimensions must be non-empty strings; null/missing/wrong type fail closed. */
export const readGroupedLabel = (value: unknown): GroupedLabel => {
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  if (trimmed.length === 0) return { ok: false };
  return { ok: true, metric: known(trimmed) };
};

export const dropDuplicateIdentities = (
  records: readonly ProviderUsageRecord[],
): { readonly records: ProviderUsageRecord[]; readonly duplicateCount: number } => {
  const seen = new Set<string>();
  const unique: ProviderUsageRecord[] = [];
  let duplicateCount = 0;
  for (const record of records) {
    const key = providerUsageNaturalKey(record);
    if (seen.has(key)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(key);
    unique.push(record);
  }
  return { records: unique, duplicateCount };
};
