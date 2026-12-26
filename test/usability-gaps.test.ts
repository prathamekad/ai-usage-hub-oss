import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { known, notProvided } from '../src/domain/availability.ts';
import { tokenCounts } from '../src/domain/tokens.ts';
import {
  estimateApiEquivalentCost,
  estimateApiEquivalentModelCost,
  installManualModelRates,
} from '../src/metrics/api-equivalent-cost.ts';
import type { FileIo } from '../src/desktop/atomic-file.ts';
import { createDesktopSettingsStore } from '../src/desktop/settings-store.ts';
import { buildNeonViewModel, DEFAULT_GLOBAL_FILTERS, type NeonSourceData } from '../src/desktop/shared/neon-adapter.ts';
import type { ExchangeRateProvenance } from '../src/desktop/shared/currency.ts';
import { quotaAvailability, roiPeriodLabel, subscriptionRoi } from '../src/desktop/shared/overview-subscription-kpis.ts';
import { quickPlanReadings, QUICK_PLANS } from '../src/desktop/shared/subscription-quick-setup.ts';
import type { SubscriptionProfile, SubscriptionReading } from '../src/desktop/shared/subscription-ledger-types.ts';
import { defaultDesktopSettings } from '../src/desktop/settings.ts';
import { dashboardSnapshot, tokens, usageSummary } from './helpers/dashboard.ts';

const fx: ExchangeRateProvenance = {
  baseCurrency: 'USD', quoteCurrency: 'INR', rate: null, status: 'unavailable', source: 'none',
  ageDays: null, isStale: false, disclaimer: 'unused',
};

const UNPRICED = [
  'gemini-4-hydrogen-tiered-high',
  'gemini-4-hydrogen-tiered-xhigh',
  'deepseek-v4.1-flash-uncensored',
] as const;

const row = (label: string) => ({
  label,
  tokens: tokenCounts({
    input: known(1_000_000),
    cacheRead: known(0),
    cacheWrite: known(0),
    output: known(1_000_000),
    reasoning: known(0),
    total: known(2_000_000),
  }),
});

test('live unpriced model ids stay unpriced until a persisted manual rate is installed', async () => {
  installManualModelRates([]);
  const before = estimateApiEquivalentCost(UNPRICED.map(row));
  assert.deepEqual([...before.unpricedModels].sort(), [...UNPRICED].sort());
  assert.equal(before.complete, false);
  assert.equal(before.pricedModels, 0);
  for (const label of UNPRICED) {
    const model = estimateApiEquivalentModelCost(row(label));
    assert.equal(model.priced, false);
    assert.equal(model.unpricedReason, 'unknown_model');
    assert.equal(model.registryKind, undefined);
  }

  const files = new Map<string, Buffer>();
  const io: FileIo = {
    async readText(file) { return files.get(file)?.toString('utf8'); },
    async readBytes(file) { return files.get(file); },
    async writeBytes(file, data) { files.set(file, Buffer.from(data)); },
    async rename(from, to) {
      const data = files.get(from);
      if (!data) throw new Error('missing');
      files.delete(from);
      files.set(to, data);
    },
    async mkdir() {},
    async remove(file) { files.delete(file); },
  };
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'aiuh-manual-rate-')), 'settings');
  const store = createDesktopSettingsStore({ dataDir: dir, io, defaults: { offline: false } });
  await store.load();
  const saved = await store.update({
    manualModelPrices: Object.fromEntries(UNPRICED.map((model) => [model, {
      inputUsdPer1M: 1.5,
      cacheReadUsdPer1M: 0.15,
      outputUsdPer1M: 6,
      effectiveDate: '2026-12-14',
      note: 'operator supplied',
    }])),
  });
  const reloaded = createDesktopSettingsStore({ dataDir: dir, io, defaults: { offline: false } });
  const readback = await reloaded.load();
  assert.equal(readback.usedDefaults, false);
  for (const model of UNPRICED) {
    assert.equal(readback.settings.manualModelPrices?.[model]?.outputUsdPer1M, 6);
    assert.equal(saved.manualModelPrices?.[model]?.inputUsdPer1M, 1.5);
  }

  installManualModelRates(UNPRICED.map((model) => ({
    model,
    inputUsdPer1M: readback.settings.manualModelPrices![model]!.inputUsdPer1M,
    cacheReadUsdPer1M: readback.settings.manualModelPrices![model]!.cacheReadUsdPer1M,
    outputUsdPer1M: readback.settings.manualModelPrices![model]!.outputUsdPer1M,
    effectiveDate: readback.settings.manualModelPrices![model]!.effectiveDate,
    ...(readback.settings.manualModelPrices![model]!.note ? { note: readback.settings.manualModelPrices![model]!.note } : {}),
  })));
  try {
    const after = estimateApiEquivalentCost(UNPRICED.map(row), { referenceDate: '2026-12-14' });
    assert.deepEqual(after.unpricedModels, []);
    assert.equal(after.complete, true);
    assert.equal(after.pricedModels, UNPRICED.length);
    assert.equal(after.coverageShare.state, 'known');
    if (after.coverageShare.state === 'known') assert.equal(after.coverageShare.value, 1);
    for (const label of UNPRICED) {
      const model = estimateApiEquivalentModelCost(row(label), { referenceDate: '2026-12-14' });
      assert.equal(model.priced, true);
      assert.equal(model.registryKind, 'manual');
      assert.match(model.source ?? '', /^Manual override/);
    }
  } finally {
    installManualModelRates([]);
  }
});

test('a quick plan records a manual fee and a fresh quota check without inventing API value', () => {
  const preset = QUICK_PLANS.find((item) => item.key === 'claude');
  assert.ok(preset);
  const range = { from: '2026-12-01', to: '2026-12-14' };
  const readings = quickPlanReadings({
    subscriptionId: 'sub-claude',
    currency: 'INR',
    fee: 2000,
    quotaUsedPercent: 40,
    periodLabel: roiPeriodLabel(range),
  }).map((input, index): SubscriptionReading => ({
    ...input,
    id: `reading-${index}`,
    observedAt: '2026-12-14T10:00:00.000Z',
    evidence: 'manually_recorded',
  }));
  assert.equal(readings.some((item) => item.metricLabel === 'Subscription API value'), false);
  const profile: SubscriptionProfile = {
    id: 'sub-claude', provider: preset.provider, plan: preset.plan, accountLabel: preset.accountLabel,
    createdAt: '2026-12-01T00:00:00.000Z', source: 'manual',
  };
  const roi = subscriptionRoi([profile], readings, range, fx, false);
  assert.equal(roi.ratio, null);
  assert.match(roi.reason, /fee and API value/);
  const now = Date.parse('2026-12-14T10:05:00.000Z');
  const quota = quotaAvailability([], [{ profile, allReadings: readings }], 80, now);
  assert.equal(quota.source, 'manual');
  assert.equal(quota.ready, 1);
  assert.equal(quota.total, 1);

  const valued = quickPlanReadings({
    subscriptionId: 'sub-claude',
    currency: 'INR',
    fee: 2000,
    apiValue: 8000,
    periodLabel: roiPeriodLabel(range),
  }).map((input, index): SubscriptionReading => ({
    ...input, id: `valued-${index}`, observedAt: '2026-12-14T10:00:00.000Z', evidence: 'manually_recorded',
  }));
  const compared = subscriptionRoi([profile], valued, range, fx, false);
  assert.equal(compared.ratio, 4);
  assert.equal(compared.currency, 'INR');
  assert.equal(compared.spendAmount, 2000);
  assert.equal(compared.valueAmount, 8000);
});

const hook = registerHooks({ load(url, context, nextLoad) {
  if (!url.endsWith('.tsx')) return nextLoad(url, context);
  const loaded = nextLoad(url, { ...context, format: 'module' });
  const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source as Uint8Array);
  return { format: 'module', shortCircuit: true, source: ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext },
  }).outputText };
} });
const [{ ModelsWorkspace }, { CostWorkspace }, { SubscriptionsWorkspace }] = await Promise.all([
  import('../src/desktop/renderer/workspaces/ModelsWorkspace.tsx'),
  import('../src/desktop/renderer/workspaces/CostWorkspace.tsx'),
  import('../src/desktop/renderer/workspaces/SubscriptionsWorkspace.tsx'),
]).finally(() => hook.deregister());

const range = { from: '2026-12-01', to: '2026-12-14' };
const source = (overrides: Partial<NeonSourceData> = {}): NeonSourceData => ({
  snapshot: dashboardSnapshot({ localUsage: usageSummary({ observations: UNPRICED.map((model) => ({
    date: range.to, agent: 'antigravity', sourceId: 'antigravity-native', provider: known('google'), channel: notProvided(),
    model: known(model), account: notProvided(),
    tokens: tokens({ input: known(10), cacheRead: known(0), cacheWrite: known(0), output: known(10), reasoning: known(0), total: known(20) }),
    estimatedCostUsd: notProvided(), actualCostUsd: notProvided(),
  })) }) }),
  settings: defaultDesktopSettings({ offline: true }),
  range,
  refreshState: { status: 'ok' },
  credentials: [], apiAccounts: [], subscriptionLedger: { subscriptions: [], readings: [] },
  legacySubscriptions: [], modelPricing: null, chatGptActivity: null, t3CodeGrok: null, appInfo: null,
  desktopCapabilitiesAvailable: true, filters: DEFAULT_GLOBAL_FILTERS,
  ...overrides,
});

test('unpriced model rows offer an inline manual rate action in Cost and Models', () => {
  const vm = buildNeonViewModel(source());
  assert.equal(vm.models.filter((model) => !model.pricingKnown).length, UNPRICED.length);
  const props = { vm, isDark: false, density: 'comfortable' as const, onInspect: () => {}, onSaveManualModelPrice: async () => {} };
  const models = renderToStaticMarkup(createElement(ModelsWorkspace, {
    ...props, modelPricing: null, offline: true, desktopCapabilitiesAvailable: true,
  }));
  const costs = renderToStaticMarkup(createElement(CostWorkspace, props));
  for (const html of [models, costs]) {
    assert.equal([...html.matchAll(/Set manual rate/g)].length, UNPRICED.length);
  }
  assert.match(readFileSync(new URL('../src/desktop/renderer/pages/SettingsPage.tsx', import.meta.url), 'utf8'), /Manual model rates/);
  assert.match(readFileSync(new URL('../src/desktop/renderer/pages/SettingsPage.tsx', import.meta.url), 'utf8'), /Start AI Usage Hub minimized to tray on Windows sign-in/);
});

test('subscription quick setup is one compact action and keeps the existing profile control', () => {
  const vm = buildNeonViewModel(source());
  const html = renderToStaticMarkup(createElement(SubscriptionsWorkspace, {
    vm, desktopCapabilitiesAvailable: true, isDark: false, density: 'comfortable',
    onCreateProfile: async () => ({ id: 'new', provider: 'Claude', plan: 'Monthly', accountLabel: 'Claude', createdAt: '2026-12-14T00:00:00.000Z', source: 'manual' as const }),
    onAddReading: async () => {},
  }));
  assert.match(html, /Save monthly plan/);
  assert.match(html, /ChatGPT\/Codex/);
  assert.match(html, /Add Subscription Profile/);
  assert.doesNotMatch(html, /API value is assumed|estimated fee/);
});
