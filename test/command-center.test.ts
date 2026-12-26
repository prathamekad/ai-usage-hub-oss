import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyFocus,
  applyPreset,
  buildCommandIndex,
  cacheEfficiencyInsight,
  catalogPresets,
  comparePeriods,
  defaultLayout,
  dismissOnEscape,
  effortMatrix,
  exportPreamble,
  focusGroups,
  leadingKnown,
  moveWidget,
  parseDocument,
  parseLayout,
  percentDelta,
  pricingCoverageInsight,
  quotaInsight,
  quotaResetTimeline,
  redactFinancialText,
  roiBarScale,
  sanitizeSpreadsheetCell,
  serializeDocument,
  sharePresentation,
  sumKnown,
  toggleWidget,
  toCsv,
  trendPoint,
  unusualUsageInsight,
  usageCalendar,
} from '../src/desktop/shared/command-center.ts';
import type { ObservedDay } from '../src/desktop/shared/command-center.ts';

test('invalid layouts recover to the default and locked widgets cannot be hidden', () => {
  const broken = parseLayout({ version: 1, order: ['kpi'], hidden: ['kpi'], sizes: {} });
  assert.equal(broken.recovered, true);
  assert.deepEqual(broken.layout.order, defaultLayout().order);
  assert.equal(parseLayout({ version: 99 }).recovered, true);
  const hiddenLocked = toggleWidget(defaultLayout(), 'kpi');
  assert.equal(hiddenLocked.hidden.includes('kpi'), false);
  const hidden = toggleWidget(defaultLayout(), 'insights');
  assert.equal(hidden.hidden.includes('insights'), false);
  const moved = moveWidget(defaultLayout(), 'kpi', 1);
  assert.equal(moved.order[1], 'kpi');
  assert.equal(moveWidget(defaultLayout(), 'kpi', -1).order[0], 'kpi');
});

test('saved layout round-trips and an obsolete document recovers without broadening filters', () => {
  const parsed = parseLayout(defaultLayout());
  assert.equal(parsed.recovered, false);
  const saved = serializeDocument({ version: 1, layout: parsed.layout, customPresets: [], monitorMode: 'quota' });
  const loaded = parseDocument(saved);
  assert.equal(loaded.recovered, false);
  assert.equal(loaded.document.monitorMode, 'quota');
  const obsolete = parseDocument('{"version":0,"layout":{"hidden":[]}}');
  assert.equal(obsolete.recovered, true);
  assert.equal(obsolete.document.customPresets.length, 0);
  assert.equal(parseDocument('{').recovered, true);
});

test('a missing preset selection is unavailable and is not applied as all usage', () => {
  const options = {
    providers: [{ value: 'openai', label: 'OpenAI' }],
    accounts: [{ value: 'acct-1', label: 'Account-AB12' }],
    agents: [{ value: 'hermes', label: 'Hermes' }],
    models: [{ value: 'gpt-5', label: 'gpt-5' }],
    projects: [{ value: 'proj', label: 'Project-ZZ' }],
  };
  const presets = catalogPresets(options);
  assert.equal(presets.some((preset) => preset.id === 'hermes'), true);
  assert.equal(presets.some((preset) => preset.id === 'codex'), false);
  const stale = {
    id: 'saved',
    name: 'Old model',
    custom: true,
    filters: { provider: 'all', account: 'all', agent: 'all', model: 'retired-model', project: 'all', search: '' },
  };
  const result = applyPreset(stale, options);
  assert.equal(result.status, 'unavailable');
  if (result.status === 'unavailable') assert.deepEqual(result.missing, ['model:retired-model']);
});

test('period comparison does not treat missing days as zero or divide by an invalid previous total', () => {
  assert.equal(sumKnown([null, 5]).sum, 5);
  assert.equal(sumKnown([null]).sum, null);
  assert.equal(percentDelta(10, 0), null);
  assert.equal(percentDelta(null, 10), null);
  const comparison = comparePeriods(
    [{ day: '2026-12-02', tokens: 10, value: null }, { day: '2026-12-03', tokens: null, value: 4 }],
    [{ day: '2026-11-30', tokens: 0, value: 2 }, { day: '2026-12-01', tokens: 5, value: 2 }],
    true,
  );
  assert.ok(comparison);
  assert.equal(comparison?.currentTokens, 10);
  assert.equal(comparison?.previousTokens, 5);
  assert.equal(comparison?.tokenDeltaPct, 100);
  assert.equal(comparison?.currentValue, 4);
  assert.equal(comparison?.partial, true);
  assert.equal(comparePeriods([{ day: '2026-12-01', tokens: 1, value: 1 }], [], false), null);
  const zeroBase = comparePeriods(
    [{ day: '2026-12-02', tokens: 8, value: null }],
    [{ day: '2026-12-01', tokens: 0, value: null }],
    false,
  );
  assert.equal(zeroBase?.tokenDeltaPct, null);
  assert.match(zeroBase?.reason ?? '', /zero/);
});

test('the effort matrix keeps evidence classes apart and does not paint unknown as zero', () => {
  const matrix = effortMatrix({
    evidenceClass: 'eligible_hermes_session_settings',
    populationEfforts: ['low', 'high'],
    rows: [
      { provider: 'openai', model: 'gpt', effort: 'low', count: 2 },
      { provider: 'openai', model: 'gpt', effort: null, count: 1 },
      { provider: null, model: null, effort: 'high', count: 4 },
      { provider: 'openai', model: 'gpt', effort: 'max', count: -1 },
    ],
  });
  assert.deepEqual(matrix.columns, ['low', 'high', 'unknown']);
  assert.equal(matrix.columns.includes('max'), false);
  assert.equal(matrix.withheldUnlabeled, 1);
  const row = matrix.rows[0];
  assert.equal(row?.cells[0]?.state, 'known');
  assert.equal(row?.cells[0]?.count, 2);
  assert.equal(row?.cells[1]?.state, 'known-zero');
  assert.equal(row?.cells[1]?.count, 0);
  assert.equal(row?.cells[2]?.state, 'unknown');
  const other = effortMatrix({
    evidenceClass: 'performance_event_settings',
    populationEfforts: ['medium'],
    rows: [{ provider: 'openai', model: 'gpt', effort: 'medium', count: 1 }],
  });
  assert.equal(other.evidenceClass, 'performance_event_settings');
  assert.deepEqual(other.columns, ['medium']);
});

test('the usage calendar keeps missing days distinct from observed zero', () => {
  const calendar = usageCalendar([
    { day: '2026-12-01', value: null },
    { day: '2026-12-02', value: 0 },
    { day: '2026-12-03', value: 8 },
  ]);
  assert.equal(calendar.cells[0]?.state, 'missing');
  assert.equal(calendar.cells[0]?.level, null);
  assert.equal(calendar.cells[1]?.state, 'observed');
  assert.equal(calendar.cells[1]?.level, 0);
  assert.equal(calendar.missingDays, 1);
  assert.equal(calendar.activeDays, 1);
  assert.equal(calendar.total, 8);
  assert.equal(calendar.peak?.day, '2026-12-03');
});

test('ROI bars use one scale and do not invent a minimum width when value is below fee', () => {
  const lower = roiBarScale(25, 100);
  assert.deepEqual(lower, { valuePct: 25, feePct: 100 });
  assert.ok((lower?.valuePct ?? 0) < (lower?.feePct ?? 0));
  assert.equal(roiBarScale(0, 40)?.valuePct, 0);
  assert.equal(roiBarScale(-1, 40), null);
  assert.equal(roiBarScale(10, 0), null);
  assert.deepEqual(sharePresentation(null), { widthPct: null, label: 'Unknown share' });
});

test('trend points leave unavailable observations empty instead of zero', () => {
  assert.deepEqual(trendPoint({ hasObservation: false, cacheRead: null, input: null, cacheWrite: null, output: null, reasoning: null }).cacheRead, null);
  assert.equal(trendPoint({ hasObservation: true, cacheRead: 0, input: null, cacheWrite: 1, output: 2, reasoning: 3 }).cacheRead, 0);
  assert.equal(trendPoint({ hasObservation: true, cacheRead: 0, input: null, cacheWrite: 1, output: 2, reasoning: 3 }).inputUncached, null);
});

test('unknown token totals are not ranked as zero and leaders can tie', () => {
  const ranked = leadingKnown(
    [{ id: 'a', tokens: 5 }, { id: 'b', tokens: 5 }, { id: 'c', tokens: null }, { id: 'd', tokens: 1 }],
    (row) => row.tokens,
  );
  assert.deepEqual(ranked.leaders.map((row) => row.id), ['a', 'b']);
  assert.equal(ranked.withheldUnknown, 1);
});

test('insights state measured facts and do not invent a rate-pin cause or unmeasured quota', () => {
  const cache = cacheEfficiencyInsight(0.91, 0.78, 'Selected range');
  assert.match(cache?.fact ?? '', /91% to 78%/);
  assert.equal(cacheEfficiencyInsight(null, 0.4, 'x'), null);
  assert.match(pricingCoverageInsight(3, 'missing-rate-pins')?.fact ?? '', /rate pins/);
  assert.doesNotMatch(pricingCoverageInsight(3, 'unpriced')?.fact ?? '', /rate pins/);
  assert.equal(quotaInsight({ low: 2, exhausted: 1, measured: false }), null);
  assert.match(quotaInsight({ low: 1, exhausted: 0, measured: true })?.fact ?? '', /not included/);
});

test('command search omits secrets and filesystem paths', () => {
  const index = buildCommandIndex({
    navigation: [{ id: 'settings', label: 'Settings', group: 'Management' }],
    models: [{ value: 'gpt', label: 'gpt-5' }, { value: 'secret', label: 'sk-live-secret' }],
    providers: [{ value: 'openai', label: 'OpenAI' }],
    accounts: [{ value: 'path', label: 'C:\\Users\\owner\\usage.db' }, { value: 'alias', label: 'Account-AB12' }],
    presets: [],
    ranges: [{ id: '7d', label: '7 days' }],
  });
  assert.equal(index.withheld, 2);
  assert.equal(index.entries.some((entry) => entry.label.includes('sk-') || entry.label.includes('Users')), false);
  assert.equal(index.entries.some((entry) => entry.payload === 'privacy'), true);
});

test('privacy masking replaces amounts in text and exports neutralize formula injection', () => {
  assert.equal(redactFinancialText('Value $1,250.50 and 1200 tokens', true), 'Value •••• and 1200 tokens');
  assert.equal(redactFinancialText('INR 80', true), '••••');
  assert.equal(redactFinancialText('INR 80', false), 'INR 80');
  assert.equal(sanitizeSpreadsheetCell('=cmd|"/c calc"!A0').startsWith("'"), true);
  assert.equal(sanitizeSpreadsheetCell('-1.50'), '-1.50');
  assert.equal(sanitizeSpreadsheetCell('-1+2').startsWith("'"), true);
  const csv = toCsv(['model', 'note'], [['gpt', '=1+1'], ['safe', 'hello,world']]);
  assert.match(csv, /'=1\+1/);
  assert.match(csv, /"hello,world"/);
});

test('quota timeline drops unknown resets and escape closes overlays', () => {
  const rows = quotaResetTimeline([
    { alias: 'Account-A', windowLabel: 'Weekly', resetAt: '2026-12-08T00:00:00.000Z', observedAt: '2026-12-07T12:00:00.000Z', status: 'ready' },
    { alias: 'Account-B', windowLabel: 'Monthly', resetAt: null, observedAt: '2026-12-07T12:00:00.000Z', status: 'unknown' },
  ], Date.parse('2026-12-07T12:30:00.000Z'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.windowLabel, 'Weekly');
  assert.match(rows[0]?.countdown ?? '', /d/);
  assert.deepEqual(dismissOnEscape({ palette: true, edit: true, tray: true }, 'Escape'), { palette: false, edit: false, tray: false });
  assert.deepEqual(applyFocus({ kind: 'agent', value: 'hermes' }).agent, 'hermes');
  assert.equal(applyFocus({ kind: 'agent', value: 'hermes' }).provider, 'all');
});

test('focus choices keep measured scopes only and preserve a fixed order', () => {
  const range = (values: readonly string[]) => values.map((value) => ({ value, label: value.toUpperCase() }));
  const groups = focusGroups({
    agents: range(['hermes', 'codex']),
    models: range(['all']),
    accounts: range(['Account-A', 'Account-A']),
    providers: range([]),
  });
  assert.deepEqual(groups.map((group) => group.kind), ['agent', 'account']);
  assert.deepEqual(groups[0]?.options.map((option) => option.value), ['hermes', 'codex']);
  assert.deepEqual(groups[1]?.options.map((option) => option.value), ['Account-A']);
  assert.equal(groups.some((group) => group.options.some((option) => option.value === 'all')), false);
  const ordered = focusGroups({
    agents: range(['a']),
    models: range(['m']),
    accounts: range(['c']),
    providers: range(['p']),
  });
  assert.deepEqual(ordered.map((group) => group.kind), ['agent', 'model', 'account', 'provider']);
});

test('export preamble states range, currency, valuation basis and privacy mode', () => {
  const preamble = exportPreamble({
    from: '2026-12-01',
    to: '2026-12-07',
    currency: 'INR',
    privacy: true,
    valuationBasis: 'API-equivalent not actual expenditure',
    limitations: ['Missing days are blank, not zero.'],
  });
  const lines = preamble.split('\r\n');
  assert.equal(lines[0], 'range,2026-12-01..2026-12-07');
  assert.equal(lines[1], 'currency,INR');
  assert.equal(lines[2], 'valuationBasis,API-equivalent not actual expenditure');
  assert.equal(lines[3], 'privacyMode,on');
  assert.equal(lines[4], 'limitations,Missing days are blank, not zero.');
  assert.equal(exportPreamble({
    from: '2026-12-01', to: '2026-12-01', currency: 'USD', privacy: false,
    valuationBasis: 'x', limitations: [],
  }).includes('privacyMode,off'), true);
});

test('unusual usage is withheld without a real baseline and reported only for a material spike', () => {
  const day = (name: string, tokens: number | null): ObservedDay => ({ day: name, tokens, value: null });
  const flat = ['01', '02', '03', '04', '05', '06', '07'].map((d) => day(`2026-12-${d}`, 1_000));
  assert.equal(unusualUsageInsight(flat), null);
  assert.equal(unusualUsageInsight(flat.slice(0, 6)), null, 'six known days is not enough');

  const spike = [...flat.slice(0, 6), day('2026-12-07', 9_000)];
  const insight = unusualUsageInsight(spike);
  assert.equal(insight?.id, 'unusual-usage');
  assert.match(insight?.fact ?? '', /2026-12-07/);
  assert.match(insight?.fact ?? '', /9\.0x/);
  assert.equal(insight?.action, 'usage');

  // Missing days are excluded, not counted as zero: five known days plus one
  // missing and one spike is only six known days, so the insight is withheld.
  const withMissing = [...flat.slice(0, 5), day('2026-12-07', null), day('2026-12-08', 5_000)];
  assert.equal(unusualUsageInsight(withMissing), null, 'seven known days still required after exclusions');

  // A zero median cannot produce a ratio.
  const zeroBaseline = [0, 0, 0, 0, 0, 0, 500].map((tokens, index) => day(`2026-11-0${index + 1}`, tokens));
  assert.equal(unusualUsageInsight(zeroBaseline), null);
});
