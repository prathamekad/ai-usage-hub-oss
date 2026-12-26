import { test } from 'node:test';
import assert from 'node:assert/strict';
import { valueOf } from '../src/domain/availability.ts';
import { mapXaiInvoices, mapXaiPrepaidBalance, XAI_CURRENCY_USD_CENT, XAI_PREPAID_BALANCE_KIND } from '../src/collectors/xai/map.ts';
import {
  TEAM_A,
  XAI_INVOICE_CSV_MARKER,
  XAI_INVOICE_PDF_MARKER,
  XAI_PAYMENT_MARKER,
  invoicesPayload,
  paidInvoice,
  prepaidBalancePayload,
} from './helpers/xai.ts';

const OBSERVED = '2026-09-27T12:00:00.000Z';

test('prepaid signed zero, positive and negative cents are stored without inversion', () => {
  const negative = mapXaiPrepaidBalance(prepaidBalancePayload('-1000'), TEAM_A, OBSERVED);
  assert.equal(negative.status, 'ok');
  if (negative.status !== 'ok') return;
  assert.equal(negative.snapshot.balanceKind, XAI_PREPAID_BALANCE_KIND);
  assert.equal(valueOf(negative.snapshot.balance), -1000);
  assert.equal(valueOf(negative.snapshot.currency), XAI_CURRENCY_USD_CENT);
  assert.equal(negative.snapshot.provenance, 'provider_reported');
  assert.equal(valueOf(negative.snapshot.account), TEAM_A);

  const zero = mapXaiPrepaidBalance(prepaidBalancePayload('0'), TEAM_A, OBSERVED);
  assert.equal(zero.status, 'ok');
  if (zero.status === 'ok') {
    assert.equal(zero.snapshot.balance.state, 'known');
    assert.equal(valueOf(zero.snapshot.balance), 0);
  }

  const positive = mapXaiPrepaidBalance(prepaidBalancePayload('22500'), TEAM_A, OBSERVED);
  assert.equal(positive.status, 'ok');
  if (positive.status === 'ok') assert.equal(valueOf(positive.snapshot.balance), 22_500);
});

test('prepaid MAX_SAFE_INTEGER is accepted and unsafe string integers are malformed', () => {
  const max = mapXaiPrepaidBalance(prepaidBalancePayload(String(Number.MAX_SAFE_INTEGER)), TEAM_A, OBSERVED);
  assert.equal(max.status, 'ok');
  if (max.status === 'ok') assert.equal(valueOf(max.snapshot.balance), Number.MAX_SAFE_INTEGER);

  const unsafe = mapXaiPrepaidBalance(prepaidBalancePayload('9007199254740992'), TEAM_A, OBSERVED);
  assert.equal(unsafe.status, 'error');
});

test('omitted prepaid total keeps amount unavailable rather than inventing zero', () => {
  const omitted = mapXaiPrepaidBalance({ changes: [] }, TEAM_A, OBSERVED);
  assert.equal(omitted.status, 'ok');
  if (omitted.status === 'ok') {
    assert.equal(omitted.snapshot.balance.state, 'not_provided');
    assert.equal(valueOf(omitted.snapshot.currency), XAI_CURRENCY_USD_CENT);
  }
});

test('unknown extra prepaid fields are ignored', () => {
  const mapped = mapXaiPrepaidBalance(prepaidBalancePayload('-2500', { surprise: 'nope', raw: { nested: true } }), TEAM_A, OBSERVED);
  assert.equal(mapped.status, 'ok');
  if (mapped.status === 'ok') assert.equal(valueOf(mapped.snapshot.balance), -2500);
});

test('paid invoice maps identity, period, known zero, and provider_billed cents', () => {
  const paid = mapXaiInvoices(invoicesPayload([paidInvoice()]), TEAM_A, OBSERVED);
  assert.equal(paid.status, 'ok');
  if (paid.status !== 'ok') return;
  assert.equal(paid.records.length, 1);
  const invoice = paid.records[0]!;
  assert.equal(valueOf(invoice.invoiceId), 'inv-paid-001');
  assert.equal(valueOf(invoice.invoiceStatus), 'PAID');
  assert.equal(valueOf(invoice.amount), '22500');
  assert.equal(valueOf(invoice.currency), XAI_CURRENCY_USD_CENT);
  assert.equal(valueOf(invoice.periodStart), '2026-02-01');
  assert.equal(valueOf(invoice.periodEnd), '2026-02-28');
  assert.equal(invoice.provenance, 'provider_billed');
  assert.equal(invoice.confidence, 'high');

  const zero = mapXaiInvoices(invoicesPayload([paidInvoice({ invoiceId: 'inv-zero', total: '0' })]), TEAM_A, OBSERVED);
  assert.equal(zero.status, 'ok');
  if (zero.status === 'ok') {
    assert.equal(zero.records[0]!.amount.state, 'known');
    assert.equal(valueOf(zero.records[0]!.amount), '0');
  }
});

test('invoice missing id is skipped and omitted total stays unavailable', () => {
  const missing = mapXaiInvoices(invoicesPayload([paidInvoice({ invoiceId: '' })]), TEAM_A, OBSERVED);
  assert.equal(missing.status, 'ok');
  if (missing.status === 'ok') {
    assert.equal(missing.records.length, 0);
    assert.equal(missing.skipped[0]?.code, 'missing_invoice_id');
  }

  const omittedTotal = mapXaiInvoices(
    invoicesPayload([paidInvoice({ invoiceId: 'inv-no-total', total: undefined })]),
    TEAM_A,
    OBSERVED,
  );
  assert.equal(omittedTotal.status, 'ok');
  if (omittedTotal.status === 'ok') {
    assert.equal(omittedTotal.records.length, 1);
    assert.equal(omittedTotal.records[0]!.amount.state, 'not_provided');
    assert.equal(omittedTotal.records[0]!.provenance, 'provider_billed');
  }
});

test('pending invoices are not provider_billed and forbidden invoice fields are not copied', () => {
  const pending = mapXaiInvoices(
    invoicesPayload([paidInvoice({ invoiceId: 'inv-pending', invoiceStatus: 'PENDING' })]),
    TEAM_A,
    OBSERVED,
  );
  assert.equal(pending.status, 'ok');
  if (pending.status !== 'ok') return;
  assert.equal(pending.records[0]!.provenance, 'provider_reported');
  const blob = JSON.stringify(pending.records);
  assert.equal(blob.includes(XAI_INVOICE_PDF_MARKER), false);
  assert.equal(blob.includes(XAI_INVOICE_CSV_MARKER), false);
  assert.equal(blob.includes(XAI_PAYMENT_MARKER), false);
  assert.equal(blob.includes('062-446-653-166'), false);
});
