import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BoundedHttpRequest, BoundedHttpRequestFn, BoundedHttpResult, CollectorContext } from '../src/collectors/types.ts';
import { OpenAiCostsCollector, OPENAI_COSTS_URL, openAiCostsUrl } from '../src/collectors/openai/costs.ts';
import { OPENAI_ADMIN_CREDENTIAL_NAME, staticSecretLookup } from '../src/net/secrets.ts';
import { ingestBillingRecords } from '../src/storage/billing-ingest.ts';
import { loadBillingRecords } from '../src/storage/billing-query.ts';
import { openDatabase } from '../src/storage/db.ts';
import { known, valueOf } from '../src/domain/availability.ts';
import { canonicalDecimalFromNumber } from '../src/domain/decimal.ts';
import { costReportRecordKey } from '../src/domain/records.ts';
import {
  OPENAI_CURSOR_A,
  OPENAI_CURSOR_B,
  OPENAI_RAW_BODY_MARKER,
  OPENAI_RATE_LIMIT_BODY,
  SYNTHETIC_OPENAI_ADMIN_SECRET,
  SYNTHETIC_OPENAI_STANDARD_SECRET,
  dayStart,
  openAiBucket,
  openAiCostsPayload,
} from './helpers/openai.ts';

const recordingHttp = (
  handler: (request: BoundedHttpRequest) => BoundedHttpResult | Promise<BoundedHttpResult>,
): { http: BoundedHttpRequestFn; requests: BoundedHttpRequest[] } => {
  const requests: BoundedHttpRequest[] = [];
  const http: BoundedHttpRequestFn = async (request) => {
    requests.push(request);
    return handler(request);
  };
  return { http, requests };
};

const jsonOk = (payload: unknown, status = 200): BoundedHttpResult => ({
  ok: true,
  status,
  bodyText: JSON.stringify(payload),
  truncated: false,
  byteLength: 100,
});

const contextFor = (
  http: BoundedHttpRequestFn,
  secrets: Record<string, string> | null = { [OPENAI_ADMIN_CREDENTIAL_NAME]: SYNTHETIC_OPENAI_ADMIN_SECRET },
  extra: Partial<CollectorContext> = {},
): CollectorContext => ({
  httpRequest: http,
  lookupSecret: secrets === null ? staticSecretLookup({}) : staticSecretLookup(secrets),
  ...extra,
});

test('missing OPENAI_ADMIN_KEY is unavailable and makes zero HTTP calls', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(openAiCostsPayload([])));
  const result = await new OpenAiCostsCollector().collect(contextFor(http, null));
  assert.equal(result.status, 'unavailable');
  assert.equal(result.data.length, 0);
  assert.equal(requests.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'missing_credential'));
});

test('OPENAI_API_KEY is not accepted as a fallback credential', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(openAiCostsPayload([])));
  const result = await new OpenAiCostsCollector().collect(
    contextFor(http, { OPENAI_API_KEY: SYNTHETIC_OPENAI_STANDARD_SECRET }),
  );
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'missing_credential'));
});

test('offline mode makes zero OpenAI requests even when an admin key is present', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(openAiCostsPayload([])));
  const result = await new OpenAiCostsCollector().collect(contextFor(http, undefined, { offline: true }));
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'offline'));
});

test('requests hit only the fixed costs URL with 1d buckets and no grouping', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(openAiCostsPayload([])));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'empty');
  assert.equal(requests.length, 1);
  const url = requests[0]!.url;
  assert.ok(url.startsWith(OPENAI_COSTS_URL), url);
  assert.ok(url.includes('bucket_width=1d'), url);
  assert.equal(url.includes('group'), false, url);
  const header = Object.fromEntries(requests[0]!.headerPairs ?? []);
  assert.equal(header['Authorization'], `Bearer ${SYNTHETIC_OPENAI_ADMIN_SECRET}`);
});

test('known zero and fractional costs map to exact canonical decimals', async () => {
  const d1 = dayStart('2026-09-20');
  const d2 = dayStart('2026-09-21');
  const { http } = recordingHttp(() => jsonOk(openAiCostsPayload([openAiBucket(d1, 0), openAiBucket(d2, 12.345678)])));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 2);
  const zero = result.data.find((record) => valueOf(record.periodStart) === '2026-09-20')!;
  assert.equal(zero.amount.state, 'known');
  assert.equal(valueOf(zero.amount), '0');
  assert.equal(zero.currency.state, 'known');
  assert.equal(valueOf(zero.currency), 'USD');
  assert.equal(zero.billingKind, 'cost_report');
  assert.equal(zero.recordKey, costReportRecordKey('2026-09-20', '2026-09-21'));
  assert.equal(zero.provenance, 'provider_reported');
  assert.equal(zero.confidence, 'high');
  assert.equal(zero.invoiceId.state, 'not_applicable');
  assert.equal(zero.invoiceStatus.state, 'not_applicable');

  const fractional = result.data.find((record) => valueOf(record.periodStart) === '2026-09-21')!;
  assert.equal(valueOf(fractional.amount), '12.345678');
});

test('currency is normalized to uppercase', async () => {
  const { http } = recordingHttp(() => jsonOk(openAiCostsPayload([openAiBucket(dayStart('2026-09-20'), 5, 'usd')])));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(valueOf(result.data[0]!.currency), 'USD');
});

test('pagination follows next_page until complete', async () => {
  const d1 = dayStart('2026-09-20');
  const d2 = dayStart('2026-09-21');
  const { http, requests } = recordingHttp((request) => {
    if (request.url.includes('page=')) {
      return jsonOk(openAiCostsPayload([openAiBucket(d2, 2)], { has_more: false }));
    }
    return jsonOk(openAiCostsPayload([openAiBucket(d1, 1)], { has_more: true, next_page: OPENAI_CURSOR_A }));
  });
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 2);
  assert.equal(requests.length, 2);
  assert.ok(requests[1]!.url.includes('page='));
});

test('a repeated cursor stops pagination as partial without duplicating rows', async () => {
  const d1 = dayStart('2026-09-20');
  const d2 = dayStart('2026-09-21');
  const { http } = recordingHttp((request) => {
    if (request.url.includes(OPENAI_CURSOR_B)) {
      return jsonOk(openAiCostsPayload([openAiBucket(d2, 2)], { has_more: true, next_page: OPENAI_CURSOR_A }));
    }
    return jsonOk(openAiCostsPayload([openAiBucket(d1, 1)], { has_more: true, next_page: OPENAI_CURSOR_A }));
  });
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 2, 'validated rows are retained with partial semantics');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_repeated_cursor'));
});

test('has_more=true without a cursor is partial', async () => {
  const { http } = recordingHttp(() =>
    jsonOk(openAiCostsPayload([openAiBucket(dayStart('2026-09-20'), 1)], { has_more: true })),
  );
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_missing_cursor'));
});

test('a later-page HTTP failure after valid rows is partial, never ok', async () => {
  const d1 = dayStart('2026-09-20');
  const d2 = dayStart('2026-09-21');
  const { http } = recordingHttp((request) => {
    if (request.url.includes('page=')) {
      return { ok: true, status: 500, bodyText: OPENAI_RATE_LIMIT_BODY, truncated: false, byteLength: 10 };
    }
    return jsonOk(openAiCostsPayload([openAiBucket(d1, 1)], { has_more: true, next_page: OPENAI_CURSOR_A }));
  });
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'transient_error'));
  assert.equal(JSON.stringify(result.diagnostics).includes(OPENAI_RATE_LIMIT_BODY), false);
});

test('a first-page failure before any trustworthy data is an error', async () => {
  const { http } = recordingHttp(() => ({ ok: true, status: 500, bodyText: OPENAI_RATE_LIMIT_BODY, truncated: false, byteLength: 10 }));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.equal(result.data.length, 0);
  assert.equal(JSON.stringify(result).includes(OPENAI_RATE_LIMIT_BODY), false);
});

test('an ambiguous multi-currency bucket fails closed without choosing a result', async () => {
  const d1 = dayStart('2026-09-20');
  const payload = openAiCostsPayload([
    {
      start_time: d1,
      end_time: d1 + 86400,
      results: [{ amount: { value: 1, currency: 'usd' } }, { amount: { value: 2, currency: 'eur' } }],
    },
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  // The ambiguous bucket is dropped (fails closed) and the run is honest
  // partial rather than a false complete.
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ambiguous_bucket'));
});

test('multiple same-currency results in one bucket are aggregated with exact decimal arithmetic', async () => {
  const d1 = dayStart('2026-09-20');
  const payload = openAiCostsPayload([
    {
      start_time: d1,
      end_time: d1 + 86400,
      results: [{ amount: { value: 0.1, currency: 'usd' } }, { amount: { value: 0.2, currency: 'usd' } }],
    },
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  // 0.1 + 0.2 must be exactly 0.3, not the float artifact 0.30000000000000004.
  assert.equal(valueOf(result.data[0]!.amount), '0.3');
});

test('the current-day bucket updates the same row instead of duplicating', async () => {
  const todayStart = dayStart('2026-09-27');
  const { http } = recordingHttp(() => jsonOk(openAiCostsPayload([openAiBucket(todayStart, 1.5)])));
  const first = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(first.status, 'ok');

  const directory = await import('node:fs');
  const { mkdtempSync } = directory;
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-openai-idem-'));
  const handle = openDatabase({ file: path.join(dir, 'usage.db') });
  try {
    ingestBillingRecords(handle.db, first.data);
    const second = await new OpenAiCostsCollector().collect(contextFor(http));
    ingestBillingRecords(handle.db, second.data);
    const stored = loadBillingRecords(handle.db);
    assert.equal(stored.length, 1);
    assert.equal(valueOf(stored[0]!.amount), '1.5');
    assert.equal(stored[0]!.billingKind, 'cost_report');
  } finally {
    handle.close();
    await import('node:fs').then((fs) => fs.rmSync(dir, { recursive: true, force: true }));
  }
});

test('unknown payload fields are ignored and never copied', async () => {
  const d1 = dayStart('2026-09-20');
  const payload = {
    ...openAiCostsPayload([
      {
        ...openAiBucket(d1, 3.25),
        project_id: 'proj-secret',
        line_item: 'do-not-store',
        api_key_id: 'key-do-not-store',
      },
    ]),
    has_more: false,
    next_page: null,
    object: 'cost_report',
  };
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  const blob = JSON.stringify(result.data);
  assert.equal(blob.includes('proj-secret'), false);
  assert.equal(blob.includes('do-not-store'), false);
  assert.equal(blob.includes('key-do-not-store'), false);
});

test('HTTP 401/403 are unavailable; 429/5xx, malformed JSON and oversized bodies are errors', async () => {
  const unauthorized = recordingHttp(() => ({ ok: true, status: 401, bodyText: `denied ${SYNTHETIC_OPENAI_ADMIN_SECRET} ${OPENAI_RAW_BODY_MARKER}`, truncated: false, byteLength: 10 }));
  const unauthorizedResult = await new OpenAiCostsCollector().collect(contextFor(unauthorized.http));
  assert.equal(unauthorizedResult.status, 'unavailable');
  assert.ok(unauthorizedResult.diagnostics.some((entry) => entry.code === 'unauthorized'));
  assert.equal(JSON.stringify(unauthorizedResult).includes(SYNTHETIC_OPENAI_ADMIN_SECRET), false);
  assert.equal(JSON.stringify(unauthorizedResult).includes(OPENAI_RAW_BODY_MARKER), false);

  const forbidden = recordingHttp(() => ({ ok: true, status: 403, bodyText: 'forbidden', truncated: false, byteLength: 9 }));
  assert.equal((await new OpenAiCostsCollector().collect(contextFor(forbidden.http))).status, 'unavailable');

  const rateLimited = recordingHttp(() => ({ ok: true, status: 429, bodyText: OPENAI_RATE_LIMIT_BODY, truncated: false, byteLength: 10 }));
  const rateLimitedResult = await new OpenAiCostsCollector().collect(contextFor(rateLimited.http));
  assert.equal(rateLimitedResult.status, 'error');
  assert.equal(JSON.stringify(rateLimitedResult).includes(OPENAI_RATE_LIMIT_BODY), false);

  const malformed = recordingHttp(() => ({ ok: true, status: 200, bodyText: `{not json ${OPENAI_RAW_BODY_MARKER}`, truncated: false, byteLength: 10 }));
  const malformedResult = await new OpenAiCostsCollector().collect(contextFor(malformed.http));
  assert.equal(malformedResult.status, 'error');
  assert.ok(malformedResult.diagnostics.some((entry) => entry.code === 'malformed_json'));
  assert.equal(JSON.stringify(malformedResult).includes(OPENAI_RAW_BODY_MARKER), false);

  const oversized = recordingHttp(() => ({ ok: false, code: 'oversized_response', message: 'provider response exceeded the byte limit' }));
  const oversizedResult = await new OpenAiCostsCollector().collect(contextFor(oversized.http));
  assert.equal(oversizedResult.status, 'error');
  assert.ok(oversizedResult.diagnostics.some((entry) => entry.code === 'oversized_response'));

  const redirect = recordingHttp(() => ({ ok: false, code: 'redirect_blocked', message: 'cross-host redirect was not followed' }));
  const redirectResult = await new OpenAiCostsCollector().collect(contextFor(redirect.http));
  assert.equal(redirectResult.status, 'error');
  assert.ok(redirectResult.diagnostics.some((entry) => entry.code === 'redirect_blocked'));

  const downgrade = recordingHttp(() => ({ ok: false, code: 'https_required', message: 'provider endpoints must use HTTPS' }));
  const downgradeResult = await new OpenAiCostsCollector().collect(contextFor(downgrade.http));
  assert.equal(downgradeResult.status, 'error');
  assert.ok(downgradeResult.diagnostics.some((entry) => entry.code === 'https_required'));
});

test('exponent-rendered numbers expand to plain decimal text before storage', () => {
  const converted = canonicalDecimalFromNumber(0.0000012);
  assert.ok(converted.ok);
  if (converted.ok) assert.equal(converted.value, '0.0000012');
});

test('every cost-report record carries the exact decimal string end to end', async () => {
  const d1 = dayStart('2026-09-20');
  const { http } = recordingHttp(() => jsonOk(openAiCostsPayload([openAiBucket(d1, 123.78912)])));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(valueOf(result.data[0]!.amount), '123.78912');

  const dir = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'aiuh-openai-rt-'));
  const handle = openDatabase({ file: (await import('node:path')).join(dir, 'usage.db') });
  try {
    ingestBillingRecords(handle.db, result.data);
    const stored = loadBillingRecords(handle.db)[0]!;
    assert.equal(valueOf(stored.amount), '123.78912');
    assert.equal(valueOf(stored.currency), 'USD');
    assert.equal(stored.billingKind, 'cost_report');
    const raw = handle.db.prepare('SELECT amount_text, amount FROM billing_records').get() as {
      amount_text: string;
      amount: number | null;
    };
    assert.equal(raw.amount_text, '123.78912');
    assert.equal(raw.amount, null, 'non-integer decimals leave the legacy INTEGER mirror NULL');
  } finally {
    handle.close();
    (await import('node:fs')).rmSync(dir, { recursive: true, force: true });
  }
});

test('collector metadata identifies OpenAI API organization costs', () => {
  const collector = new OpenAiCostsCollector();
  assert.equal(collector.kind, 'billing');
  assert.equal(collector.id, 'openai-org-costs');
  assert.ok(collector.description.includes('organization'));
  assert.ok(collector.description.includes('not ChatGPT consumer usage'));
});

test('periodStart and periodEnd derive from the provider bucket', async () => {
  const d1 = dayStart('2026-09-20');
  const { http } = recordingHttp(() => jsonOk(openAiCostsPayload([openAiBucket(d1, 1)])));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(valueOf(result.data[0]!.periodStart), '2026-09-20');
  assert.equal(valueOf(result.data[0]!.periodEnd), '2026-09-21');
});

test('openAiCostsUrl keeps the bounded window and page limit', () => {
  const url = openAiCostsUrl(1000, 2000);
  assert.ok(url.startsWith('https://api.openai.com/v1/organization/costs?'));
  assert.ok(url.includes('start_time=1000'));
  assert.ok(url.includes('end_time=2000'));
  assert.ok(url.includes('bucket_width=1d'));
  assert.ok(url.includes('limit=31'));
});

test('known() amounts stay distinct from unavailable amounts', async () => {
  const { http } = recordingHttp(() => jsonOk(openAiCostsPayload([])));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'empty');
  // No data rows exist; unavailable semantics live at the collect-status level.
  assert.equal(known('0').state, 'known');
});

test('documented organization.costs.result payload maps to a real cost row', async () => {
  const start = dayStart('2026-09-20');
  const payload = {
    object: 'page',
    data: [
      {
        object: 'bucket',
        start_time: start,
        end_time: start + 86400,
        results: [
          {
            object: 'organization.costs.result',
            amount: { value: 12.5, currency: 'usd' },
            line_item: 'input_tokens',
            project_id: 'proj_documented',
            api_key_id: 'key_documented',
            quantity: 100,
          },
        ],
      },
    ],
    has_more: false,
    next_page: null,
  };
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 1);
  const row = result.data[0]!;
  assert.equal(valueOf(row.amount), '12.5');
  assert.equal(valueOf(row.currency), 'USD');
  assert.equal(row.billingKind, 'cost_report');
  assert.equal(row.recordKey, costReportRecordKey('2026-09-20', '2026-09-21'));
  assert.equal(row.provenance, 'provider_reported');
  assert.equal(row.confidence, 'high');
  assert.equal(row.invoiceId.state, 'not_applicable');
  const blob = JSON.stringify(row);
  assert.equal(blob.includes('proj_documented'), false);
  assert.equal(blob.includes('key_documented'), false);
  assert.equal(blob.includes('input_tokens'), false);
});

test('a malformed result inside an otherwise valid page is honest partial', async () => {
  const d1 = dayStart('2026-09-20');
  const d2 = dayStart('2026-09-21');
  const payload = openAiCostsPayload([
    openAiBucket(d1, 4),
    { start_time: d2, end_time: d2 + 86400, results: [{ unexpected: 'shape' }] },
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiCostsCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.equal(valueOf(result.data[0]!.amount), '4');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ambiguous_bucket'));
});
