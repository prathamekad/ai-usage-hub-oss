/**
 * Availability semantics.
 *
 * A metric is never "just a number". Every quantitative field in this codebase
 * has an explicit availability state so that the four fundamentally different
 * situations below can never collapse into each other:
 *
 *  - `known`          the source (or an explicit, documented derivation) produced a value.
 *                     A known value of 0 is a real, measured zero.
 *  - `unknown`        the source does not tell us, and we cannot derive it.
 *  - `not_provided`   the source's schema/format has no field for this metric at all
 *                     (e.g. an agent log that has no cache-write concept).
 *  - `not_applicable` the metric does not apply to this record
 *                     (e.g. a "model" field on a row aggregated across models).
 *
 * Invariant enforced by the types: a `Metric<T>` may only carry a `value` when
 * its state is `known`. Reports must render non-`known` states as "unknown",
 * "not provided" or "n/a" - never as 0.
 */

export type Availability = 'known' | 'unknown' | 'not_provided' | 'not_applicable';

export interface KnownMetric<T> {
  readonly state: 'known';
  readonly value: T;
}

export interface NonKnownMetric {
  readonly state: 'unknown' | 'not_provided' | 'not_applicable';
  readonly value?: undefined;
}

export type Metric<T> = KnownMetric<T> | NonKnownMetric;

export const known = <T>(value: T): Metric<T> => ({ state: 'known', value });

export const unknown = <T>(): Metric<T> => ({ state: 'unknown' });

export const notProvided = <T>(): Metric<T> => ({ state: 'not_provided' });

export const notApplicable = <T>(): Metric<T> => ({ state: 'not_applicable' });

export const isKnown = <T>(metric: Metric<T>): metric is KnownMetric<T> => metric.state === 'known';

/** The known value, or `undefined` for every non-`known` state. */
export const valueOf = <T>(metric: Metric<T>): T | undefined => (metric.state === 'known' ? metric.value : undefined);

/**
 * Fold a metric into a single number while keeping "unknown" distinguishable
 * from zero: callers get `undefined` for non-known states instead of 0.
 */
export const numberOrUndefined = (metric: Metric<number>): number | undefined => valueOf(metric);

/**
 * Availability states ordered by how much they should dominate a combined
 * metric. `unknown` (we know the dimension exists but have no value) is more
 * informative than `not_provided` (the source has no such concept), which in
 * turn beats `not_applicable`. When several non-known states meet, the most
 * informative one is reported - and a number is never produced.
 */
const NON_KNOWN_PRECEDENCE: readonly NonKnownMetric['state'][] = ['unknown', 'not_provided', 'not_applicable'];

export const mergeAvailability = (states: readonly Availability[]): Availability => {
  if (states.every((state) => state === 'known')) return 'known';
  return NON_KNOWN_PRECEDENCE.find((state) => states.includes(state)) ?? 'unknown';
};

/**
 * Combines two metrics with a binary operation. The result is known only when
 * both inputs are known; otherwise the most informative non-known state is
 * preserved so that `unknown` does not silently degrade into `not_provided`.
 */
export const combine = <A, B, R>(
  left: Metric<A>,
  right: Metric<B>,
  op: (a: A, b: B) => R,
): Metric<R> => {
  if (left.state === 'known' && right.state === 'known') {
    return known(op(left.value, right.value));
  }
  return { state: mergeAvailability([left.state, right.state]) } as Metric<R>;
};

/** Sum a metric of numbers, preserving availability semantics. */
export const sumMetrics = (metrics: readonly Metric<number>[]): Metric<number> => {
  if (metrics.length === 0) return notProvided<number>();
  let total = 0;
  for (const metric of metrics) {
    if (metric.state !== 'known') {
      return { state: mergeAvailability(metrics.map((entry) => entry.state)) } as Metric<number>;
    }
    total += metric.value;
  }
  return known(total);
};

/** Human-facing rendering used by CLI diagnostics and future UI layers. */
export const describeMetric = <T>(metric: Metric<T>): string => {
  switch (metric.state) {
    case 'known':
      return String(metric.value);
    case 'unknown':
      return 'unknown';
    case 'not_provided':
      return 'not provided';
    case 'not_applicable':
      return 'n/a';
  }
};
