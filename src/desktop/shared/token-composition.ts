/**
 * Presentation-only token composition.
 *
 * Uses already-aggregated availability metrics. A missing component is omitted,
 * never drawn as zero. A complete part-to-whole is claimed only when the shown
 * components reconstruct the reported total.
 */

import type { Metric } from '../../domain/availability.ts';
import { known, sumMetrics } from '../../domain/availability.ts';
import { compactCountField } from './common.ts';

export type CompositionPartId = 'input' | 'output' | 'cache_read';

export interface CompositionPart {
  readonly id: CompositionPartId;
  readonly label: string;
  readonly value: number;
  readonly text: string;
  /** Share of the shown components, not of an unreconstructed total. */
  readonly shareOfShown: number;
}

export type TokenComposition =
  | {
      readonly state: 'complete' | 'partial';
      readonly parts: readonly CompositionPart[];
      readonly note: string;
    }
  | {
      readonly state: 'unavailable';
      readonly reason: string;
    };

export interface CompositionMetrics {
  readonly input: Metric<number>;
  readonly output: Metric<number>;
  readonly cacheRead: Metric<number>;
  readonly total: Metric<number>;
}

const part = (id: CompositionPartId, label: string, value: number, shown: number): CompositionPart => ({
  id,
  label,
  value,
  text: compactCountField(known(value)).text,
  shareOfShown: shown <= 0 ? 0 : value / shown,
});

export const composeTokenParts = (metrics: CompositionMetrics): TokenComposition => {
  if (metrics.input.state !== 'known' || metrics.output.state !== 'known') {
    return { state: 'unavailable', reason: 'Input and output are not both known, so a composition is not shown.' };
  }

  const values: { id: CompositionPartId; label: string; value: number }[] = [
    { id: 'input', label: 'Fresh input', value: metrics.input.value },
    { id: 'output', label: 'Output', value: metrics.output.value },
  ];
  const cacheKnown = metrics.cacheRead.state === 'known';
  const cacheAbsent = metrics.cacheRead.state === 'not_provided' || metrics.cacheRead.state === 'not_applicable';
  if (cacheKnown) {
    values.push({ id: 'cache_read', label: 'Cache read', value: metrics.cacheRead.value });
  }

  const shown = values.reduce((sum, entry) => sum + entry.value, 0);
  if (shown <= 0) {
    return { state: 'unavailable', reason: 'No positive known token components are available to compare.' };
  }

  const reconstructs = metrics.total.state === 'known' && metrics.total.value === shown && (cacheKnown || cacheAbsent);
  const note = reconstructs
    ? 'These known components reconstruct the reported total.'
    : cacheKnown
      ? 'Relative known components only. They are not claimed to equal the reported total.'
      : 'Cache-read is omitted because it is unavailable. Missing values are not shown as zero.';

  return {
    state: reconstructs ? 'complete' : 'partial',
    parts: values.map((entry) => part(entry.id, entry.label, entry.value, shown)),
    note,
  };
};

export const composeAgentTokenParts = (
  rows: readonly { readonly tokens: CompositionMetrics }[],
): TokenComposition =>
  composeTokenParts({
    input: sumMetrics(rows.map((row) => row.tokens.input)),
    output: sumMetrics(rows.map((row) => row.tokens.output)),
    cacheRead: sumMetrics(rows.map((row) => row.tokens.cacheRead)),
    total: sumMetrics(rows.map((row) => row.tokens.total)),
  });
