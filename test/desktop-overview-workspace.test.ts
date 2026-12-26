import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { defaultDesktopSettings } from '../src/desktop/settings.ts';
import { buildNeonViewModel, DEFAULT_GLOBAL_FILTERS, type NeonSourceData } from '../src/desktop/shared/neon-adapter.ts';
import { defaultLayout, moveWidget, toggleWidget } from '../src/desktop/shared/command-center.ts';
import { ROI_FEE, ROI_VALUE, roiPeriodLabel } from '../src/desktop/shared/overview-subscription-kpis.ts';
import type { SubscriptionReading } from '../src/desktop/shared/subscription-ledger-types.ts';
import { known, notProvided } from '../src/domain/availability.ts';
import { dashboardSnapshot, quotaSnapshot, tokens, usageSummary } from './helpers/dashboard.ts';

const hook = registerHooks({ load(url, context, nextLoad) {
  if (!url.endsWith('.tsx')) return nextLoad(url, context);
  const loaded = nextLoad(url, { ...context, format: 'module' });
  const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source as Uint8Array);
  return { format: 'module', shortCircuit: true, source: ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext },
  }).outputText };
} });
const [{ OverviewWorkspace, LocalDaySummary }, { ModelsWorkspace }, { CostWorkspace }, { UsageWorkspace }, { InspectorDrawer }] = await Promise.all([
  import('../src/desktop/renderer/workspaces/OverviewWorkspace.tsx'),
  import('../src/desktop/renderer/workspaces/ModelsWorkspace.tsx'),
  import('../src/desktop/renderer/workspaces/CostWorkspace.tsx'),
  import('../src/desktop/renderer/workspaces/UsageWorkspace.tsx'),
  import('../src/desktop/renderer/neon/InspectorDrawer.tsx'),
]).finally(() => hook.deregister());

const range = { from: '2026-09-22', to: '2026-09-28' };
const subscription = { id: 'sub-1', provider: 'Claude Subscription', plan: 'Max', accountLabel: 'Account', createdAt: '2026-09-01T00:00:00.000Z', source: 'manual' } as const;
const input = (overrides: Partial<NeonSourceData> = {}): NeonSourceData => ({
  snapshot: dashboardSnapshot(),
  settings: defaultDesktopSettings({ offline: true }),
  range,
  refreshState: { status: 'ok' },
  credentials: [], apiAccounts: [], subscriptionLedger: { subscriptions: [], readings: [] },
  legacySubscriptions: [], modelPricing: null, chatGptActivity: null, t3CodeGrok: null, appInfo: null,
  desktopCapabilitiesAvailable: false, filters: DEFAULT_GLOBAL_FILTERS,
  ...overrides,
});
const renderOverview = (overrides?: Partial<NeonSourceData>, props?: Partial<Parameters<typeof OverviewWorkspace>[0]>) => renderToStaticMarkup(createElement(OverviewWorkspace, {
  vm: buildNeonViewModel(input(overrides)), isDark: false, density: 'comfortable', quotaAlertThreshold: 80,
  onNavigate: () => {}, onInspect: () => {}, ...props,
}));

test('an empty subscription ledger leaves only the two compact subscription KPIs', () => {
  for (const subscriptions of [[], [subscription]]) {
    const html = renderOverview({ subscriptionLedger: { subscriptions, readings: [] } });
    assert.equal([...html.matchAll(/>Subscription ROI</gi)].length, 1);
    assert.equal([...html.matchAll(/>Quota Availability</gi)].length, 1);
    assert.doesNotMatch(html, /ROI unavailable|Quota availability chart/);
  }
});

test('comparable fees and value retain the ROI breakdown without an empty quota panel', () => {
  const reading = (metricLabel: string, value: number): SubscriptionReading => ({
    id: metricLabel, subscriptionId: subscription.id, metricLabel, value, windowLabel: roiPeriodLabel(range),
    measure: 'used', unit: 'USD', observedAt: '2026-09-28T09:00:00.000Z', evidence: 'manually_recorded',
  });
  const html = renderOverview({ subscriptionLedger: { subscriptions: [subscription], readings: [reading(ROI_FEE, 10), reading(ROI_VALUE, 60)] } });
  assert.match(html, /6\.0× · 1\/1 profiles/);
  assert.match(html, /Recorded fee USD 10/);
  assert.equal([...html.matchAll(/>Quota Availability</gi)].length, 1);
});

test('a recorded but stale quota window shows quota detail without creating an empty ROI panel', () => {
  const html = renderOverview({ snapshot: dashboardSnapshot({ providerState: { quotas: [quotaSnapshot()], balances: [] } }) });
  assert.match(html, /Quota availability chart/);
  assert.match(html, />Unknown<\/div><div[^>]*>1<\/div>/);
  assert.equal([...html.matchAll(/>Subscription ROI</gi)].length, 1);
});

test('Overview puts ranking and effort diagnostics behind labeled info controls', () => {
  const html = renderOverview();
  const popovers = [...html.matchAll(/<div[^>]*popover="auto"[^>]*>(.*?)<\/div>/g)];
  assert.equal(popovers.length, 2);
  assert.match(html, /aria-label="About leading model"/);
  assert.match(html, /aria-label="About Hermes recorded session effort"/);
  assert.match(popovers[0]![1]!, /No selected observation evidence/);
  assert.match(popovers[1]![1]!, /Versioned effective-request rows: 0.*Legacy isolated: 0/);
  const summary = html.replace(/<div[^>]*popover="auto"[^>]*>.*?<\/div>/g, '');
  assert.match(summary, /No session settings available/);
  assert.doesNotMatch(summary, /Versioned effective-request|Legacy isolated|No selected observation evidence/);
});

test('Overview keeps the measured model and the separate session setting as primary values', () => {
  const snapshot = dashboardSnapshot({
    localUsage: usageSummary({ observations: [{
      date: range.to, agent: 'hermes', sourceId: 'hermes-statedb', provider: known('anthropic'), channel: notProvided(),
      model: known('claude-sonnet-4'), account: notProvided(), tokens: tokens({ total: known(7) }),
      estimatedCostUsd: notProvided(), actualCostUsd: notProvided(),
    }] }),
    reasoningConfig: [{ model: 'other-model', effort: 'high', sessions: 3 }],
  });
  const html = renderOverview({ snapshot });
  assert.match(html, />claude-sonnet-4<\/button>/);
  assert.match(html, />7 measured tokens · anthropic<\/p>/);
  assert.match(html, />high<\/button>/);
  assert.match(html, />3 of 3 eligible sessions have settings<\/p>/);
});

test('reasoning counters and cache reads remain visible without inventing an effort setting or savings', () => {
  const snapshot = dashboardSnapshot({ localUsage: usageSummary({ observations: [{
    date: range.to, agent: 'hermes', sourceId: 'hermes-statedb', provider: known('anthropic'), channel: notProvided(),
    model: known('unpriced-fixture-model'), account: notProvided(),
    tokens: tokens({ total: known(243), reasoning: known(43), cacheRead: known(100) }),
    estimatedCostUsd: notProvided(), actualCostUsd: notProvided(),
  }] }) });
  const vm = buildNeonViewModel(input({ snapshot }));
  const props = { vm, isDark: false, density: 'comfortable', onInspect: () => {} } as const;
  const models = renderToStaticMarkup(createElement(ModelsWorkspace, {
    ...props, modelPricing: null, offline: true, desktopCapabilitiesAvailable: false,
  }));
  assert.match(models, /Reasoning Tokens/);
  assert.match(models, />43<\/td>/);
  assert.match(models, /No Hermes session settings in this scope/);
  assert.equal(vm.hermesSessionEffort, null);
  assert.equal(vm.costBilling.estimatedCacheSavings.usd, null);
  const costs = renderToStaticMarkup(createElement(CostWorkspace, props));
  assert.match(costs, /100 cache-read tokens reported.*No matching input\/cache rates/);
});

test('layout controls stay in a closed dialog and are omitted without a save callback', () => {
  assert.doesNotMatch(renderOverview(), /Edit dashboard layout|Reset layout/);
  const html = renderOverview(undefined, { onLayout: () => {} });
  assert.match(html, /aria-label="Edit dashboard layout"/);
  const dialog = /<dialog([^>]*)>(.*?)<\/dialog>/.exec(html);
  assert.ok(dialog);
  assert.doesNotMatch(dialog[1]!, /\bopen\b/);
  assert.match(dialog[2]!, /Move Model and effort up/);
  assert.match(dialog[2]!, /Reset layout/);
  assert.doesNotMatch(html.replace(dialog[0], ''), /Reset layout|Move Model and effort up/);
});

test('saved layout changes affect the actual section order and visibility', () => {
  const layout = moveWidget(moveWidget(defaultLayout(), 'intelligence', -1), 'intelligence', -1);
  const html = renderOverview(undefined, { layout });
  assert.ok(html.indexOf('Leading model by measured tokens') < html.indexOf('Reported Usage Tokens'));
  assert.doesNotMatch(renderOverview(undefined, { layout: toggleWidget(layout, 'intelligence') }), /Hermes recorded session effort/);
});

test('launch selects Today and still offers 7D, 30D, 90D, and Custom', () => {
  const app = readFileSync(new URL('../src/desktop/renderer/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /fixtureRange \? 'custom' : 'today'/);
  assert.equal([...app.matchAll(/presetRange\('today', new Date\(\)/g)].length, 2);
  assert.equal([...app.matchAll(/presetRange\('30d'/g)].length, 0);
  assert.match(app, /\{ id: '7d', label: '7D' \}/);
  assert.match(app, /\{ id: '30d', label: '30D' \}/);
  assert.match(app, /\{ id: '90d', label: '90D' \}/);
  assert.match(app, /\{ id: 'custom', label: 'Custom' \}/);
});

test('the today banner names the local day and the midnight reset', () => {
  const app = readFileSync(new URL('../src/desktop/renderer/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /<LocalDaySummary day=\{range\.from\} timeZone=\{appInfo\?\.timeZone\}/);
  assert.match(app, /rangeSummary=\{localDaySummary\}/);
  assert.match(app, /title: 'Local calendar day\. Resets at 12:00 AM\.'/);
  assert.doesNotMatch(app, /Rolling 24 hours|rolling24h:\s*true/);
  const html = renderToStaticMarkup(createElement(LocalDaySummary, { day: '2026-12-14', isDark: false, timeZone: 'Asia/Kolkata' }));
  assert.match(html, /Today · 2026-12-14 \(resets at 12:00 AM IST\)/);
  assert.doesNotMatch(html, /Rolling 24 hours|Only usage confirmed within this window/);
});

test('Kiro credit-only rows render as credits, never as blank or $0.00', () => {
  const credits = known(135.4);
  const snapshot = dashboardSnapshot({ localUsage: usageSummary({
    observations: [{
      date: range.to, agent: 'kiro', sourceId: 'kiro-local', provider: known('anthropic'), channel: notProvided(),
      model: known('claude-sonnet-4.5'), account: notProvided(), tokens: tokens(),
      estimatedCostUsd: notProvided(), actualCostUsd: notProvided(), credits,
    }],
    recentSessions: [{
      sessionKey: 'kiro-local|kiro|sess_k1', sessionId: 'sess_k1', agent: 'kiro', sourceId: 'kiro-local',
      provider: known('anthropic'), models: ['claude-sonnet-4.5'], account: notProvided(), date: range.to,
      startedAt: '2026-09-28T08:00:00.000Z', endedAt: '2026-09-28T08:30:00.000Z', recordedAt: '2026-09-28T09:00:00.000Z',
      durationMs: 1_800_000, tokens: tokens(), estimatedCostUsd: notProvided(), actualCostUsd: notProvided(), credits,
    }],
  }) });
  const vm = buildNeonViewModel(input({ snapshot }));
  const kiro = vm.agents.find((agent) => agent.agent === 'kiro')!;
  assert.deepEqual(kiro.tokens.credits, credits);
  assert.equal(kiro.tokens.actualCostUsd.state, 'not_provided', 'credits never become USD');
  assert.equal(kiro.tokens.estimatedCostUsd.state, 'not_provided');
  assert.equal(kiro.apiEquivUsd, null, 'no API-equivalent price without token counters');
  assert.deepEqual(vm.sessions[0]?.credits, credits);
  assert.equal(vm.totals.actualCostUsd.state, 'not_provided');

  const html = renderOverview({ snapshot });
  assert.equal([...html.matchAll(/135\.4 credits/g)].length, 3, 'credits lane, agent list and recent sessions');
  assert.doesNotMatch(html, /\$0\.00/);

  const props = { vm, isDark: false, density: 'comfortable', onInspect: () => {} } as const;
  const usage = renderToStaticMarkup(createElement(UsageWorkspace, {
    ...props, snapshot, chatGptActivity: null, t3CodeGrok: null, desktopCapabilitiesAvailable: false,
  }));
  const models = renderToStaticMarkup(createElement(ModelsWorkspace, {
    ...props, modelPricing: null, offline: true, desktopCapabilitiesAvailable: false,
  }));
  const inspected = renderToStaticMarkup(createElement(InspectorDrawer, {
    item: { type: 'model', data: vm.models[0]! }, isDark: false, density: 'comfortable', currency: 'INR', onClose: () => {},
  }));
  assert.match(usage, /aria-label="Kiro credits".*135\.4 credits.*Not converted to money/);
  assert.match(models, />Credits<.*135\.4 credits/);
  assert.match(inspected, /Recorded Credits<\/span><span[^>]*>135\.4 credits/);
  for (const page of [usage, models, inspected]) assert.doesNotMatch(page, /[$₹]\s?135/);
  assert.doesNotMatch(renderOverview(), /Kiro credits/, 'no lane without recorded credits');
});