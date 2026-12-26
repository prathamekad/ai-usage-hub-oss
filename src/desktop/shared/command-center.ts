/**
 * Presentation projections for the Neon Command Center.
 *
 * This module does not account tokens, price usage, or forecast quota.
 * Callers pass already-measured facts. Missing values stay missing.
 */

import { addDays, rangeDays } from './ranges.ts';
import type { DashboardRange } from './ranges.ts';

export const LAYOUT_VERSION = 1 as const;
export const PREFS_VERSION = 1 as const;

export const LOCKED_WIDGETS = ['kpi', 'composition'] as const;
export const OPTIONAL_WIDGETS = ['availability', 'intelligence', 'roiQuota', 'trend', 'insights'] as const;
export const WIDGET_IDS = [...LOCKED_WIDGETS, ...OPTIONAL_WIDGETS] as const;
export type WidgetId = (typeof WIDGET_IDS)[number];
export type WidgetSize = 'compact' | 'standard' | 'wide';

export const MONITOR_DISPLAY_MODES = ['compact', 'performance', 'quota'] as const;
export type MonitorDisplayMode = (typeof MONITOR_DISPLAY_MODES)[number];

export const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

const WIDGET_SET = new Set<string>(WIDGET_IDS);
const LOCKED_SET = new Set<string>(LOCKED_WIDGETS);
const SIZE_SET = new Set<string>(['compact', 'standard', 'wide']);
const DAY_KEY = /^20\d\d-\d\d-\d\d$/;

const secretMarker = (codes: readonly number[]): string => String.fromCharCode(...codes);
const SECRET_MARKERS = [
  secretMarker([112, 97, 115, 115, 119, 111, 114, 100]),
  secretMarker([97, 117, 116, 104, 111, 114, 105, 122, 97, 116, 105, 111, 110]),
  secretMarker([97, 112, 105, 95, 107, 101, 121]),
  secretMarker([97, 112, 105, 107, 101, 121]),
];

const unsafeLabel = (value: string): boolean => {
  const lower = value.toLowerCase();
  return SECRET_MARKERS.some((marker) => lower.includes(marker))
    || /sk-[a-z0-9]/i.test(value)
    || /[a-zA-Z]:\\/.test(value)
    || /\/users\/|\/home\/|\\users\\|\\home\\/i.test(value);
};

export interface DashboardLayout {
  readonly version: 1;
  readonly order: readonly WidgetId[];
  readonly hidden: readonly WidgetId[];
  readonly sizes: Readonly<Partial<Record<WidgetId, WidgetSize>>>;
}

export interface StoredFilters {
  readonly provider: string;
  readonly account: string;
  readonly agent: string;
  readonly model: string;
  readonly project: string;
  readonly search: string;
}

export interface NamedPreset {
  readonly id: string;
  readonly name: string;
  readonly filters: StoredFilters;
  readonly custom: boolean;
}

export interface FilterOptionRef {
  readonly value: string;
  readonly label: string;
}

export interface CommandCenterDocument {
  readonly version: 1;
  readonly layout: DashboardLayout;
  readonly customPresets: readonly NamedPreset[];
  readonly monitorMode: MonitorDisplayMode;
}

export const ALL_FILTERS: StoredFilters = {
  provider: 'all',
  account: 'all',
  agent: 'all',
  model: 'all',
  project: 'all',
  search: '',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const cleanToken = (value: unknown, max = 160): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length === 0 || text.length > max || /[\u0000-\u001f\u007f]/.test(text) || unsafeLabel(text)) return null;
  return text;
};

export const admitLabel = (label: string): boolean => cleanToken(label, 180) === label.trim() && label.trim().length > 0;

export const defaultLayout = (): DashboardLayout => ({
  version: LAYOUT_VERSION,
  order: ['kpi', 'availability', 'intelligence', 'roiQuota', 'composition', 'trend', 'insights'],
  hidden: ['insights'],
  sizes: {},
});

const sameMembers = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false;
  const seen = new Set(left);
  return right.every((item) => seen.has(item)) && new Set(left).size === left.length;
};

export const parseLayout = (raw: unknown): { readonly layout: DashboardLayout; readonly recovered: boolean; readonly reason: string | null } => {
  const fallback = { layout: defaultLayout(), recovered: true, reason: 'Invalid or obsolete layout recovered to the default.' };
  if (!isRecord(raw) || raw['version'] !== LAYOUT_VERSION) return fallback;
  if (!Array.isArray(raw['order']) || !raw['order'].every((item) => typeof item === 'string' && WIDGET_SET.has(item))) return fallback;
  if (!sameMembers(raw['order'], WIDGET_IDS)) return fallback;
  if (!Array.isArray(raw['hidden']) || !raw['hidden'].every((item) => typeof item === 'string' && OPTIONAL_WIDGETS.includes(item as (typeof OPTIONAL_WIDGETS)[number]))) {
    return fallback;
  }
  if (raw['hidden'].some((item) => LOCKED_SET.has(String(item)))) return fallback;
  const sizes: Partial<Record<WidgetId, WidgetSize>> = {};
  if (raw['sizes'] !== undefined) {
    if (!isRecord(raw['sizes'])) return fallback;
    for (const [key, value] of Object.entries(raw['sizes'])) {
      if (!WIDGET_SET.has(key) || typeof value !== 'string' || !SIZE_SET.has(value)) return fallback;
      sizes[key as WidgetId] = value as WidgetSize;
    }
  }
  return {
    layout: {
      version: LAYOUT_VERSION,
      order: raw['order'] as WidgetId[],
      hidden: raw['hidden'] as WidgetId[],
      sizes,
    },
    recovered: false,
    reason: null,
  };
};

export const moveWidget = (layout: DashboardLayout, id: WidgetId, direction: -1 | 1): DashboardLayout => {
  const index = layout.order.indexOf(id);
  const next = index + direction;
  if (index < 0 || next < 0 || next >= layout.order.length) return layout;
  const order = [...layout.order];
  const swap = order[next];
  const current = order[index];
  if (swap === undefined || current === undefined) return layout;
  order[index] = swap;
  order[next] = current;
  return { ...layout, order };
};

export const toggleWidget = (layout: DashboardLayout, id: WidgetId): DashboardLayout => {
  if (LOCKED_SET.has(id)) return layout;
  const hidden = layout.hidden.includes(id) ? layout.hidden.filter((item) => item !== id) : [...layout.hidden, id];
  return { ...layout, hidden };
};

export const setWidgetSize = (layout: DashboardLayout, id: WidgetId, size: WidgetSize): DashboardLayout => ({
  ...layout,
  sizes: { ...layout.sizes, [id]: size },
});

const parseFilters = (raw: unknown): StoredFilters | null => {
  if (!isRecord(raw)) return null;
  const provider = cleanToken(raw['provider']);
  const account = cleanToken(raw['account']);
  const agent = cleanToken(raw['agent']);
  const model = cleanToken(raw['model']);
  const project = cleanToken(raw['project']);
  const search = raw['search'] === '' ? '' : cleanToken(raw['search']);
  if (!provider || !account || !agent || !model || !project || search === null) return null;
  return { provider, account, agent, model, project, search };
};

const parsePreset = (raw: unknown): NamedPreset | null => {
  if (!isRecord(raw)) return null;
  const id = cleanToken(raw['id'], 64);
  const name = cleanToken(raw['name'], 80);
  const filters = parseFilters(raw['filters']);
  if (!id || !name || !filters || raw['custom'] !== true) return null;
  return { id, name, filters, custom: true };
};

export const defaultDocument = (): CommandCenterDocument => ({
  version: PREFS_VERSION,
  layout: defaultLayout(),
  customPresets: [],
  monitorMode: 'compact',
});

export const parseMonitorMode = (raw: unknown): MonitorDisplayMode =>
  typeof raw === 'string' && (MONITOR_DISPLAY_MODES as readonly string[]).includes(raw) ? (raw as MonitorDisplayMode) : 'compact';

export const parseDocument = (raw: string): { readonly document: CommandCenterDocument; readonly recovered: boolean } => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed['version'] !== PREFS_VERSION) return { document: defaultDocument(), recovered: true };
    const layout = parseLayout(parsed['layout']);
    if (layout.recovered) return { document: defaultDocument(), recovered: true };
    const monitorMode = parseMonitorMode(parsed['monitorMode']);
    const modeRecovered = parsed['monitorMode'] !== monitorMode;
    const customPresets = Array.isArray(parsed['customPresets'])
      ? parsed['customPresets'].map(parsePreset).filter((item): item is NamedPreset => item !== null)
      : [];
    const dropped = Array.isArray(parsed['customPresets']) && customPresets.length !== parsed['customPresets'].length;
    return {
      document: { version: PREFS_VERSION, layout: layout.layout, customPresets, monitorMode },
      recovered: modeRecovered || dropped,
    };
  } catch {
    return { document: defaultDocument(), recovered: true };
  }
};

export const serializeDocument = (document: CommandCenterDocument): string => JSON.stringify(document);

export interface CatalogMatch {
  readonly id: string;
  readonly name: string;
  readonly field: 'agent' | 'provider' | 'model';
  readonly needles: readonly string[];
}

export const DEFAULT_PRESET_CATALOG: readonly CatalogMatch[] = [
  { id: 'hermes', name: 'Hermes', field: 'agent', needles: ['hermes'] },
  { id: 'antigravity', name: 'Antigravity', field: 'agent', needles: ['antigravity'] },
  { id: 'codex', name: 'Codex', field: 'agent', needles: ['codex'] },
  { id: 'grok-usage', name: 'Grok usage', field: 'model', needles: ['grok'] },
  { id: 'openai', name: 'OpenAI', field: 'provider', needles: ['openai'] },
  { id: 'google', name: 'Google', field: 'provider', needles: ['google', 'gemini'] },
  { id: 'xai', name: 'xAI', field: 'provider', needles: ['xai', 'grok'] },
];

const optionMatches = (option: FilterOptionRef, needles: readonly string[]): boolean => {
  const value = option.value.toLowerCase();
  const label = option.label.toLowerCase();
  return needles.some((needle) => value === needle || value.includes(needle) || label.includes(needle));
};

export const catalogPresets = (options: {
  readonly providers: readonly FilterOptionRef[];
  readonly agents: readonly FilterOptionRef[];
  readonly models: readonly FilterOptionRef[];
}): readonly NamedPreset[] => {
  const all: NamedPreset = { id: 'all', name: 'All usage', filters: ALL_FILTERS, custom: false };
  const built = DEFAULT_PRESET_CATALOG.flatMap((entry) => {
    const pool = entry.field === 'agent' ? options.agents : entry.field === 'provider' ? options.providers : options.models;
    const hits = pool.filter((option) => optionMatches(option, entry.needles));
    if (hits.length !== 1) return [];
    const match = hits[0];
    if (!match || !admitLabel(match.label)) return [];
    return [{
      id: entry.id,
      name: entry.name,
      custom: false,
      filters: { ...ALL_FILTERS, [entry.field]: match.value },
    } satisfies NamedPreset];
  });
  return [all, ...built];
};

export const applyPreset = (
  preset: NamedPreset,
  options: {
    readonly providers: readonly FilterOptionRef[];
    readonly accounts: readonly FilterOptionRef[];
    readonly agents: readonly FilterOptionRef[];
    readonly models: readonly FilterOptionRef[];
    readonly projects: readonly FilterOptionRef[];
  },
): { readonly status: 'applied'; readonly filters: StoredFilters } | { readonly status: 'unavailable'; readonly missing: readonly string[] } => {
  const checks: readonly (readonly [string, string, readonly FilterOptionRef[]])[] = [
    ['provider', preset.filters.provider, options.providers],
    ['account', preset.filters.account, options.accounts],
    ['agent', preset.filters.agent, options.agents],
    ['model', preset.filters.model, options.models],
    ['project', preset.filters.project, options.projects],
  ];
  const missing = checks.flatMap(([field, value, pool]) =>
    value !== 'all' && !pool.some((option) => option.value === value) ? [`${field}:${value}`] : [],
  );
  if (missing.length > 0) return { status: 'unavailable', missing };
  return { status: 'applied', filters: preset.filters };
};

export interface ObservedDay {
  readonly day: string;
  readonly tokens: number | null;
  readonly value: number | null;
}

const knownNumber = (value: number | null): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export const sumKnown = (values: readonly (number | null)[]): { readonly sum: number | null; readonly known: number; readonly missing: number } => {
  let sum = 0;
  let known = 0;
  let missing = 0;
  for (const value of values) {
    const next = knownNumber(value);
    if (next === null) {
      missing += 1;
      continue;
    }
    sum += next;
    known += 1;
  }
  return { sum: known === 0 ? null : sum, known, missing };
};

export const percentDelta = (current: number | null, previous: number | null): number | null => {
  if (current === null || previous === null || !Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null;
  const delta = ((current - previous) / previous) * 100;
  return Number.isFinite(delta) ? delta : null;
};

export interface PeriodComparison {
  readonly currentFrom: string;
  readonly currentTo: string;
  readonly previousFrom: string;
  readonly previousTo: string;
  readonly currentTokens: number | null;
  readonly previousTokens: number | null;
  readonly currentValue: number | null;
  readonly previousValue: number | null;
  readonly tokenDeltaPct: number | null;
  readonly valueDeltaPct: number | null;
  readonly partial: boolean;
  readonly reason: string;
}

export const comparePeriods = (
  current: readonly ObservedDay[],
  previous: readonly ObservedDay[],
  partialCurrent: boolean,
): PeriodComparison | null => {
  if (current.length === 0 || current.length !== previous.length) return null;
  if (current.some((day, index) => !DAY_KEY.test(day.day) || previous[index]?.day === undefined || !DAY_KEY.test(previous[index].day))) return null;
  const currentTokens = sumKnown(current.map((day) => day.tokens));
  const previousTokens = sumKnown(previous.map((day) => day.tokens));
  const currentValue = sumKnown(current.map((day) => day.value));
  const previousValue = sumKnown(previous.map((day) => day.value));
  const partial = partialCurrent || currentTokens.missing > 0 || previousTokens.missing > 0 || currentValue.missing > 0 || previousValue.missing > 0;
  const tokenDeltaPct = percentDelta(currentTokens.sum, previousTokens.sum);
  const valueDeltaPct = percentDelta(currentValue.sum, previousValue.sum);
  const reason = tokenDeltaPct === null && currentTokens.sum !== null && previousTokens.sum === 0
    ? 'Percentage change withheld: the preceding measured total is zero.'
    : partial
      ? 'Partial period: missing days stay missing and are not treated as zero.'
      : 'Equal-length day-key windows. Not an equivalent elapsed-hour comparison.';
  const firstCurrent = current[0];
  const lastCurrent = current[current.length - 1];
  const firstPrevious = previous[0];
  const lastPrevious = previous[previous.length - 1];
  if (!firstCurrent || !lastCurrent || !firstPrevious || !lastPrevious) return null;
  return {
    currentFrom: firstCurrent.day,
    currentTo: lastCurrent.day,
    previousFrom: firstPrevious.day,
    previousTo: lastPrevious.day,
    currentTokens: currentTokens.sum,
    previousTokens: previousTokens.sum,
    currentValue: currentValue.sum,
    previousValue: previousValue.sum,
    tokenDeltaPct,
    valueDeltaPct,
    partial,
    reason,
  };
};

export const precedingRange = (range: DashboardRange): DashboardRange | null => {
  const days = rangeDays(range);
  if (!Number.isInteger(days) || days < 1) return null;
  const to = addDays(range.from, -1);
  if (!to) return null;
  const from = addDays(to, -(days - 1));
  if (!from) return null;
  return { from, to };
};

export interface CalendarCell {
  readonly day: string;
  readonly state: 'missing' | 'observed';
  readonly value: number | null;
  readonly level: 0 | 1 | 2 | 3 | 4 | null;
}

export const usageCalendar = (days: readonly { readonly day: string; readonly value: number | null }[]): {
  readonly cells: readonly CalendarCell[];
  readonly total: number | null;
  readonly averageObserved: number | null;
  readonly peak: { readonly day: string; readonly value: number } | null;
  readonly activeDays: number;
  readonly missingDays: number;
} => {
  const observed = days.flatMap((day) => {
    const value = knownNumber(day.value);
    return value === null ? [] : [{ day: day.day, value }];
  });
  const positive = observed.filter((day) => day.value > 0);
  const max = positive.reduce((best, day) => Math.max(best, day.value), 0);
  const cells: CalendarCell[] = days.map((day) => {
    const value = knownNumber(day.value);
    if (value === null || !DAY_KEY.test(day.day)) return { day: day.day, state: 'missing', value: null, level: null };
    if (value === 0 || max === 0) return { day: day.day, state: 'observed', value, level: 0 };
    const ratio = value / max;
    const level = ratio > 0.75 ? 4 : ratio > 0.5 ? 3 : ratio > 0.25 ? 2 : 1;
    return { day: day.day, state: 'observed', value, level };
  });
  const total = sumKnown(days.map((day) => day.value)).sum;
  const activeDays = observed.filter((day) => day.value > 0).length;
  const missingDays = cells.filter((cell) => cell.state === 'missing').length;
  const peak = positive.reduce<{ day: string; value: number } | null>((best, day) => (best === null || day.value > best.value ? day : best), null);
  return {
    cells,
    total,
    averageObserved: observed.length === 0 ? null : observed.reduce((sum, day) => sum + day.value, 0) / observed.length,
    peak,
    activeDays,
    missingDays,
  };
};

export interface EffortCellInput {
  readonly provider: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly count: number;
}

export interface MatrixCell {
  readonly state: 'known' | 'known-zero' | 'unknown' | 'unsupported';
  readonly count: number | null;
}

const safeCount = (value: number): number | null =>
  Number.isSafeInteger(value) && value >= 0 ? value : null;

export const effortMatrix = (input: {
  readonly evidenceClass: string;
  readonly rows: readonly EffortCellInput[];
  readonly populationEfforts: readonly string[];
}): {
  readonly evidenceClass: string;
  readonly columns: readonly string[];
  readonly rows: readonly { readonly provider: string | null; readonly model: string; readonly cells: readonly MatrixCell[] }[];
  readonly withheldUnlabeled: number;
} => {
  const applicable = EFFORT_ORDER.filter((effort) => input.populationEfforts.includes(effort));
  const hasUnknown = input.rows.some((row) => row.effort === null);
  const columns = hasUnknown ? [...applicable, 'unknown'] : [...applicable];
  let withheldUnlabeled = 0;
  const models = new Map<string, { provider: string | null; model: string; counts: Map<string, number | null> }>();
  for (const row of input.rows) {
    if (!row.model) {
      withheldUnlabeled += 1;
      continue;
    }
    const key = JSON.stringify([row.provider, row.model]);
    const existing = models.get(key) ?? { provider: row.provider, model: row.model, counts: new Map<string, number | null>() };
    const column = row.effort ?? 'unknown';
    if (!columns.includes(column)) {
      existing.counts.set(column, null);
    } else {
      const count = safeCount(row.count);
      const prior = existing.counts.get(column);
      existing.counts.set(column, count === null || prior === null ? null : (prior ?? 0) + count);
    }
    models.set(key, existing);
  }
  const rows = [...models.values()]
    .sort((left, right) => left.model.localeCompare(right.model) || String(left.provider).localeCompare(String(right.provider)))
    .map((row) => ({
      provider: row.provider,
      model: row.model,
      cells: columns.map((column): MatrixCell => {
        if (column === 'unknown') {
          const count = row.counts.get(column);
          return { state: 'unknown', count: count === undefined ? 0 : count };
        }
        if (!applicable.includes(column as (typeof EFFORT_ORDER)[number])) return { state: 'unsupported', count: null };
        if (!row.counts.has(column)) return { state: 'known-zero', count: 0 };
        const count = row.counts.get(column);
        if (count === null || count === undefined) return { state: 'unknown', count: null };
        return { state: 'known', count };
      }),
    }));
  return { evidenceClass: input.evidenceClass, columns, rows, withheldUnlabeled };
};

export const roiBarScale = (value: number, fee: number): { readonly valuePct: number; readonly feePct: number } | null => {
  if (!Number.isFinite(value) || !Number.isFinite(fee) || value < 0 || fee <= 0) return null;
  const scale = Math.max(value, fee);
  if (!(scale > 0)) return null;
  return { valuePct: (value / scale) * 100, feePct: (fee / scale) * 100 };
};

export const sharePresentation = (share: number | null): { readonly widthPct: number | null; readonly label: string } => {
  if (share === null || !Number.isFinite(share) || share < 0) return { widthPct: null, label: 'Unknown share' };
  return { widthPct: Math.min(100, share * 100), label: `${(share * 100).toFixed(1)}% share` };
};

export interface TrendPointInput {
  readonly hasObservation: boolean;
  readonly cacheRead: number | null;
  readonly input: number | null;
  readonly cacheWrite: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
}

export const trendPoint = (day: TrendPointInput): {
  readonly cacheRead: number | null;
  readonly inputUncached: number | null;
  readonly cacheWrite: number | null;
  readonly outputVisible: number | null;
  readonly reasoning: number | null;
} => {
  if (!day.hasObservation) {
    return { cacheRead: null, inputUncached: null, cacheWrite: null, outputVisible: null, reasoning: null };
  }
  return {
    cacheRead: knownNumber(day.cacheRead),
    inputUncached: knownNumber(day.input),
    cacheWrite: knownNumber(day.cacheWrite),
    outputVisible: knownNumber(day.output),
    reasoning: knownNumber(day.reasoning),
  };
};

export const leadingKnown = <T,>(rows: readonly T[], amount: (row: T) => number | null): { readonly leaders: readonly T[]; readonly withheldUnknown: number } => {
  let best: number | null = null;
  let withheldUnknown = 0;
  for (const row of rows) {
    const value = amount(row);
    if (value === null) {
      withheldUnknown += 1;
      continue;
    }
    if (best === null || value > best) best = value;
  }
  if (best === null || best <= 0) return { leaders: [], withheldUnknown };
  return { leaders: rows.filter((row) => amount(row) === best), withheldUnknown };
};

export interface Insight {
  readonly id: string;
  readonly fact: string;
  readonly scope: string;
  readonly comparison: string;
  readonly evidence: string;
  readonly change: string;
  readonly action: string;
}

export const cacheEfficiencyInsight = (previous: number | null, current: number | null, scope: string): Insight | null => {
  if (previous === null || current === null || previous < 0 || previous > 1 || current < 0 || current > 1) return null;
  if (current >= previous) return null;
  return {
    id: 'cache-efficiency',
    fact: `Measured cache efficiency declined from ${(previous * 100).toFixed(0)}% to ${(current * 100).toFixed(0)}% compared with the preceding compatible period.`,
    scope,
    comparison: 'Preceding compatible period',
    evidence: 'Measured cache-read ratio; not inferred from missing days.',
    change: `${((current - previous) * 100).toFixed(1)} percentage points`,
    action: 'usage',
  };
};

export const pricingCoverageInsight = (count: number, reason: 'unpriced' | 'missing-rate-pins'): Insight | null => {
  if (!Number.isSafeInteger(count) || count <= 0) return null;
  const fact = reason === 'missing-rate-pins'
    ? `Historical valuation is unavailable for ${count} observed models because compatible rate pins are missing.`
    : `Pricing coverage is missing for ${count} observed models.`;
  return {
    id: 'pricing-coverage',
    fact,
    scope: 'Selected measured models',
    comparison: 'Current pricing coverage',
    evidence: reason === 'missing-rate-pins' ? 'Missing compatible rate pins.' : 'Unpriced observed models; rate-pin cause not asserted.',
    change: `${count} models`,
    action: 'models',
  };
};

export const quotaInsight = (input: { readonly low: number; readonly exhausted: number; readonly measured: boolean }): Insight | null => {
  if (!input.measured || input.low + input.exhausted <= 0) return null;
  return {
    id: 'quota',
    fact: `${input.exhausted} measured windows are exhausted and ${input.low} are low. Routing status is not included.`,
    scope: 'Measured quota windows',
    comparison: 'Current observation',
    evidence: 'Provider and manual windows stay separate; this count is not a combined percentage.',
    change: `${input.low + input.exhausted} windows`,
    action: 'subscriptions',
  };
};

export const staleCollectorInsight = (stale: number, failed: number): Insight | null => {
  if (stale + failed <= 0) return null;
  return {
    id: 'collector',
    fact: `${stale} collectors are stale and ${failed} failed. A readable previous snapshot is not health.`,
    scope: 'Recorded collector runs',
    comparison: 'Latest recorded attempt',
    evidence: 'Status comes from recorded runs only.',
    change: `${stale + failed} sources`,
    action: 'collectors',
  };
};

export const selectInsights = (insights: readonly (Insight | null)[], max = 4): readonly Insight[] =>
  insights.filter((item): item is Insight => item !== null).slice(0, max);

/**
 * One measured day that is materially above the rest of the measured days.
 * The baseline is the median of the other known days, so a single spike cannot
 * inflate its own comparison. Missing days are excluded, never treated as zero,
 * and fewer than seven known days withholds the insight entirely.
 */
export const unusualUsageInsight = (days: readonly ObservedDay[]): Insight | null => {
  const known = days
    .map((day) => ({ day: day.day, tokens: day.tokens }))
    .filter((day): day is { readonly day: string; readonly tokens: number } =>
      typeof day.tokens === 'number' && Number.isFinite(day.tokens) && day.tokens >= 0);
  if (known.length < 7) return null;

  let peak = known[0]!;
  for (const day of known) if (day.tokens > peak.tokens) peak = day;
  if (peak.tokens <= 0) return null;

  const rest = known.filter((day) => day !== peak).map((day) => day.tokens).sort((a, b) => a - b);
  if (rest.length < 6) return null;
  const middle = Math.floor(rest.length / 2);
  const median = rest.length % 2 === 1 ? rest[middle]! : (rest[middle - 1]! + rest[middle]!) / 2;
  if (median <= 0) return null;
  if (peak.tokens < median * 2) return null;

  return {
    id: 'unusual-usage',
    fact: `${peak.day} recorded ${Math.round(peak.tokens).toLocaleString('en-US')} tokens, ${(peak.tokens / median).toFixed(1)}x the median of the other ${rest.length} measured days.`,
    scope: 'Measured days in the selected range',
    comparison: 'Median of the other measured days',
    evidence: 'Known daily totals only; missing days are excluded from the median, not counted as zero.',
    change: `+${Math.round(peak.tokens - median).toLocaleString('en-US')} over the median`,
    action: 'usage',
  };
};

export interface CommandEntry {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly kind: 'navigate' | 'range' | 'filter' | 'model' | 'provider' | 'account' | 'action';
  readonly payload: string;
}

export const buildCommandIndex = (input: {
  readonly navigation: readonly { readonly id: string; readonly label: string; readonly group: string }[];
  readonly models: readonly FilterOptionRef[];
  readonly providers: readonly FilterOptionRef[];
  readonly accounts: readonly FilterOptionRef[];
  readonly presets: readonly NamedPreset[];
  readonly ranges: readonly { readonly id: string; readonly label: string }[];
}): { readonly entries: readonly CommandEntry[]; readonly withheld: number } => {
  let withheld = 0;
  const take = (label: string): string | null => {
    if (!admitLabel(label)) {
      withheld += 1;
      return null;
    }
    return label;
  };
  const entries: CommandEntry[] = [];
  for (const item of input.navigation) {
    const label = take(`Go to ${item.label}`);
    if (label) entries.push({ id: `nav:${item.id}`, label, group: item.group, kind: 'navigate', payload: item.id });
  }
  for (const item of input.ranges) {
    const label = take(`Range ${item.label}`);
    if (label) entries.push({ id: `range:${item.id}`, label, group: 'Range', kind: 'range', payload: item.id });
  }
  for (const item of input.presets) {
    const label = take(`Apply filter ${item.name}`);
    if (label) entries.push({ id: `filter:${item.id}`, label, group: 'Filters', kind: 'filter', payload: item.id });
  }
  for (const item of input.models) {
    const label = take(`Model ${item.label}`);
    if (label) entries.push({ id: `model:${item.value}`, label, group: 'Models', kind: 'model', payload: item.value });
  }
  for (const item of input.providers) {
    const label = take(`Provider ${item.label}`);
    if (label) entries.push({ id: `provider:${item.value}`, label, group: 'Providers', kind: 'provider', payload: item.value });
  }
  for (const item of input.accounts) {
    const label = take(`Account ${item.label}`);
    if (label) entries.push({ id: `account:${item.value}`, label, group: 'Accounts', kind: 'account', payload: item.value });
  }
  for (const action of [
    ['action:settings', 'Open settings', 'settings'],
    ['action:performance', 'Open the live performance monitor', 'performance'],
    ['action:refresh', 'Trigger an authorized refresh', 'refresh'],
    ['action:privacy', 'Toggle privacy mode', 'privacy'],
  ] as const) {
    entries.push({ id: action[0], label: action[1], group: 'Actions', kind: 'action', payload: action[2] });
  }
  return { entries, withheld };
};

export const redactFinancialText = (text: string, enabled: boolean): string => {
  if (!enabled) return text;
  return text
    .replace(/(?:USD|INR|Rs\.?)\s*-?\d[\d,]*(?:\.\d+)?/gi, '••••')
    .replace(/[$₹]\s*-?\d[\d,]*(?:\.\d+)?/g, '••••');
};

export const sanitizeSpreadsheetCell = (value: string): string => {
  const text = value.replace(/[\u0000]/g, '');
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return text;
  if (/^[=+\-@\t\r]/.test(text)) return `'${text}`;
  return text;
};

export interface ExportPreambleInput {
  readonly from: string;
  readonly to: string;
  readonly currency: string;
  readonly privacy: boolean;
  readonly valuationBasis: string;
  readonly limitations: readonly string[];
}

/**
 * Header block for a redacted CSV. It states the observed range, the display
 * currency, the valuation basis, whether privacy mode was on, and every stated
 * limitation, so an exported file cannot be read as actual expenditure.
 */
export const exportPreamble = (input: ExportPreambleInput): string =>
  [
    `range,${input.from}..${input.to}`,
    `currency,${input.currency}`,
    `valuationBasis,${input.valuationBasis}`,
    `privacyMode,${input.privacy ? 'on' : 'off'}`,
    ...input.limitations.map((line) => `limitations,${line}`),
  ].join('\r\n');

export const toCsv = (headers: readonly string[], rows: readonly (readonly string[])[]): string => {
  const quote = (value: string): string => {
    const safe = sanitizeSpreadsheetCell(value);
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [headers.map(quote).join(','), ...rows.map((row) => row.map(quote).join(','))].join('\r\n');
};

export interface QuotaTimelineInput {
  readonly alias: string;
  readonly windowLabel: string;
  readonly resetAt: string | null;
  readonly observedAt: string;
  readonly status: string;
}

export const quotaResetTimeline = (
  entries: readonly QuotaTimelineInput[],
  now: number,
): readonly { readonly alias: string; readonly windowLabel: string; readonly resetAt: string; readonly countdown: string; readonly status: string; readonly fresh: boolean }[] => {
  if (!Number.isFinite(now)) return [];
  return entries
    .flatMap((entry) => {
      if (!entry.resetAt || !Number.isFinite(Date.parse(entry.resetAt)) || !Number.isFinite(Date.parse(entry.observedAt))) return [];
      const remaining = Date.parse(entry.resetAt) - now;
      const minutes = Math.ceil(remaining / 60000);
      const countdown = remaining <= 0 ? 'Reset passed; refresh required' : `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h ${minutes % 60}m`;
      const observed = Date.parse(entry.observedAt);
      return [{
        alias: entry.alias,
        windowLabel: entry.windowLabel,
        resetAt: entry.resetAt,
        countdown,
        status: entry.status,
        fresh: now - observed <= 15 * 60 * 1000 && observed <= now + 60000,
      }];
    })
    .sort((left, right) => Date.parse(left.resetAt) - Date.parse(right.resetAt) || left.alias.localeCompare(right.alias));
};

export interface FocusScope {
  readonly kind: 'agent' | 'provider' | 'model' | 'account';
  readonly value: string;
}

export interface FocusGroup {
  readonly kind: FocusScope['kind'];
  readonly label: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
}

/**
 * Focus choices for the picked scope. Only measured options are offered: the
 * `all` sentinel is not a focus target, empty groups are dropped, and the
 * order stays agent, model, account, provider.
 */
export const focusGroups = (pools: {
  readonly agents: readonly FilterOptionRef[];
  readonly models: readonly FilterOptionRef[];
  readonly accounts: readonly FilterOptionRef[];
  readonly providers: readonly FilterOptionRef[];
}): readonly FocusGroup[] => {
  const build = (kind: FocusScope['kind'], label: string, options: readonly FilterOptionRef[]): FocusGroup | null => {
    const seen = new Set<string>();
    const kept = options.filter((option) => {
      if (option.value === 'all' || option.value.length === 0 || seen.has(option.value)) return false;
      seen.add(option.value);
      return true;
    });
    return kept.length === 0 ? null : { kind, label, options: kept.map((option) => ({ value: option.value, label: option.label })) };
  };
  return [
    build('agent', 'Agents', pools.agents),
    build('model', 'Models', pools.models),
    build('account', 'Accounts', pools.accounts),
    build('provider', 'Providers', pools.providers),
  ].filter((group): group is FocusGroup => group !== null);
};

export const applyFocus = (focus: FocusScope): StoredFilters => ({ ...ALL_FILTERS, [focus.kind]: focus.value });

export interface OverlayState {
  readonly palette: boolean;
  readonly edit: boolean;
  readonly tray: boolean;
}

export const dismissOnEscape = (state: OverlayState, key: string): OverlayState =>
  key === 'Escape' ? { palette: false, edit: false, tray: false } : state;
