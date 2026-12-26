import type { ReactElement } from 'react';
import type { DailyPoint } from '../../shared/overview.ts';
import { compactCountField, formatCompactCount } from '../../shared/common.ts';
import {
  formatDayTick,
  lineChartTickIndexes,
  overviewUsageChartMode,
  rollingKnownAverage,
} from '../../shared/chart-axis.ts';
import { EmptyState } from './primitives.tsx';

const dailyTitle = (point: DailyPoint): string => {
  if (!point.hasObservation) return point.day + '\nNo observation';
  if (point.total.state !== 'known') return point.day + '\nObserved · total unavailable';
  return [
    point.day,
    'Total: ' + formatCompactCount(point.total.value),
    'Input: ' + compactCountField(point.input).text,
    'Output: ' + compactCountField(point.output).text,
  ].join('\n');
};

const knownDailyValues = (points: readonly DailyPoint[]): readonly (number | undefined)[] =>
  points.map((point) => (point.total.state === 'known' ? point.total.value : undefined));

const observedCount = (points: readonly DailyPoint[]): number =>
  points.filter((point) => point.hasObservation).length;

const monthName = (day: string): string => {
  const month = Number(day.slice(5, 7));
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return names[month - 1] ?? day.slice(5, 7);
};

const weekdayIndex = (day: string): number => {
  const [year, month, date] = day.split('-').map(Number);
  if (year === undefined || month === undefined || date === undefined) return 0;
  return (new Date(Date.UTC(year, month - 1, date)).getUTCDay() + 6) % 7;
};

interface ChartProps {
  readonly points: readonly DailyPoint[];
  readonly knownMax: number;
  readonly title: string;
}

const DailyBars = ({
  points,
  knownMax,
  title,
  showAverage,
}: ChartProps & { readonly showAverage: boolean }): ReactElement => {
  if (observedCount(points) === 0) {
    return <EmptyState title="No daily usage in this range">No local observations were recorded.</EmptyState>;
  }

  const width = 720;
  const height = 235;
  const left = 58;
  const right = 14;
  const top = 16;
  const bottom = 38;
  const innerWidth = width - left - right;
  const innerHeight = height - top - bottom;
  const baseline = top + innerHeight;
  const slot = innerWidth / Math.max(points.length, 1);
  const barWidth = Math.max(4, Math.min(38, slot * 0.58));
  const centerX = (index: number): number => left + slot * (index + 0.5);
  const y = (value: number): number =>
    top + innerHeight - (knownMax <= 0 ? 0 : Math.min(1, value / knownMax) * innerHeight);
  const ticks = lineChartTickIndexes(points.length);
  const firstYear = points[0]?.day.slice(0, 4);
  const lastYear = points[points.length - 1]?.day.slice(0, 4);
  const includeYear = firstYear !== undefined && lastYear !== undefined && firstYear !== lastYear;
  const averages = showAverage ? rollingKnownAverage(knownDailyValues(points), 7) : [];
  const averageSegments: Array<Array<{ x: number; y: number; day: string; value: number }>> = [];
  let segment: Array<{ x: number; y: number; day: string; value: number }> = [];

  averages.forEach((value, index) => {
    const point = points[index];
    if (value === undefined || point === undefined) {
      if (segment.length > 0) averageSegments.push(segment);
      segment = [];
      return;
    }
    segment.push({ x: centerX(index), y: y(value), day: point.day, value });
  });
  if (segment.length > 0) averageSegments.push(segment);

  return (
    <div className="overview-usage-bars">
      <svg viewBox={'0 0 ' + width + ' ' + height} role="img" aria-label={title}>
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
        {points.map((point, index) => {
          const x = centerX(index);
          if (point.total.state === 'known') {
            const rawHeight = baseline - y(point.total.value);
            const rectHeight = point.total.value === 0 ? 2 : Math.max(2, rawHeight);
            return (
              <rect
                key={point.day}
                x={x - barWidth / 2}
                y={baseline - rectHeight}
                width={barWidth}
                height={rectHeight}
                rx="6"
                className="overview-usage-bar"
                data-zero={point.total.value === 0 ? 'true' : 'false'}
                tabIndex={0}
              >
                <title>{dailyTitle(point)}</title>
              </rect>
            );
          }
          return (
            <g key={point.day} className={point.hasObservation ? 'overview-usage-unavailable' : 'overview-usage-gap'}>
              <rect x={x - barWidth / 2} y={baseline - 12} width={barWidth} height="12" rx="2" tabIndex={0}>
                <title>{dailyTitle(point)}</title>
              </rect>
            </g>
          );
        })}

        {averageSegments.map((pointsInSegment, segmentIndex) => {
          const d = pointsInSegment
            .map((point, index) => (index === 0 ? 'M' : 'L') + ' ' + point.x + ' ' + point.y)
            .join(' ');
          return (
            <g key={segmentIndex}>
              <path d={d} className="overview-average-line" fill="none" />
              {pointsInSegment.map((point) => (
                <circle
                  key={point.day}
                  cx={point.x}
                  cy={point.y}
                  r="3"
                  className="overview-average-dot"
                  tabIndex={0}
                >
                  <title>{point.day + '\n7-day average: ' + formatCompactCount(point.value)}</title>
                </circle>
              ))}
            </g>
          );
        })}
        {ticks.map((index) => {
          const point = points[index];
          if (point === undefined) return null;
          return (
            <text key={point.day} x={centerX(index)} y={height - 10} textAnchor="middle" className="line-x">
              <title>{point.day}</title>
              {formatDayTick(point.day, includeYear)}
            </text>
          );
        })}
      </svg>
      <div className="overview-chart-legend" aria-hidden="true">
        <span><i className="legend-bar" />Daily tokens</span>
        {showAverage ? <span><i className="legend-average" />7-day average</span> : null}
        <span><i className="legend-gap" />No observation</span>
      </div>
    </div>
  );
};

const Heatmap = ({ points, knownMax, title }: ChartProps): ReactElement => {
  if (points.length === 0 || observedCount(points) === 0) {
    return <EmptyState title="No daily usage in this range">No local observations were recorded.</EmptyState>;
  }

  const firstOffset = weekdayIndex(points[0]?.day ?? '');
  const weeks = Math.ceil((firstOffset + points.length) / 7);
  const monthLabels = new Map<number, string>();
  points.forEach((point, index) => {
    if (index === 0 || point.day.slice(0, 7) !== points[index - 1]?.day.slice(0, 7)) {
      monthLabels.set(Math.floor((firstOffset + index) / 7), monthName(point.day));
    }
  });

  return (
    <div className="usage-heatmap" role="img" aria-label={title}>
      <div
        className="usage-heatmap-months"
        style={{ gridTemplateColumns: 'repeat(' + weeks + ', minmax(20px, 1fr))' }}
        aria-hidden="true"
      >
        {[...monthLabels.entries()].map(([week, label]) => (
          <span key={week} style={{ gridColumn: week + 1 }}>{label}</span>
        ))}
      </div>
      <div className="usage-heatmap-body">
        <div className="usage-heatmap-weekdays" aria-hidden="true">
          {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day) => <span key={day}>{day}</span>)}
        </div>
        <div
          className="usage-heatmap-grid"
          style={{
            gridTemplateColumns: 'repeat(' + weeks + ', minmax(20px, 1fr))',
            minWidth: Math.max(weeks * 24, 320) + 'px',
          }}
        >
          {points.map((point, index) => {
            const offset = firstOffset + index;
            const week = Math.floor(offset / 7);
            const weekday = offset % 7;
            const state = point.total.state === 'known'
              ? 'known'
              : point.hasObservation ? 'unavailable' : 'no-data';
            const ratio = point.total.state === 'known' && knownMax > 0 ? point.total.value / knownMax : 0;
            const level = point.total.state === 'known'
              ? point.total.value === 0 ? 0 : Math.max(1, Math.min(5, Math.ceil(ratio * 5)))
              : 0;
            return (
              <span
                key={point.day}
                className="usage-heatmap-cell"
                data-state={state}
                data-level={level}
                style={{ gridColumn: week + 1, gridRow: weekday + 1 }}
                tabIndex={0}
                title={dailyTitle(point)}
                aria-label={dailyTitle(point).replaceAll('\n', ', ')}
              />
            );
          })}
        </div>
      </div>

      <div className="usage-heatmap-legend" aria-hidden="true">
        <span>Less</span>
        {[1, 2, 3, 4, 5].map((level) => (
          <i key={level} className="usage-heatmap-cell" data-state="known" data-level={level} />
        ))}
        <span>More</span>
        <span className="usage-heatmap-legend-gap"><i className="usage-heatmap-cell" data-state="no-data" />gap</span>
      </div>
    </div>
  );
};

export const AdaptiveOverviewUsageChart = ({
  points,
  knownMax,
  title,
}: ChartProps): ReactElement => {
  const mode = overviewUsageChartMode(points.length);
  if (mode === 'heatmap') return <Heatmap points={points} knownMax={knownMax} title={title} />;
  return (
    <DailyBars
      points={points}
      knownMax={knownMax}
      title={title}
      showAverage={mode === 'bars_average'}
    />
  );
};
