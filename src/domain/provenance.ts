/**
 * Provenance and confidence vocabulary.
 *
 * The core invariant of this module: **an estimate must never look
 * authoritative**. Every derived value records where it came from, and reports
 * are expected to surface the provenance next to the number.
 *
 * Provenance ladder (most authoritative first):
 *  - `provider_billed`      the provider's own invoice/billing records (money actually owed).
 *  - `provider_reported`    values the provider's own API reports (usage endpoints, quotas, balances).
 *  - `exact_local`          values recorded locally by the producing tool itself
 *                           (e.g. Hermes' own session token counters and recorded costs).
 *  - `reconstructed_local`  values derived locally from source evidence by parsing/aggregating
 *                           (e.g. ccusage aggregating per-day totals out of CLI logs),
 *                           and documented single-step inferences such as "agent claude => anthropic".
 *  - `estimated`            values computed from a model: pricing tables, heuristics, projections.
 *  - `unknown`              no defensible origin.
 *
 * Examples that must stay distinct:
 *  - a provider-reported account balance (provider_reported) vs. locally reconstructed
 *    spend (reconstructed_local / estimated);
 *  - a recorded Grok cost from local accounting (exact_local) vs. our API-equivalent
 *    price calculation (estimated);
 *  - a subscription allowance (provider_reported quota) vs. tokens consumed (local usage).
 */

export type Provenance =
  | 'provider_billed'
  | 'provider_reported'
  | 'exact_local'
  | 'reconstructed_local'
  | 'estimated'
  | 'unknown';

export type Confidence = 'high' | 'medium' | 'low' | 'unknown';

export const PROVENANCE_RANK: Record<Provenance, number> = {
  provider_billed: 0,
  provider_reported: 1,
  exact_local: 2,
  reconstructed_local: 3,
  estimated: 4,
  unknown: 5,
};

export const CONFIDENCE_RANK: Record<Confidence, number> = {
  high: 0,
  medium: 1,
  low: 2,
  unknown: 3,
};

export interface Attributed<T> {
  readonly value: T;
  readonly provenance: Provenance;
  readonly confidence: Confidence;
}

export const attributed = <T>(value: T, provenance: Provenance, confidence: Confidence): Attributed<T> => ({
  value,
  provenance,
  confidence,
});

/** True when `candidate` is at least as authoritative as `baseline`. */
export const atLeastAsAuthoritative = (candidate: Provenance, baseline: Provenance): boolean =>
  PROVENANCE_RANK[candidate] <= PROVENANCE_RANK[baseline];

export const describeProvenance = (provenance: Provenance): string => {
  switch (provenance) {
    case 'provider_billed':
      return 'provider-billed';
    case 'provider_reported':
      return 'provider-reported';
    case 'exact_local':
      return 'exact local record';
    case 'reconstructed_local':
      return 'reconstructed from local data';
    case 'estimated':
      return 'estimated';
    case 'unknown':
      return 'unknown origin';
  }
};
