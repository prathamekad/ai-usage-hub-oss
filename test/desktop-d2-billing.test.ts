/**
 * Billing read model: two lanes that never meet, amounts that stay exact, and
 * range filtering that is interval-overlap, not string guessing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { known, notProvided } from '../src/domain/availability.ts';
import { BILLING_INVOICE_COST_SEPARATE } from '../src/desktop/shared/display.ts';
import { buildBillingModel, describeBillingPeriod, groupByProvider } from '../src/desktop/shared/billing.ts';
import { billingRecord } from './helpers/dashboard.ts';

const RANGE = { from: '2026-09-22', to: '2026-09-28' };

const invoice = (naturalKey: string, amount: string, over: Partial<Parameters<typeof billingRecord>[0]> = {}) =>
  billingRecord({
    naturalKey,
    billingKind: 'invoice',
    sourceId: 'xai-management-billing',
    provider: 'xAI',
    account: known('team-1'),
    amount: known(amount),
    currency: known('USD_CENT'),
    invoiceId: known(`inv-${naturalKey}`),
    invoiceStatus: known('PAID'),
    provenance: 'provider_billed',
    periodStart: known('2026-09-01'),
    periodEnd: known('2026-09-30'),
    ...over,
  });

test('cost reports and invoices are separate lanes that are never totaled', () => {
  const model = buildBillingModel(
    [
      billingRecord({ naturalKey: 'openai-cost', amount: known('12.34') }),
      invoice('xai-invoice', '3000'),
    ],
    RANGE,
  );
  assert.equal(model.costReports.totalRecords, 1);
  assert.equal(model.invoices.totalRecords, 1);
  assert.equal(model.costReports.rows[0]?.kind, 'cost_report');
  assert.equal(model.invoices.rows[0]?.kind, 'invoice');
  assert.deepEqual(
    Object.keys(model.costReports).sort(),
    ['outsideRange', 'providers', 'rows', 'totalRecords', 'unknownPeriod'],
  );
  assert.equal(Object.keys(model.costReports).includes('total'), false, 'no aggregate amount field exists');
  const serialized = JSON.stringify(model);
  assert.equal(serialized.includes('3012.34'), false);
  assert.equal(serialized.includes('30.34'), false, 'no combined cost-report + invoice figure');
  assert.match(BILLING_INVOICE_COST_SEPARATE, /never totaled together/);
});

test('exact provider decimal text is preserved verbatim', () => {
  const precise = '123456789012345678901234567890.123456789';
  const tricky = '0.30000000000000004';
  const negative = '-2500';
  const model = buildBillingModel(
    [
      billingRecord({ naturalKey: 'precise', amount: known(precise) }),
      billingRecord({ naturalKey: 'tricky', amount: known(tricky) }),
      invoice('negative', negative),
    ],
    RANGE,
  );
  const byKey = new Map([...model.costReports.rows, ...model.invoices.rows].map((row) => [row.key, row]));
  assert.equal(byKey.get('precise')?.amountText, precise);
  assert.equal(byKey.get('tricky')?.amountText, tricky);
  assert.equal(byKey.get('negative')?.amountText, negative);
  assert.equal(byKey.get('negative')?.amountState, 'known');
});

test('unavailable amounts stay labels and never become zero', () => {
  const model = buildBillingModel(
    [billingRecord({ naturalKey: 'missing-amount', amount: notProvided<string>() })],
    RANGE,
  );
  const row = model.costReports.rows[0];
  assert.equal(row?.amountText, 'not provided');
  assert.equal(row?.amountState, 'not_provided');
  assert.notEqual(row?.amountText, '0');
  assert.equal(row?.currency, 'USD');
});

test('invoice status and provenance are surfaced when known', () => {
  const model = buildBillingModel(
    [
      invoice('paid', '100'),
      invoice('pending', '200', {
        invoiceStatus: known('PENDING'),
        provenance: 'provider_reported',
        confidence: 'medium',
      }),
      billingRecord({
        naturalKey: 'no-status',
        billingKind: 'invoice',
        provider: 'xAI',
        invoiceStatus: notProvided<string>(),
        amount: known('50'),
      }),
    ],
    RANGE,
  );
  const byKey = new Map(model.invoices.rows.map((row) => [row.key, row]));
  assert.equal(byKey.get('paid')?.invoiceStatus.text, 'PAID');
  assert.equal(byKey.get('paid')?.provenance, 'provider_billed');
  assert.equal(byKey.get('paid')?.confidence, 'high');
  assert.equal(byKey.get('pending')?.invoiceStatus.text, 'PENDING');
  assert.equal(byKey.get('pending')?.provenance, 'provider_reported');
  assert.equal(byKey.get('no-status')?.invoiceStatus.text, 'not provided');
});

test('billing periods are displayed as reported, without inventing missing ends', () => {
  assert.deepEqual(describeBillingPeriod(billingRecord({ naturalKey: 'x' })), { text: '2026-09-25', known: true });
  assert.deepEqual(
    describeBillingPeriod(
      billingRecord({ naturalKey: 'x', periodStart: known('2026-09-01'), periodEnd: known('2026-09-30') }),
    ),
    { text: '2026-09-01 to 2026-09-30', known: true },
  );
  assert.deepEqual(
    describeBillingPeriod(billingRecord({ naturalKey: 'x', periodEnd: notProvided<string>() })),
    { text: 'from 2026-09-25 (end not provided)', known: false },
  );
  assert.deepEqual(
    describeBillingPeriod(
      billingRecord({ naturalKey: 'x', periodStart: notProvided<string>(), periodEnd: notProvided<string>() }),
    ),
    { text: 'period not provided', known: false },
  );
});

test('range filtering is overlap based and keeps unusable periods visible', () => {
  const model = buildBillingModel(
    [
      billingRecord({ naturalKey: 'in-range', periodStart: known('2026-09-25'), periodEnd: known('2026-09-25') }),
      billingRecord({ naturalKey: 'cycle-overlap', periodStart: known('2026-09-01'), periodEnd: known('2026-09-30') }),
      billingRecord({ naturalKey: 'before', periodStart: known('2026-08-01'), periodEnd: known('2026-08-31') }),
      billingRecord({
        naturalKey: 'no-period',
        periodStart: notProvided<string>(),
        periodEnd: notProvided<string>(),
        amount: known('9.99'),
      }),
    ],
    RANGE,
  );
  assert.deepEqual(
    model.costReports.rows.map((row) => row.key),
    ['in-range', 'cycle-overlap'],
  );
  assert.equal(model.costReports.outsideRange, 1);
  assert.deepEqual(
    model.costReports.unknownPeriod.map((row) => row.key),
    ['no-period'],
    'a record without a period is never dropped and never guessed into the range',
  );
  assert.equal(model.costReports.unknownPeriod[0]?.periodKnown, false);
  assert.equal(model.costReports.totalRecords, 4);
});

test('changing the range moves records between in-range and out-of-range', () => {
  const records = [
    billingRecord({ naturalKey: 'sept', periodStart: known('2026-09-25'), periodEnd: known('2026-09-25') }),
    billingRecord({ naturalKey: 'aug', periodStart: known('2026-08-20'), periodEnd: known('2026-08-20') }),
  ];
  const september = buildBillingModel(records, RANGE);
  const august = buildBillingModel(records, { from: '2026-08-15', to: '2026-08-21' });
  assert.deepEqual(
    september.costReports.rows.map((row) => row.key),
    ['sept'],
  );
  assert.deepEqual(
    august.costReports.rows.map((row) => row.key),
    ['aug'],
  );
  assert.equal(august.costReports.outsideRange, 1);
});

test('cost reports group by provider without merging their amounts', () => {
  const model = buildBillingModel(
    [
      billingRecord({ naturalKey: 'openai-1', provider: 'OpenAI', amount: known('1.00') }),
      billingRecord({ naturalKey: 'anthropic-1', provider: 'Anthropic', amount: known('2.00') }),
      billingRecord({
        naturalKey: 'xai-1',
        provider: 'xAI',
        sourceId: 'xai-management-usage-costs',
        amount: known('3.00'),
      }),
    ],
    RANGE,
  );
  const groups = groupByProvider(model.costReports.rows);
  assert.deepEqual(
    groups.map((group) => group.provider),
    ['Anthropic', 'OpenAI', 'xAI'],
  );
  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups.map((group) => group.rows.length),
    [1, 1, 1],
  );
  assert.equal(JSON.stringify(groups).includes('6.00'), false, 'grouping never totals amounts');
});

test('the empty billing model still declares both lanes', () => {
  const model = buildBillingModel([], RANGE);
  assert.equal(model.hasData, false);
  assert.equal(model.costReports.rows.length, 0);
  assert.equal(model.invoices.rows.length, 0);
  assert.equal(model.costReports.totalRecords, 0);
});
