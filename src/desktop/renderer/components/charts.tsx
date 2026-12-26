/**
 * Lightweight local chart components: CSS bars, no chart dependency, no remote
 * assets. Missing days render as gaps, unavailable values as hatched columns and
 * a measured zero as a visible zero — never the same shape. Each chart carries a
 * text/table equivalent for screen readers and copy-paste.
 */

import type { ReactElement } from 'react';
import type { DailyPoint } from '../../shared/overview.ts';
import type { BarRow } from '../../shared/overview.ts';
import { compactCountField, formatCompactCount, formatCount } from '../../shared/common.ts';
import { formatDayTick, lineChartTickIndexes } from '../../shared/chart-axis.ts';
import { EmptyState } from './primitives.tsx';
import type { FieldText } from '../../shared/common.ts';

const barTitle = (point: DailyPoint): string => {
  if (!point.hasObservation) return `${point.day}: no observation`;
  const tokens = compactCountField(point.total);
  if (tokens.state !== 'known') return `${point.day}: tokens ${tokens.text}`;
  const exact = tokens.title === undefined || tokens.title === tokens.text ? '' : ` (${tokens.title})`;
  return `${point.day}: ${tokens.text} tokens${exact}`;
};

const pointState = (point: DailyPoint): 'known' | 'unavailable' | 'no-data' => {
  if (point.total.state === 'known') return 'known';
  return point.hasObservation ? 'unavailable' : 'no-data';
};

export const DayBarChart = ({
  points,
  knownMax,
  title,
  unitNote = 'tokens',
}: {
  points: readonly DailyPoint[];
  knownMax: number;
  title: string;
  unitNote?: string;
}): ReactElement => {
  const observed = points.filter((point) => point.hasObservation);
  if (observed.length === 0) {
    return (
      <EmptyState title="No daily rows in this range">
        Every day in the selected range is a gap: no local observation was recorded. Missing days are never drawn as zero.
      </EmptyState>
    );
  }

  const labelDays = points.length <= 45;
  const knownCount = observed.filter((point) => point.total.state === 'known').length;

  return (
    <div className="chart">
      <div className="chart-bars" role="img" aria-label={`${title}. ${observed.length} of ${points.length} days have observations, ${knownCount} have a known total.`}>
        {points.map((point) => {
          const state = pointState(point);
          const ratio = point.total.state === 'known' && knownMax > 0 ? point.total.value / knownMax : 0;
          return (
            <div key={point.day} className="bar-col" data-state={state} title={barTitle(point)}>
              <div className="bar-track">
                <div
                  className="bar-fill"
                  style={{ height: point.total.state === 'known' ? `${Math.max(ratio * 100, ratio > 0 ? 2 : 0)}%` : undefined }}
                />
              </div>
              {labelDays ? <span className="bar-x">{point.day.slice(5)}</span> : null}
            </div>
          );
        })}
      </div>
      <div className="chart-legend">
        <span className="legend-item" data-state="known">
          measured ({unitNote})
        </span>
        <span className="legend-item" data-state="unavailable">
          observed, total {`not known`}
        </span>
        <span className="legend-item" data-state="no-data">
          no observation (gap)
        </span>
      </div>
      <details className="chart-table">
        <summary>Table view</summary>
        <table>
          <caption>{title} — table equivalent</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col" className="num">
                Total
              </th>
              <th scope="col" className="num">
                Input
              </th>
              <th scope="col" className="num">
                Output
              </th>
            </tr>
          </thead>
          <tbody>
            {points.map((point) => {
              const total = compactCountField(point.total);
              const input = compactCountField(point.input);
              const output = compactCountField(point.output);
              return (
                <tr key={point.day} data-state={pointState(point)}>
                  <th scope="row">{point.day}</th>
                  <td className="num" title={point.hasObservation ? total.title : undefined}>
                    {point.hasObservation ? total.text : 'no observation'}
                  </td>
                  <td className="num" title={point.hasObservation ? input.title : undefined}>
                    {point.hasObservation ? input.text : 'no observation'}
                  </td>
                  <td className="num" title={point.hasObservation ? output.title : undefined}>
                    {point.hasObservation ? output.text : 'no observation'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </details>
    </div>
  );
};

export const HBarList = ({
  items,
  emptyTitle,
  emptyBody,
  unitNote = 'tokens',
}: {
  items: readonly BarRow[];
  emptyTitle: string;
  emptyBody?: string;
  unitNote?: string;
}): ReactElement => {
  if (items.length === 0) {
    return <EmptyState title={emptyTitle}>{emptyBody}</EmptyState>;
  }
  const max = items.reduce((widest, item) => (item.value.state === 'known' ? Math.max(widest, item.value.value) : widest), 0);
  return (
    <ul className="hbars">
      {items.map((item) => {
        const known = item.value.state === 'known';
        const width = known && max > 0 ? Math.max((item.value.value / max) * 100, item.value.value > 0 ? 2 : 0) : 0;
        return (
          <li key={item.key} className="hbar" data-state={known ? 'known' : item.value.state}>
            <span className="hbar-label" title={item.agents.length > 0 ? item.agents.join(', ') : item.label}>
              {item.label}
            </span>
            <span className="hbar-track">
              <span className="hbar-fill" style={{ width: `${width}%` }} />
            </span>
            <span className="hbar-value" title={`${unitNote}: ${item.tokens.title ?? item.tokens.text}`}>
              {item.tokens.text}
            </span>
            <span className="hbar-share">{item.share.text}</span>
          </li>
        );
      })}
    </ul>
  );
};

export const FieldCell = ({ field }: { field: FieldText }): ReactElement => (
  <span className="field" data-state={field.state} data-tone={field.state === 'known' ? 'ok' : field.state === 'no_data' || field.state === 'unavailable' ? 'unavailable' : 'neutral'}>
    {field.text}
  </span>
);

export const CountText = ({ field, singular, plural }: { field: FieldText; singular: string; plural: string }): ReactElement => (
  <span>
    {field.state === 'known' ? `${field.text} ${field.text === '1' ? singular : plural}` : field.text}
  </span>
);

export const tokensCell = (value: number | undefined): ReactElement =>
  value === undefined ? <span className="field" data-state="not_provided">not provided</span> : <span className="num">{formatCount(value)}</span>;


export const DayLineChart = ({
  points,
  knownMax,
  title,
}: {
  points: readonly DailyPoint[];
  knownMax: number;
  title: string;
}): ReactElement => {
  const width = 720;
  const height = 235;
  const left = 58;
  const right = 14;
  const top = 16;
  const bottom = 34;
  const innerWidth = width - left - right;
  const innerHeight = height - top - bottom;
  const tickIndexes = lineChartTickIndexes(points.length);
  const firstYear = points[0]?.day.slice(0, 4);
  const lastYear = points[points.length - 1]?.day.slice(0, 4);
  const includeYearInTicks = firstYear !== undefined && lastYear !== undefined && firstYear !== lastYear;
  const known = points.filter((point) => point.total.state === 'known');
  if (known.length === 0) {
    return <EmptyState title="No measured daily totals">No known local token totals were recorded for this range.</EmptyState>;
  }

  const x = (index: number): number =>
    left + (points.length <= 1 ? innerWidth / 2 : (index / (points.length - 1)) * innerWidth);
  const y = (value: number): number =>
    top + innerHeight - (knownMax <= 0 ? 0 : Math.min(1, value / knownMax) * innerHeight);

  const segments: Array<Array<{
    x: number;
    y: number;
    day: string;
    value: number;
    input: DailyPoint['input'];
    output: DailyPoint['output'];
  }>> = [];
  let current: Array<{
    x: number;
    y: number;
    day: string;
    value: number;
    input: DailyPoint['input'];
    output: DailyPoint['output'];
  }> = [];
  points.forEach((point, index) => {
    if (point.total.state !== 'known') {
      if (current.length > 0) segments.push(current);
      current = [];
      return;
    }
    current.push({
      x: x(index),
      y: y(point.total.value),
      day: point.day,
      value: point.total.value,
      input: point.input,
      output: point.output,
    });
  });
  if (current.length > 0) segments.push(current);

  return (
    <div className="line-chart">
      <svg viewBox={'0 0 ' + width + ' ' + height} role="img" aria-label={title}>
        <defs>
          <linearGradient id="aiuh-line-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#4f8df7" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#4f8df7" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75, 1].map((ratio) => {
          const gy = top + innerHeight - ratio * innerHeight;
          return (
            <g key={ratio}>
              <line x1={left} y1={gy} x2={width - right} y2={gy} className="line-grid" />
              <text x={left - 7} y={gy + 3} textAnchor="end" className="line-y">
                {formatCompactCount(knownMax * ratio)}
              </text>
            </g>
          );
        })}
        {segments.map((segment, segmentIndex) => {
          const d = segment.map((point, index) => (index === 0 ? 'M' : 'L') + ' ' + point.x + ' ' + point.y).join(' ');
          const first = segment[0];
          const last = segment[segment.length - 1];
          const area =
            segment.length < 2 || first === undefined || last === undefined
              ? ''
              : d + ' L ' + last.x + ' ' + (top + innerHeight) + ' L ' + first.x + ' ' + (top + innerHeight) + ' Z';
          return (
            <g key={segmentIndex}>
              {area.length === 0 ? null : <path d={area} fill="url(#aiuh-line-fill)" />}
              <path d={d} className="line-path" fill="none" />
              {segment.map((point) => {
                const totalText = formatCompactCount(point.value);
                const inputText = compactCountField(point.input).text;
                const outputText = compactCountField(point.output).text;
                return (
                  <circle key={point.day} cx={point.x} cy={point.y} r="5" className="line-dot" tabIndex={0}>
                    <title>{point.day + '\\nTotal: ' + totalText + '\\nInput: ' + inputText + '\\nOutput: ' + outputText}</title>
                  </circle>
                );
              })}
            </g>
          );
        })}
        {tickIndexes.map((index) => {
          const point = points[index];
          if (point === undefined) return null;
          return (
            <text key={point.day} x={x(index)} y={height - 10} textAnchor="middle" className="line-x">
              <title>{point.day}</title>
              {formatDayTick(point.day, includeYearInTicks)}
            </text>
          );
        })}
      </svg>
    </div>
  );
};

export const DonutSummary = ({
  items,
  title,
  marker,
}: {
  items: readonly BarRow[];
  title: string;
  marker?: (item: BarRow) => ReactElement | null;
}): ReactElement => {
  const knownItems = items.filter(
    (item): item is BarRow & { value: { state: 'known'; value: number } } =>
      item.value.state === 'known' && item.value.value > 0,
  );
  const total = knownItems.reduce((sum, item) => sum + item.value.value, 0);
  if (total <= 0) return <EmptyState title="No measured usage">No known values are available for this summary.</EmptyState>;

  const palette = [
    'var(--chart-1)',
    'var(--chart-2)',
    'var(--chart-3)',
    'var(--chart-4)',
    'var(--chart-5)',
    'var(--chart-6)',
    'var(--chart-7)',
    'var(--chart-8)',
  ];
  let cursor = 0;
  const slices = knownItems.map((item, index) => {
    const share = (item.value.value / total) * 100;
    const start = cursor;
    cursor += share;
    return { item, share, start, color: palette[index % palette.length] };
  });
  const totalText = compactCountField({ state: 'known', value: total });

  return (
    <div className="donut-summary" aria-label={title}>
      <div className="donut-ring donut-ring-svg">
        <svg viewBox="0 0 140 140" role="img" aria-label={title}>
          <circle cx="70" cy="70" r="52" pathLength="100" className="donut-track" />
          <g transform="rotate(-90 70 70)">
            {slices.map(({ item, share, start, color }) => (
              <circle
                key={item.key}
                cx="70"
                cy="70"
                r="52"
                pathLength="100"
                className="donut-segment"
                stroke={color}
                strokeDasharray={share + ' ' + (100 - share)}
                strokeDashoffset={-start}
                tabIndex={0}
              >
                <title>{item.label + '\\n' + item.tokens.text + ' tokens · ' + item.share.text}</title>
              </circle>
            ))}
          </g>
        </svg>
        <div className="donut-hole">
          <strong>{totalText.text}</strong>
          <span>tokens</span>
        </div>
      </div>
      <ul className="donut-legend">
        {slices.slice(0, 8).map(({ item, color }) => (
          <li key={item.key} title={item.label + ' · ' + item.tokens.text + ' tokens'}>
            <span className="donut-swatch" style={{ background: color }} />
            {marker?.(item)}
            <span className="donut-name">{item.label}</span>
            <strong>{item.share.text}</strong>
          </li>
        ))}
        {slices.length > 8 ? <li className="donut-more">+{slices.length - 8} more models · hover chart segments</li> : null}
      </ul>
    </div>
  );
};
