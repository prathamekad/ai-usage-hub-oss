/**
 * Cost semantics.
 *
 * Two kinds of money exist in this system and they are never merged into one
 * field:
 *
 *  - `actual`    money the provider actually charged / recorded for this usage
 *                (provider invoices, or a locally recorded charge).
 *  - `estimated` API-equivalent price: what the same tokens would cost at list
 *                prices, or a local estimate recorded by the producing tool.
 *
 * A `CostValue` may carry an `amount` whose state is anything but `known` -
 * e.g. ccusage reports `0` for a model it has no price for and flags
 * `missingPricing`. That is "unknown cost", not "free", so the amount is stored
 * as `unknown` and the record keeps the reason.
 */

import type { Metric } from './availability.ts';
import { known, mergeAvailability, unknown } from './availability.ts';
import type { Confidence, Provenance } from './provenance.ts';

export type CostKind = 'actual' | 'estimated';

/**
 * Kiro's settlement unit. It has no USD rate: amounts in this currency are
 * aggregated on their own and never converted or added to USD totals.
 */
export const CREDITS_CURRENCY = 'CREDITS';

export interface CostValue {
  readonly kind: CostKind;
  readonly amount: Metric<number>;
  /** ISO 4217 currency code, or `CREDITS` for Kiro credits. Never converted at ingestion. */
  readonly currency: string;
  readonly provenance: Provenance;
  readonly confidence: Confidence;
  /** Machine-readable explanation for non-known amounts (e.g. 'missing_pricing'). */
  readonly note?: string;
}

export const money = (
  kind: CostKind,
  amount: Metric<number>,
  provenance: Provenance,
  confidence: Confidence,
  options: { currency?: string; note?: string } = {},
): CostValue => ({
  kind,
  amount,
  currency: options.currency ?? 'USD',
  provenance,
  confidence,
  ...(options.note === undefined ? {} : { note: options.note }),
});

export const usd = (
  kind: CostKind,
  amount: number,
  provenance: Provenance,
  confidence: Confidence,
  note?: string,
): CostValue => money(kind, known(amount), provenance, confidence, note === undefined ? {} : { note });

/** A cost the source explicitly could not price (ccusage `missingPricing`). */
export const unpricedUsd = (kind: CostKind, provenance: Provenance, note: string): CostValue =>
  money(kind, unknown<number>(), provenance, 'unknown', { note });

const sumKnown = (values: readonly CostValue[]): { amount: Metric<number>; notes: string[] } => {
  if (values.length === 0) return { amount: known(0), notes: [] };
  const nonKnown = values.filter((value) => value.amount.state !== 'known');
  if (nonKnown.length > 0) {
    return {
      amount: { state: mergeAvailability(values.map((value) => value.amount.state)) } as Metric<number>,
      notes: nonKnown.map((value) => value.note ?? `${value.kind} cost unavailable`),
    };
  }
  return {
    amount: known(values.reduce((total, value) => total + (value.amount.state === 'known' ? value.amount.value : 0), 0)),
    notes: [],
  };
};

/**
 * Adds cost values of the same kind. The sum is known only when every addend is
 * known - a partially priced aggregate stays "unknown" and carries the reasons,
 * so a day containing an unpriced model never renders as a smaller-but-confident total.
 */
export const sumCosts = (kind: CostKind, currency: string, values: readonly CostValue[]): CostValue => {
  const { amount, notes } = sumKnown(values);
  const provenance: Provenance = values.length === 0 ? 'exact_local' : worstProvenance(values);
  const confidence: Confidence = values.length === 0 ? 'high' : worstConfidence(values);
  return money(kind, amount, provenance, confidence, {
    currency,
    ...(notes.length > 0 ? { note: `incomplete: ${notes.join('; ')}` } : {}),
  });
};

const PROVENANCE_ORDER: Provenance[] = [
  'provider_billed',
  'provider_reported',
  'exact_local',
  'reconstructed_local',
  'estimated',
  'unknown',
];

const worstProvenance = (values: readonly CostValue[]): Provenance => {
  let worst: Provenance = 'provider_billed';
  for (const value of values) {
    if (PROVENANCE_ORDER.indexOf(value.provenance) > PROVENANCE_ORDER.indexOf(worst)) {
      worst = value.provenance;
    }
  }
  return worst;
};

const CONFIDENCE_ORDER: Confidence[] = ['high', 'medium', 'low', 'unknown'];

const worstConfidence = (values: readonly CostValue[]): Confidence => {
  let worst: Confidence = 'high';
  for (const value of values) {
    if (CONFIDENCE_ORDER.indexOf(value.confidence) > CONFIDENCE_ORDER.indexOf(worst)) {
      worst = value.confidence;
    }
  }
  return worst;
};
