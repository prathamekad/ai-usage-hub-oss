import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { known, notApplicable, notProvided, unknown } from '../src/domain/availability.ts';
import { createExchangeRateService, parseFrankfurterPayload } from '../src/desktop/exchange-rate-service.ts';
import type { FileIo } from '../src/desktop/atomic-file.ts';
import {
  defaultDesktopSettings,
  parseDesktopSettingsFile,
  parseDesktopSettingsPatch,
} from '../src/desktop/settings.ts';
import { formatMoney, resolveExchangeRate } from '../src/desktop/shared/currency.ts';
import {
  DEFAULT_GLOBAL_FILTERS,
  buildNeonViewModel,
  redactIdentifier,
} from '../src/desktop/shared/neon-adapter.ts';
import type { NeonSourceData } from '../src/desktop/shared/neon-adapter.ts';
import {
  computeTokenReconciliationDelta,
  normalizeTokensToExclusive,
} from '../src/desktop/shared/token-semantics.ts';
import {
  installManualModelRates,
  isPricingDateStale,
} from '../src/metrics/api-equivalent-cost.ts';
import { billingRecord, dashboardSnapshot, tokens, usageSummary } from './helpers/dashboard.ts';

const baseSource = (over: Partial<NeonSourceData> = {}): NeonSourceData => ({
  snapshot: dashboardSnapshot(),
  settings: defaultDesktopSettings({ offline: false }),
  range: { from: '2026-09-20', to: '2026-09-30' },
  refreshState: { status: 'ok' },
  credentials: [],
  apiAccounts: [],
  subscriptionLedger: { subscriptions: [], readings: [] },
  legacySubscriptions: [],
  modelPricing: null,
  exchangeRate: null,
  chatGptActivity: null,
  t3CodeGrok: null,
  appInfo: null,
  desktopCapabilitiesAvailable: true,
  filters: DEFAULT_GLOBAL_FILTERS,
  ...over,
});

const memoryIo = () => {
  const files = new Map<string, Buffer>();
  const io: FileIo = {
    async readText(file) {
      return files.get(file)?.toString('utf8');
    },
    async readBytes(file) {
      return files.get(file);
    },
    async writeBytes(file, data) {
      files.set(file, Buffer.from(data));
    },
    async rename(from, to) {
      const buf = files.get(from);
      if (!buf) throw new Error('ENOENT');
      files.delete(from);
      files.set(to, buf);
    },
    async mkdir() {},
    async remove(file) {
      files.delete(file);
    },
  };
  return { io, files };
};

test('M2.1 exclusive token normalization prevents double counting cached input & reasoning', () => {
  // 1. t3code-antigravity stores input=inclusive(uncached+cacheRead), output=inclusive(visible+reasoning)
  const t3Agy = normalizeTokensToExclusive(
    't3code-antigravity',
    't3code',
    tokens({
      input: known(10_000_000),
      cacheRead: known(8_000_000),
      cacheWrite: known(0),
      output: known(1_000_000),
      reasoning: known(400_000),
      total: known(11_000_000),
    }),
  );
  assert.equal(t3Agy.tokens.input.state === 'known' ? t3Agy.tokens.input.value : -1, 2_000_000);
  assert.equal(t3Agy.tokens.output.state === 'known' ? t3Agy.tokens.output.value : -1, 600_000);
  assert.equal(computeTokenReconciliationDelta(t3Agy.tokens), 0);

  // 2. codex & t3code-grok-usage store uncached input, inclusive output(visible+reasoning)
  const codexNorm = normalizeTokensToExclusive(
    'ccusage',
    'codex',
    tokens({
      input: known(3_000_000),
      cacheRead: known(7_000_000),
      cacheWrite: known(0),
      output: known(1_500_000),
      reasoning: known(500_000),
      total: known(11_500_000),
    }),
  );
  assert.equal(codexNorm.tokens.input.state === 'known' ? codexNorm.tokens.input.value : -1, 3_000_000);
  assert.equal(codexNorm.tokens.output.state === 'known' ? codexNorm.tokens.output.value : -1, 1_000_000);
  assert.equal(computeTokenReconciliationDelta(codexNorm.tokens), 0);
});

test('M2.1 Grok Build & Hermes API-equivalent valuation reconcile without double or under-billing reasoning', () => {
  // Hand-computed: grok-4.6 rates are input [2,4] (mid 3), cacheRead [0.5,1] (mid 0.75), output [6,12] (mid 9)
  // Using 1M uncached input ($3), 1M cacheRead ($0.75), 0.6M visible output + 0.4M reasoning = 1M total output ($9) => $12.75 each!
  const vm = buildNeonViewModel(
    baseSource({
      snapshot: dashboardSnapshot({
        localUsage: usageSummary({
          observations: [
            {
              date: '2026-09-25',
              agent: 'hermes',
              sourceId: 'hermes-statedb',
              provider: known('xai'),
              channel: notProvided<string>(),
              model: known('grok-4.6'),
              account: known('default'),
              tokens: tokens({
                input: known(1_000_000),
                cacheRead: known(1_000_000),
                cacheWrite: known(0),
                output: known(600_000),
                reasoning: known(400_000),
                total: known(3_000_000),
              }),
              estimatedCostUsd: notProvided<number>(),
              actualCostUsd: notProvided<number>(),
            },
            {
              date: '2026-09-26',
              agent: 't3code',
              sourceId: 't3code-grok-usage',
              provider: known('xai'),
              channel: known('grok-build'),
              model: known('grok-4.6-build'),
              account: notProvided<string>(),
              tokens: tokens({
                input: known(1_000_000),
                cacheRead: known(1_000_000),
                cacheWrite: known(0),
                output: known(1_000_000), // already includes 400k reasoning
                reasoning: known(400_000),
                total: known(3_000_000),
              }),
              estimatedCostUsd: notProvided<number>(),
              actualCostUsd: notProvided<number>(),
            },
          ],
        }),
      }),
    }),
  );

  const hermesModel = vm.models.find((m) => m.model === 'grok-4.6')!;
  const t3Model = vm.models.find((m) => m.model === 'grok-4.6-build')!;
  assert.ok(Math.abs((hermesModel.apiEquivUsd ?? 0) - 12.75) < 1e-9);
  assert.ok(Math.abs((t3Model.apiEquivUsd ?? 0) - 12.75) < 1e-9);
  assert.ok(Math.abs((vm.costBilling.apiEquivalent.estimateUsd ?? 0) - 25.5) < 1e-9);
});

test('M2.1 preserves aggregate remainder tokens in model ledger and marks partial costs + canonical decimal billing', () => {
  const vm = buildNeonViewModel(
    baseSource({
      range: { from: '2026-09-20', to: '2026-09-30' },
      snapshot: dashboardSnapshot({
        localUsage: usageSummary({
          observations: [
            {
              date: '2026-09-24',
              agent: 'opencode',
              sourceId: 'ccusage',
              provider: known('anthropic'),
              channel: notProvided<string>(),
              model: known('claude-sonnet-5'),
              account: notProvided<string>(),
              tokens: tokens({
                input: known(1_000),
                cacheRead: known(0),
                cacheWrite: known(0),
                output: known(500),
                reasoning: notProvided<number>(),
                total: known(1_500),
              }),
              estimatedCostUsd: known(0.007),
              actualCostUsd: notProvided<number>(),
            },
            {
              date: '2026-09-24',
              agent: 'opencode',
              sourceId: 'ccusage',
              provider: unknown<string>(),
              channel: notProvided<string>(),
              model: notApplicable<string>(),
              account: notProvided<string>(),
              tokens: tokens({
                input: known(0),
                cacheRead: known(0),
                cacheWrite: known(0),
                output: known(0),
                reasoning: notProvided<number>(),
                total: known(250),
              }),
              estimatedCostUsd: known(0.01),
              actualCostUsd: notProvided<number>(),
            },
            {
              date: '2026-09-25',
              agent: 'hermes',
              sourceId: 'hermes-statedb',
              provider: known('anthropic'),
              channel: notProvided<string>(),
              model: known('claude-sonnet-5'),
              account: known('default'),
              tokens: tokens({
                input: known(1_000),
                cacheRead: known(0),
                cacheWrite: known(0),
                output: known(500),
                reasoning: known(0),
                total: known(1_500),
              }),
              estimatedCostUsd: unknown<number>(),
              actualCostUsd: notProvided<number>(),
            },
          ],
        }),
        billing: [
          billingRecord({
            naturalKey: 'inv-1',
            billingKind: 'invoice',
            amount: known('10.005'),
            currency: known('USD'),
            periodStart: known('2026-09-21'),
            periodEnd: known('2026-09-25'),
          }),
          billingRecord({
            naturalKey: 'inv-2',
            billingKind: 'invoice',
            amount: known('20.005'),
            currency: known('USD'),
            periodStart: known('2026-09-26'),
            periodEnd: known('2026-09-28'),
          }),
          billingRecord({
            naturalKey: 'inv-outside',
            billingKind: 'invoice',
            amount: known('999'),
            currency: known('USD'),
            periodStart: known('2026-08-01'),
            periodEnd: known('2026-08-31'),
          }),
          billingRecord({
            naturalKey: 'inv-inr',
            billingKind: 'invoice',
            amount: known('500'),
            currency: known('INR'),
            periodStart: known('2026-09-22'),
            periodEnd: known('2026-09-22'),
          }),
        ],
      }),
    }),
  );

  // Totals reconcile cleanly across total & model ledger including aggregate remainder!
  assert.equal(vm.totals.total.state === 'known' ? vm.totals.total.value : 0, 3_250);
  const modelSum = vm.models.reduce((s, m) => s + (m.tokens.total.state === 'known' ? m.tokens.total.value : 0), 0);
  assert.equal(modelSum, 3_250);
  assert.equal(vm.models.some((m) => m.isAggregateRemainder), true);
  assert.equal(vm.totals.estimatedCostPartial, true);
  assert.equal(vm.totals.estimatedCostMissingBuckets, 1);
  assert.equal(vm.totals.estimatedCostTotalBuckets, 2);

  // Exact decimal billing in range, multi-currency separate, outside range excluded
  assert.equal(vm.costBilling.invoices.outsideRangeCount, 1);
  assert.deepEqual(vm.costBilling.invoices.currencyTotals, [
    { currency: 'INR', exactText: '500' },
    { currency: 'USD', exactText: '30.01' },
  ]);
});

test('M2.2 global account filter distinguishes personal/local/unattributed accounts and respects redaction', () => {
  const inputObs = usageSummary({
    observations: [
      {
        date: '2026-09-25',
        agent: 'hermes',
        sourceId: 'hermes-statedb',
        provider: known('openai'),
        channel: notProvided<string>(),
        model: known('gpt-6.1-sol'),
        account: known('default'),
        tokens: tokens({ input: known(1000), cacheRead: known(0), cacheWrite: known(0), output: known(100), total: known(1100) }),
        estimatedCostUsd: notProvided<number>(),
        actualCostUsd: notProvided<number>(),
      },
      {
        date: '2026-09-26',
        agent: 'hermes',
        sourceId: 'hermes-statedb',
        provider: known('openai'),
        channel: notProvided<string>(),
        model: known('gpt-6.1-sol'),
        account: known('team-alpha'),
        tokens: tokens({ input: known(5000), cacheRead: known(0), cacheWrite: known(0), output: known(500), total: known(5500) }),
        estimatedCostUsd: notProvided<number>(),
        actualCostUsd: notProvided<number>(),
      },
      {
        date: '2026-09-27',
        agent: 'codex',
        sourceId: 'ccusage',
        provider: known('openai'),
        channel: notProvided<string>(),
        model: known('gpt-6.1-sol'),
        account: notProvided<string>(),
        tokens: tokens({ input: known(9000), cacheRead: known(0), cacheWrite: known(0), output: known(900), total: known(9900) }),
        estimatedCostUsd: notProvided<number>(),
        actualCostUsd: notProvided<number>(),
      },
    ],
  });

  const redactedPreview = buildNeonViewModel(
    baseSource({
      settings: { ...defaultDesktopSettings({ offline: false }), privacyRedaction: true },
      snapshot: dashboardSnapshot({ localUsage: inputObs }),
    }),
  );
  const redactedTeamLabel = redactIdentifier('team-alpha', 'account', true);
  const teamOption = redactedPreview.filterOptions.accounts.find((a) => a.label.startsWith(redactedTeamLabel))!;
  assert.ok(teamOption, 'redacted team-alpha option should exist');

  const vm = buildNeonViewModel(
    baseSource({
      settings: { ...defaultDesktopSettings({ offline: false }), privacyRedaction: true },
      filters: { ...DEFAULT_GLOBAL_FILTERS, account: teamOption.value },
      snapshot: dashboardSnapshot({ localUsage: inputObs }),
    }),
  );

  assert.equal(vm.filterOptions.accounts.length, 3);
  assert.equal(vm.totals.total.state === 'known' ? vm.totals.total.value : 0, 5500);
  assert.ok(vm.filterImpactNotice && vm.filterImpactNotice.includes('Account filter'));
  assert.equal(JSON.stringify(vm.filterOptions.accounts).includes('team-alpha'), false);
  assert.equal(vm.accounts.detectedCliAccounts[0]?.account, redactedTeamLabel);
});

test('M2.2 manual pricing overrides & stale indicators preserve provenance and handle reasoning rates', () => {
  try {
    const staleOld = isPricingDateStale('2025-01-01', Date.parse('2026-11-27T00:00:00Z'));
    assert.equal(staleOld, true);

    const base = defaultDesktopSettings({ offline: false });
    const patched = parseDesktopSettingsPatch(
      {
        manualModelPrices: {
          'custom-reasoning-x': {
            inputUsdPer1M: 1,
            cacheReadUsdPer1M: 0.1,
            cacheWriteUsdPer1M: 0.5,
            outputUsdPer1M: 4,
            reasoningUsdPer1M: 8,
            effectiveDate: '2026-11-25',
            note: 'Internal rate card',
          },
        },
      },
      base,
    );
    const reRead = parseDesktopSettingsFile(patched, { offline: false });
    assert.equal(reRead.usedDefaults, false);
    assert.equal(reRead.settings.manualModelPrices?.['custom-reasoning-x']?.reasoningUsdPer1M, 8);

    const vm = buildNeonViewModel(
      baseSource({
        settings: patched,
        snapshot: dashboardSnapshot({
          localUsage: usageSummary({
            observations: [
              {
                date: '2026-09-25',
                agent: 'hermes',
                sourceId: 'hermes-statedb',
                provider: known('custom'),
                channel: notProvided<string>(),
                model: known('custom-reasoning-x'),
                account: known('default'),
                tokens: tokens({
                  input: known(1_000_000),
                  cacheRead: known(1_000_000),
                  cacheWrite: known(1_000_000),
                  output: known(1_000_000),
                  reasoning: known(500_000),
                  total: known(4_500_000),
                }),
                estimatedCostUsd: notProvided<number>(),
                actualCostUsd: notProvided<number>(),
              },
            ],
          }),
        }),
      }),
    );

    const m = vm.models[0]!;
    // $1.0 + $0.1 + $0.5 + $4.0 + (0.5M * $8 = $4.0) = $9.60
    assert.equal(m.pricingKnown, true);
    assert.equal(m.registryKind, 'manual');
    assert.ok(Math.abs((m.apiEquivUsd ?? 0) - 9.6) < 1e-9);
    assert.match(m.pricingSource ?? '', /Manual override/);
  } finally {
    installManualModelRates([]);
  }
});

test('M2.2 ExchangeRateService handles live, cached, stale, offline, manual & adversarial payloads cleanly', async () => {
  const { io } = memoryIo();
  let calls = 0;
  let now = new Date('2026-11-27T10:00:00.000Z');
  const service = createExchangeRateService({
    dataDir: path.join('C:', 'scratch', 'fx-test'),
    io,
    offline: () => false,
    now: () => now,
    fetcher: async () => {
      calls += 1;
      return new Response(JSON.stringify({ base: 'USD', date: '2026-11-26', rates: { INR: 86.42 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await service.load();
  const initial = service.snapshot();
  assert.equal(initial.state, 'unavailable');
  assert.equal(initial.rate, null);
  assert.equal(formatMoney(10, 'INR', 2, resolveExchangeRate({ offline: false }, initial, now.getTime())), '$10.00 (USD; INR N/A)');

  const fetched = await service.refresh(true);
  assert.equal(fetched.state, 'updated');
  assert.equal(fetched.rate, 86.42);
  assert.equal(calls, 1);

  const liveFx = resolveExchangeRate({ offline: false }, fetched, now.getTime());
  assert.equal(liveFx.status, 'live');
  assert.equal(formatMoney(10, 'INR', 2, liveFx), '₹864.20');

  // Advance 10 days -> rate becomes stale with explicit age
  const later = Date.parse('2026-12-07T10:00:00.000Z');
  const staleFx = resolveExchangeRate({ offline: false }, fetched, later);
  assert.equal(staleFx.status, 'stale');
  assert.equal(staleFx.isStale, true);
  assert.equal(staleFx.ageDays, 10);

  // Manual override takes priority over live/stale FX rate
  const manualFx = resolveExchangeRate({ offline: true, manualExchangeRateInrPerUsd: 88.5 }, fetched, later);
  assert.equal(manualFx.status, 'manual');
  assert.equal(manualFx.rate, 88.5);
  assert.equal(formatMoney(10, 'INR', 2, manualFx), '₹885.00');

  // Offline service never calls network
  let offlineCalls = 0;
  const offlineSvc = createExchangeRateService({
    dataDir: path.join('C:', 'scratch', 'fx-offline'),
    io,
    offline: () => true,
    fetcher: async () => {
      offlineCalls += 1;
      return new Response('{}');
    },
  });
  const offRes = await offlineSvc.refresh(true);
  assert.equal(offRes.state, 'offline');
  assert.equal(offlineCalls, 0);

  // Rejects invalid FX payloads
  assert.throws(() => parseFrankfurterPayload({ base: 'EUR', date: '2026-11-27', rates: { INR: 86 } }));
  assert.throws(() => parseFrankfurterPayload({ base: 'USD', date: '2026-11-27', rates: { INR: -5 } }));
  assert.throws(() => parseFrankfurterPayload({ base: 'USD', date: '2026-11-27', rates: { INR: 99999 } }));
});
