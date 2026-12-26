/**
 * Pure comparison logic for the ccusage reconciliation CLI.
 *
 * Kept out of `verify-ccusage.ts` on purpose: the CLI module runs `main()` on
 * import, so its decision logic must live in a unit-testable module.
 *
 * Verdict rules (fail-closed):
 *  - a source that is not the comparable ccusage source is `not_comparable`;
 *  - any stored record with an unknown total makes the set non-comparable and
 *    is never counted as zero - the verdict is `unknown_totals`, which callers
 *    must treat as a failure rather than an exact match;
 *  - only when every stored total is known is an exact equality claim made
 *    (`match` / `mismatch`).
 */

export type TotalVerdict = 'match' | 'mismatch' | 'unknown_totals' | 'not_comparable';

export interface TotalComparison {
  readonly verdict: TotalVerdict;
  /** Short label for CLI output. */
  readonly label: 'OK' | 'MISMATCH' | 'UNKNOWN' | 'NOT COMPARABLE';
  /** True when this comparison must fail the verification run. */
  readonly failure: boolean;
  readonly detail?: string;
}

export interface StoredTotalInput {
  /** True when the stored observations come from the comparable ccusage source. */
  readonly comparable: boolean;
  readonly ccusageTotal: number;
  readonly storedTotal: number;
  /** Number of stored records whose total is not `known`. */
  readonly unknownTotals: number;
}

export const compareStoredTotals = (input: StoredTotalInput): TotalComparison => {
  if (!input.comparable) {
    return { verdict: 'not_comparable', label: 'NOT COMPARABLE', failure: false };
  }
  if (input.unknownTotals > 0) {
    return {
      verdict: 'unknown_totals',
      label: 'UNKNOWN',
      failure: true,
      detail: `${input.unknownTotals} stored record(s) have an unknown total; treating unknown as zero is not a valid comparison`,
    };
  }
  if (input.storedTotal === input.ccusageTotal) {
    return { verdict: 'match', label: 'OK', failure: false };
  }
  return {
    verdict: 'mismatch',
    label: 'MISMATCH',
    failure: true,
    detail: `stored ${input.storedTotal} != ccusage ${input.ccusageTotal}`,
  };
};
