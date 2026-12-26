export const lineChartTickIndexes = (pointCount: number): readonly number[] => {
  if (pointCount <= 0) return [];
  if (pointCount <= 14) return Array.from({ length: pointCount }, (_, index) => index);

  const targetTicks = pointCount <= 30 ? 10 : 8;
  const step = Math.max(1, Math.ceil((pointCount - 1) / (targetTicks - 1)));
  const indexes: number[] = [];
  for (let index = 0; index < pointCount; index += step) indexes.push(index);
  if (indexes[indexes.length - 1] !== pointCount - 1) indexes.push(pointCount - 1);
  return indexes;
};

export const formatDayTick = (day: string, includeYear: boolean): string => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (match === null) return day;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthName = monthNames[month - 1];
  if (monthName === undefined) return day;
  return includeYear ? monthName + ' ' + date + ' ’' + String(year).slice(2) : monthName + ' ' + date;
};


export type OverviewUsageChartMode = 'bars' | 'bars_average' | 'heatmap';

export const overviewUsageChartMode = (dayCount: number): OverviewUsageChartMode =>
  dayCount <= 14 ? 'bars' : dayCount <= 45 ? 'bars_average' : 'heatmap';

export const rollingKnownAverage = (
  values: readonly (number | undefined)[],
  windowSize: number,
): readonly (number | undefined)[] => {
  if (!Number.isInteger(windowSize) || windowSize <= 0) return values.map(() => undefined);
  return values.map((_, index) => {
    if (index + 1 < windowSize) return undefined;
    const window = values.slice(index + 1 - windowSize, index + 1);
    if (window.some((value) => value === undefined)) return undefined;
    const known = window as readonly number[];
    return known.reduce((sum, value) => sum + value, 0) / known.length;
  });
};
