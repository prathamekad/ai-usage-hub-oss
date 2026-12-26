import assert from 'node:assert/strict';
import test from 'node:test';
import { known, notProvided, unknown } from '../src/domain/availability.ts';
import { defaultDesktopSettings } from '../src/desktop/settings.ts';
import { DEFAULT_GLOBAL_FILTERS, buildNeonViewModel } from '../src/desktop/shared/neon-adapter.ts';
import { formatMoney } from '../src/desktop/shared/currency.ts';
import { billingRecord, dashboardSnapshot, providerUsageRecord, quotaSnapshot, tokens, usageSummary } from './helpers/dashboard.ts';

test('USD and INR currency formatting include transparent exchange-rate provenance without altering billing records', () => {
  assert.equal(formatMoney(10, 'USD'), '$10.00');
  assert.equal(formatMoney(10, 'INR', 2, null), '$10.00 (USD; INR N/A)');
  assert.equal(formatMoney(10, 'INR', 2, 86.25), '₹862.50');

  const vm = buildNeonViewModel({
    snapshot: dashboardSnapshot({
      localUsage: usageSummary({
        observations: [
          {
            date: '2026-09-27',
            agent: 'antigravity',
            sourceId: 'antigravity-native',
            provider: known('google'),
            channel: notProvided<string>(),
            model: known('gemini-4-neon'),
            account: notProvided<string>(),
            projectId: 'p1',
            projectLabel: 'secret-workspace',
            tokens: tokens({ input: known(100000), cacheRead: known(50000), cacheWrite: known(0), output: known(25000), total: known(175000) }),
            estimatedCostUsd: notProvided<number>(),
            actualCostUsd: notProvided<number>(),
          },
        ],
      }),
      billing: [billingRecord({ naturalKey: 'inv-usd', billingKind: 'invoice', amount: known('99.1234'), currency: known('USD') })],
      providerUsage: [providerUsageRecord({ naturalKey: 'org-1', provider: 'OpenAI' })],
      providerState: { quotas: [quotaSnapshot({ naturalKey: 'q-1', allowance: known(100), consumed: known(90), remaining: known(10) })], balances: [] },
    }),
    settings: { ...defaultDesktopSettings({ offline: false }), currency: 'INR', quotaAlertThreshold: 85, privacyRedaction: true },
    range: { from: '2026-09-22', to: '2026-09-28' },
    refreshState: { status: 'ok' },
    credentials: [],
    apiAccounts: [],
    subscriptionLedger: {
      subscriptions: [{ id: 'sub-1', provider: 'Claude Subscription', plan: 'Max', accountLabel: 'alice@example.com', createdAt: '2026-09-01T00:00:00.000Z', source: 'manual' }],
      readings: [{ id: 'r-1', subscriptionId: 'sub-1', metricLabel: 'Weekly', windowLabel: '7d', measure: 'used', unit: 'percent', value: 92, observedAt: '2026-09-28T00:00:00.000Z', evidence: 'manually_recorded' }],
    },
    legacySubscriptions: [],
    modelPricing: null,
    chatGptActivity: null,
    t3CodeGrok: null,
    appInfo: null,
    desktopCapabilitiesAvailable: false,
    filters: DEFAULT_GLOBAL_FILTERS,
  });

  assert.equal(vm.currency, 'INR');
  assert.equal(vm.currencyProvenance.baseCurrency, 'USD');
  assert.equal(vm.subscriptions.profiles[0]?.alertTriggered, true);
  assert.equal(vm.subscriptions.profiles[0]?.displayAccount.includes('alice@example.com'), false);
  assert.equal(vm.projects[0]?.label.includes('secret-workspace'), false);
  assert.equal(vm.consumerFamilies.length, 3);
  assert.equal(vm.costBilling.localElectricity.available, false);
  assert.equal(vm.models[0]?.model, 'gemini-4-neon');
  assert.equal(vm.models[0]?.pricingKnown, false);
  assert.equal(vm.performance.streamingMetricsAvailable, false);
  assert.equal(vm.totals.observations, 1);
  assert.equal(unknown<number>().state, 'unknown');
});
