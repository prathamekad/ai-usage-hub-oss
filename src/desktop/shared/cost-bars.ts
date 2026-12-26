/**
 * Visual scale for already-formatted API-equivalent estimate text.
 * The displayed amount stays the original field text. A value that cannot be
 * read is omitted from the bar, never drawn as zero.
 */

export const estimateMagnitude = (text: string): number | undefined => {
  const match = /^\$(\d+(?:\.\d+)?)$/.exec(text);
  if (match?.[1] === undefined) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
};

export const relativePercent = (value: number | undefined, max: number): number | undefined => {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  if (!Number.isFinite(max) || max <= 0) return value === 0 ? 0 : undefined;
  return (value / max) * 100;
};
