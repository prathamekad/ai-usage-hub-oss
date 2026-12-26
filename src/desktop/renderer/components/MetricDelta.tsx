import type { ReactElement } from 'react';
import type { HeadlineDelta } from '../../shared/overview-deltas.ts';

export const MetricDelta = ({
  delta,
  period,
}: {
  readonly delta: HeadlineDelta;
  readonly period: string;
}): ReactElement => (
  <div className="metric-delta-line" title={delta.title}>
    <span className="metric-delta" data-tone={delta.tone}>{delta.label}</span>
    {delta.label === 'History unavailable' || delta.label === 'No prior comparison'
      ? null
      : <span className="metric-delta-period">vs {period}</span>}
  </div>
);
