/**
 * Providers page read model: native units, explicit availability labels, and the
 * rule that nothing about credentials or configuration is inferred from missing
 * data.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { known, notApplicable, notProvided, unknown } from '../src/domain/availability.ts';
import { formatSystemStamp } from '../src/desktop/shared/common.ts';
import {
  API_PROVIDER_FAMILIES,
  buildProviderCards,
  billingSummaryField,
  providerCollectionSummary,
} from '../src/desktop/shared/providers.ts';
import {
  balanceSnapshot,
  billingRecord,
  collectRun,
  dashboardSnapshot,
  providerUsageRecord,
  quotaSnapshot,
} from './helpers/dashboard.ts';

const RANGE = { from: '2026-09-22', to: '2026-09-28' };

test('every API provider family gets a card even with no collected data', () => {
  const cards = buildProviderCards(dashboardSnapshot(), RANGE);
  assert.deepEqual(
    cards.map((card) => card.name),
    ['B.AI', 'xAI', 'OpenAI', 'Anthropic'],
  );
  for (const card of cards) {
    assert.equal(card.latestCollection, undefined, 'no runs means no collection claim');
    assert.equal(providerCollectionSummary(card).state, 'no_data');
    assert.equal(providerCollectionSummary(card).text, 'no data');
  }
  assert.deepEqual([...API_PROVIDER_FAMILIES.map((family) => family.id)], ['b-ai', 'xai', 'openai', 'anthropic']);
});

test('B.AI credits stay credits: no unit conversion, no dollars', () => {
  const cards = buildProviderCards(
    dashboardSnapshot({
      providerState: {
        quotas: [],
        balances: [
          balanceSnapshot({
            balance: known(1_250_000),
            currency: known('BAI_CREDIT'),
            balanceKind: 'personal-credit',
          }),
        ],
      },
    }),
    RANGE,
  );
  const bai = cards.find((card) => card.id === 'b-ai');
  const balance = bai?.balances[0];
  assert.equal(balance?.currency, 'BAI_CREDIT');
  assert.equal(balance?.balance.text, '1,250,000');
  assert.equal(JSON.stringify(balance).includes('$'), false, 'a credit balance is never shown as USD');
});

test('xAI prepaid balance keeps USD_CENT as the native unit', () => {
  const cards = buildProviderCards(
    dashboardSnapshot({
      providerState: {
        quotas: [],
        balances: [
          balanceSnapshot({
            sourceId: 'xai-management-balance',
            collectorId: 'xai-management-balance',
            provider: known('xAI'),
            balanceKind: 'xai-prepaid-ledger',
            balance: known(123_456),
            currency: known('USD_CENT'),
          }),
        ],
      },
    }),
    RANGE,
  );
  const xai = cards.find((card) => card.id === 'xai');
  const balance = xai?.balances[0];
  assert.equal(balance?.currency, 'USD_CENT');
  assert.equal(balance?.balance.text, '123,456');
  assert.equal(balance?.balance.text.includes('1,234.56'), false, 'no implicit cents-to-USD conversion');
  assert.equal(xai?.balanceLane.state, 'known');
});

test('missing quota and balance are explicit states, never zeros', () => {
  const cards = buildProviderCards(dashboardSnapshot(), RANGE);
  const bai = cards.find((card) => card.id === 'b-ai');
  assert.equal(bai?.quotaLane.state, 'no_data');
  assert.equal(bai?.quotaLane.text, 'no quota snapshots collected');
  assert.equal(bai?.quotaLane.text.includes('0'), false);
  assert.equal(bai?.balanceLane.state, 'no_data');
  assert.equal(bai?.balances.length, 0);
});

test('quota rows keep unknown fields as labels and single-sided values apart', () => {
  const cards = buildProviderCards(
    dashboardSnapshot({
      providerState: {
        quotas: [
          quotaSnapshot({
            limitMode: notProvided<string>(),
            role: notProvided<string>(),
            allowance: notProvided<number>(),
            consumed: known(0),
            remaining: unknown<number>(),
            resetAt: known('2026-10-01T00:00:00.000Z'),
            resetIntervalSeconds: notProvided<number>(),
          }),
        ],
        balances: [],
      },
    }),
    RANGE,
  );
  const quota = cards.find((card) => card.id === 'b-ai')?.quotas[0];
  assert.equal(quota?.allowance.text, 'not provided');
  assert.equal(quota?.consumed.text, '0', 'a measured zero stays a real zero');
  assert.equal(quota?.remaining.text, 'unknown');
  assert.equal(quota?.limitMode.text, 'not provided');
  assert.equal(quota?.unit, 'credits', 'the provider unit is preserved');
  assert.equal(quota?.windowKind, 'member-quota');
  assert.equal(quota?.resetText.text, formatSystemStamp('2026-10-01T00:00:00.000Z'));
});

test('an unlimited quota renders not-applicable as n/a rather than a number', () => {
  const cards = buildProviderCards(
    dashboardSnapshot({
      providerState: {
        quotas: [
          quotaSnapshot({
            limitMode: known('unlimited'),
            allowance: notApplicable<number>(),
            consumed: known(12),
            remaining: notApplicable<number>(),
          }),
        ],
        balances: [],
      },
    }),
    RANGE,
  );
  const quota = cards.find((card) => card.id === 'b-ai')?.quotas[0];
  assert.equal(quota?.allowance.text, 'n/a');
  assert.equal(quota?.remaining.text, 'n/a');
  assert.notEqual(quota?.allowance.text, '0');
});

test('consumer subscription cards appear only when a collector reported them', () => {
  const withoutRuns = buildProviderCards(dashboardSnapshot(), RANGE);
  assert.equal(withoutRuns.some((card) => card.kind === 'consumer'), false);

  const cards = buildProviderCards(
    dashboardSnapshot({
      collection: {
        runs: [
          collectRun({ sourceId: 'claude-subscription', status: 'unavailable', records: 0, finishedAt: '2026-09-28T09:00:00.000Z' }),
          collectRun({ sourceId: 'grok-subscription', status: 'unavailable', records: 0, finishedAt: '2026-09-28T09:01:00.000Z' }),
        ],
      },
    }),
    RANGE,
  );
  const consumers = cards.filter((card) => card.kind === 'consumer').map((card) => card.id);
  assert.deepEqual(consumers, ['claude-subscription', 'grok-subscription']);
  const claude = cards.find((card) => card.id === 'claude-subscription');
  assert.equal(claude?.quotaLane.state, 'unavailable');
  assert.equal(claude?.quotaLane.text, 'collector unavailable');
  assert.match(claude?.note ?? '', /no documented programmatic source/);
  assert.equal(claude?.balanceLane.state, 'unavailable');
  assert.equal(claude?.providerUsageLane.state, 'unavailable');
});

test('collection status uses the newest run per source and reports its time', () => {
  const cards = buildProviderCards(
    dashboardSnapshot({
      collection: {
        runs: [
          collectRun({
            sourceId: 'bai-quota',
            status: 'ok',
            finishedAt: '2026-09-28T09:05:00.000Z',
            startedAt: '2026-09-28T09:04:00.000Z',
          }),
          collectRun({
            sourceId: 'bai-quota',
            status: 'error',
            finishedAt: '2026-09-27T09:05:00.000Z',
            startedAt: '2026-09-27T09:04:00.000Z',
          }),
          collectRun({ sourceId: 'bai-balance', status: 'partial', finishedAt: null, startedAt: '2026-09-28T09:04:00.000Z' }),
        ],
      },
    }),
    RANGE,
  );
  const bai = cards.find((card) => card.id === 'b-ai');
  assert.equal(bai?.latestCollection?.status, 'ok');
  assert.equal(bai?.latestCollection?.finishedAtText, formatSystemStamp('2026-09-28T09:05:00.000Z'));
  assert.equal(bai?.sources.length, 2);
  const balanceSource = bai?.sources.find((source) => source.sourceId === 'bai-balance');
  assert.equal(balanceSource?.finishedAtText, 'not finished');
  assert.equal(balanceSource?.tone, 'warn', 'partial keeps a distinct tone and its own status text');
  assert.equal(providerCollectionSummary(bai!).text, `ok · ${formatSystemStamp('2026-09-28T09:05:00.000Z')}`);
});

test('provider usage and billing counts respect the selected range', () => {
  const cards = buildProviderCards(
    dashboardSnapshot({
      providerUsage: [
        providerUsageRecord({
          naturalKey: 'in',
          periodStart: '2026-09-25T00:00:00.000Z',
          periodEnd: '2026-09-26T00:00:00.000Z',
        }),
        providerUsageRecord({
          naturalKey: 'out',
          periodStart: '2026-08-01T00:00:00.000Z',
          periodEnd: '2026-08-02T00:00:00.000Z',
        }),
      ],
      billing: [
        billingRecord({ naturalKey: 'cost-in', periodStart: known('2026-09-25'), periodEnd: known('2026-09-25') }),
        billingRecord({ naturalKey: 'cost-out', periodStart: known('2026-09-01'), periodEnd: known('2026-09-01') }),
        billingRecord({
          naturalKey: 'invoice-in',
          billingKind: 'invoice',
          sourceId: 'xai-management-billing',
          provider: 'xAI',
          periodStart: known('2026-09-01'),
          periodEnd: known('2026-09-30'),
        }),
      ],
    }),
    RANGE,
  );
  const openai = cards.find((card) => card.id === 'openai');
  assert.equal(openai?.providerUsage.records, 2);
  assert.equal(openai?.providerUsage.inRange, 1);
  assert.equal(openai?.providerUsage.outsideRange, 1);
  assert.equal(openai?.billing.costReports, 2);
  assert.equal(openai?.billing.costReportsInRange, 1);
  assert.equal(openai?.billing.invoices, 0);

  const xai = cards.find((card) => card.id === 'xai');
  assert.equal(xai?.billing.invoices, 1);
  assert.equal(xai?.billing.invoicesInRange, 1, 'a September cycle overlaps a September range');
  assert.equal(billingSummaryField(xai!).text, '0 cost-report / 1 invoice in range');
});

test('provider cards never make a configuration or credential claim', () => {
  const serialized = JSON.stringify(
    buildProviderCards(
      dashboardSnapshot({
        providerState: { quotas: [quotaSnapshot()], balances: [balanceSnapshot()] },
      }),
      RANGE,
    ),
  ).toLowerCase();
  for (const word of ['credential', 'configured', 'api key', 'token not', 'authenticated']) {
    assert.equal(serialized.includes(word), false, `no ${word} claim on a provider card`);
  }
});
