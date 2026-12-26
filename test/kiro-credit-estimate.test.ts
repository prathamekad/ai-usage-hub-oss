/**
 * Opt-in Kiro credit -> API-equivalent USD estimate: off by default, strictly
 * validated, documented math, and never a token or measured-USD value.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadDashboardSnapshot } from '../src/application/dashboard.ts';
import { KiroLocalCollector } from '../src/collectors/kiro/collector.ts';
import { known, notProvided, unknown } from '../src/domain/availability.ts';
import type { UsageRecord } from '../src/domain/records.ts';
import { tokenCounts } from '../src/domain/tokens.ts';
import {
  defaultDesktopSettings,
  INVALID_SETTINGS_PATCH,
  kiroCreditEstimationSettings,
  parseDesktopSettingsFile,
  parseDesktopSettingsPatch,
  publicDesktopSettings,
} from '../src/desktop/settings.ts';
import type { DesktopSettingsV1 } from '../src/desktop/settings.ts';
import { buildNeonViewModel, DEFAULT_GLOBAL_FILTERS } from '../src/desktop/shared/neon-adapter.ts';
import {
  DEFAULT_KIRO_CREDIT_ESTIMATION,
  estimateKiroCreditUsd,
  kiroCreditEstimateLabel,
  kiroCreditRate,
} from '../src/metrics/kiro-credit-estimate.ts';
import type { KiroCreditEstimationSettings } from '../src/metrics/kiro-credit-estimate.ts';
import { openDatabase } from '../src/storage/db.ts';
import { ingestRecords } from '../src/storage/ingest.ts';

const DAY = '2026-02-10';
const RECORDED_AT = '2026-03-01T00:00:00.000Z';
const calibrated: KiroCreditEstimationSettings = { ...DEFAULT_KIRO_CREDIT_ESTIMATION, enabled: true };
const flat: KiroCreditEstimationSettings = { ...calibrated, mode: 'usd_per_credit' };
const near = (actual: number | null | undefined, expected: number, label?: string): void => {
  assert.ok(actual !== null && actual !== undefined && Math.abs(actual - expected) < 1e-12, `${label ?? ''} ${actual} != ${expected}`);
};

test('estimation is off by default and absent from the stored v1 defaults', () => {
  assert.deepEqual(DEFAULT_KIRO_CREDIT_ESTIMATION, { enabled: false, mode: 'cache_calibrated', usdPerCredit: 0.04, cacheHitRate: 0.9 });
  const defaults = defaultDesktopSettings({ offline: false });
  assert.equal('kiroCreditEstimation' in defaults, false);
  assert.deepEqual(kiroCreditEstimationSettings(defaults), DEFAULT_KIRO_CREDIT_ESTIMATION);
});

test('usd_per_credit mode multiplies credits by the configured flat rate for every model', () => {
  for (const model of ['claude-opus-5.5', 'claude-sonnet-5.6', 'auto', undefined]) {
    const { usd, rate } = estimateKiroCreditUsd(100, model, flat);
    near(usd, 4, String(model));
    assert.equal(rate.basis, 'usd_per_credit');
  }
  near(estimateKiroCreditUsd(100, 'claude-opus-5.5', { ...flat, usdPerCredit: 0.02 }).usd, 2);
  assert.equal(kiroCreditEstimateLabel('usd_per_credit', flat), 'Est. from Kiro credits ($0.04/cr)');
});

test('cache_calibrated mode at 90% cache scales Opus and Sonnet credits by pinned Anthropic rates', () => {
  // Opus 5.5 pinned: input $4, cache read $0.20, output $20 per 1M; 15:1 input:output.
  // (15 * (0.9 * 0.20 + 0.1 * 4) + 20) / (15 * 4 + 20) = 28.7 / 80
  const opus = kiroCreditRate('claude-opus-5.5', calibrated);
  near(opus.usdPerCredit, 0.04 * (28.7 / 80), 'opus');
  assert.deepEqual([opus.basis, opus.referenceModel], ['cache_calibrated', 'claude-opus-5.5']);
  // Sonnet uses the pinned Sonnet 5.5 card: input $2, cache read $0.20, output $10.
  // (15 * (0.9 * 0.20 + 0.1 * 2) + 10) / (15 * 2 + 10) = 15.7 / 40
  const sonnet = kiroCreditRate('claude-sonnet-5.6', calibrated);
  near(sonnet.usdPerCredit, 0.04 * (15.7 / 40), 'sonnet');
  assert.deepEqual([sonnet.basis, sonnet.referenceModel], ['cache_calibrated', 'claude-sonnet-5.5']);
  near(estimateKiroCreditUsd(100, 'claude-opus-5.5', calibrated).usd, 1.435);
  near(estimateKiroCreditUsd(50, 'claude-sonnet-5.6', calibrated).usd, 0.785);
  assert.equal(kiroCreditEstimateLabel('cache_calibrated', calibrated), 'Est. from Kiro credits (90% cache)');
});

test('cache_calibrated falls back to the flat rate for other models and agrees with it at 0% cache', () => {
  const fallback = kiroCreditRate('auto', calibrated);
  assert.deepEqual(fallback, { usdPerCredit: 0.04, basis: 'usd_per_credit' });
  assert.deepEqual(kiroCreditRate(undefined, calibrated), fallback);
  near(kiroCreditRate('claude-opus-5.5', { ...calibrated, cacheHitRate: 0 }).usdPerCredit, 0.04);
});

test('settings patches validate ranges and merge partial updates over the defaults', () => {
  const base = defaultDesktopSettings({ offline: false });
  const enabled = parseDesktopSettingsPatch({ kiroCreditEstimation: { enabled: true } }, base);
  assert.deepEqual(enabled.kiroCreditEstimation, calibrated);
  const tuned = parseDesktopSettingsPatch({ kiroCreditEstimation: { cacheHitRate: 0.99, usdPerCredit: 10 } }, enabled);
  assert.deepEqual(tuned.kiroCreditEstimation, { ...calibrated, cacheHitRate: 0.99, usdPerCredit: 10 });
  assert.deepEqual(parseDesktopSettingsPatch({ kiroCreditEstimation: { usdPerCredit: 0, cacheHitRate: 0 } }, base).kiroCreditEstimation,
    { ...DEFAULT_KIRO_CREDIT_ESTIMATION, usdPerCredit: 0, cacheHitRate: 0 });
  assert.deepEqual(parseDesktopSettingsPatch({ theme: 'dark' }, tuned).kiroCreditEstimation, tuned.kiroCreditEstimation, 'unrelated patches keep it');
  for (const bad of [
    { cacheHitRate: 1 },
    { cacheHitRate: 0.995 },
    { cacheHitRate: -0.01 },
    { cacheHitRate: '0.9' },
    { usdPerCredit: 10.01 },
    { usdPerCredit: -0.01 },
    { usdPerCredit: Number.POSITIVE_INFINITY },
    { mode: 'per_token' },
    { enabled: 'yes' },
    { extra: true },
  ]) {
    assert.throws(() => parseDesktopSettingsPatch({ kiroCreditEstimation: bad }, base), new RegExp(INVALID_SETTINGS_PATCH), JSON.stringify(bad));
  }
  assert.throws(() => parseDesktopSettingsPatch({ kiroCreditEstimation: null }, base), new RegExp(INVALID_SETTINGS_PATCH));
});

test('a stored setting must be complete and in range, and round-trips through the public copy', () => {
  const base = defaultDesktopSettings({ offline: false });
  const stored = { ...base, kiroCreditEstimation: { ...flat, usdPerCredit: 0.02 } };
  const loaded = parseDesktopSettingsFile(JSON.parse(JSON.stringify(stored)) as unknown, { offline: false });
  assert.equal(loaded.usedDefaults, false);
  assert.deepEqual(publicDesktopSettings(loaded.settings), stored);
  for (const bad of [{ enabled: true }, { ...flat, cacheHitRate: 1.5 }, { ...flat, usdPerCredit: 11 }]) {
    const result = parseDesktopSettingsFile({ ...base, kiroCreditEstimation: bad }, { offline: false });
    assert.equal(result.usedDefaults, true, JSON.stringify(bad));
  }
});

const usageSummary = (executionId: string, timestamp: string, credits: number) => ({
  timestamp,
  payload: { type: 'usage_summary', executionId, promptTurnSummaries: [{ unit: 'credit', usage: credits }] },
});

/** Token-measured row on a priced model from another agent, to prove the measured lane is untouched. */
const measuredRecord: UsageRecord = {
  sourceId: 'ccusage',
  collectorId: 'ccusage',
  collectorPriority: 20,
  agent: 'claude',
  provider: unknown(),
  channel: notProvided(),
  model: known('gpt-5.6-sol'),
  account: notProvided(),
  grain: 'daily',
  periodKey: DAY,
  sessionId: notProvided(),
  project: null,
  tokens: tokenCounts({ input: known(1_000_000), cacheRead: known(0), cacheWrite: known(0), output: known(0), reasoning: known(0), total: known(1_000_000) }),
  actualCost: null,
  estimatedCost: null,
  provenance: 'reconstructed_local',
  confidence: 'high',
  timestamps: { recordedAt: RECORDED_AT },
  rawHash: 'measured-gpt-5.6-sol',
};

const kiroSnapshot = async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aiuh-kiro-estimate-'));
  try {
    const home = path.join(root, 'home');
    const session = (id: string, modelId: string, credits: number): void => {
      const directory = path.join(home, '.kiro', 'sessions', 'a1b2c3d4e5f60718', id);
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, 'session.json'), JSON.stringify({ modelId }));
      writeFileSync(path.join(directory, 'messages.jsonl'), `${JSON.stringify(usageSummary(`${id}-e1`, `${DAY}T08:00:05.000Z`, credits))}\n`);
    };
    session('sess_opus', 'claude-opus-5.5', 100);
    session('sess_sonnet', 'claude-sonnet-5.6', 50);
    session('sess_auto', 'auto', 10);
    const history = await new KiroLocalCollector({ recordedAt: RECORDED_AT }).collect({ home, timeZone: 'UTC' });
    assert.equal(history.status, 'ok');
    const handle = openDatabase({ file: ':memory:' });
    try {
      ingestRecords(handle.db, [...history.data, measuredRecord]);
      return loadDashboardSnapshot(handle.db, { from: DAY, to: DAY }, { timeZone: 'UTC' });
    } finally {
      handle.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const view = (snapshot: Awaited<ReturnType<typeof kiroSnapshot>>, settings: DesktopSettingsV1) => buildNeonViewModel({
  snapshot, settings, range: { from: DAY, to: DAY }, refreshState: { status: 'idle' }, credentials: [], apiAccounts: [],
  subscriptionLedger: null, legacySubscriptions: [], modelPricing: null, exchangeRate: null, chatGptActivity: null,
  t3CodeGrok: null, appInfo: null, desktopCapabilitiesAvailable: true, filters: DEFAULT_GLOBAL_FILTERS,
});

test('disabled estimation leaves every token and USD total exactly as before', async () => {
  const snapshot = await kiroSnapshot();
  const base = defaultDesktopSettings({ offline: false });
  const off = view(snapshot, base);
  const explicitOff = view(snapshot, { ...base, kiroCreditEstimation: { ...calibrated, enabled: false } });
  assert.equal(off.costBilling.kiroCreditEstimate, null);
  assert.equal(off.models.some((m) => 'kiroCreditEstimate' in m), false);
  assert.deepEqual(explicitOff, off);
  near(off.totals.credits.state === 'known' ? off.totals.credits.value : null, 160);
  near(off.costBilling.apiEquivalent.estimateUsd, 4, 'gpt-5.6-sol 1M input at $4');
  for (const model of off.models.filter((m) => m.agents.includes('kiro'))) {
    assert.equal(model.tokens.total.state, 'not_provided');
    assert.equal(model.apiEquivUsd, null);
  }
});

test('enabled estimation adds labeled credit-derived USD beside, never into, the measured lane', async () => {
  const snapshot = await kiroSnapshot();
  const base = defaultDesktopSettings({ offline: false });
  const off = view(snapshot, base);
  const on = view(snapshot, parseDesktopSettingsPatch({ kiroCreditEstimation: { enabled: true } }, base));
  const byModel = new Map(on.models.map((m) => [m.model, m] as const));
  near(byModel.get('claude-opus-5.5')?.kiroCreditEstimate?.usd, 1.435, 'opus');
  near(byModel.get('claude-sonnet-5.6')?.kiroCreditEstimate?.usd, 0.785, 'sonnet');
  near(byModel.get('auto')?.kiroCreditEstimate?.usd, 0.4, 'flat fallback');
  assert.equal(byModel.get('claude-opus-5.5')?.kiroCreditEstimate?.label, 'Est. from Kiro credits (90% cache)');
  assert.equal(byModel.get('auto')?.kiroCreditEstimate?.label, 'Est. from Kiro credits ($0.04/cr)');
  assert.equal(byModel.get('gpt-5.6-sol')?.kiroCreditEstimate, undefined);

  const estimate = on.costBilling.kiroCreditEstimate;
  assert.ok(estimate);
  near(estimate.usd, 2.62);
  near(estimate.credits, 160);
  near(estimate.combinedApiEquivalentUsd, 6.62);
  assert.equal(estimate.label, 'Est. from Kiro credits (90% cache)');
  assert.deepEqual(on.costBilling.apiEquivalent, { ...off.costBilling.apiEquivalent, byModel: on.costBilling.apiEquivalent.byModel });
  assert.deepEqual(on.totals, off.totals, 'token, credit and USD totals are unchanged');
  const offApiEquiv = new Map(off.models.map((m) => [m.model, m.apiEquivUsd] as const));
  for (const model of on.models) assert.equal(model.apiEquivUsd, offApiEquiv.get(model.model), model.model);

  const flatView = view(snapshot, parseDesktopSettingsPatch({ kiroCreditEstimation: { enabled: true, mode: 'usd_per_credit' } }, base));
  near(flatView.costBilling.kiroCreditEstimate?.usd, 6.4);
  assert.equal(flatView.costBilling.kiroCreditEstimate?.label, 'Est. from Kiro credits ($0.04/cr)');
});
