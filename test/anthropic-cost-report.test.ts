import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BoundedHttpRequest, BoundedHttpRequestFn, BoundedHttpResult, CollectorContext } from '../src/collectors/types.ts';
import {
  ANTHROPIC_COST_REPORT_URL,
  ANTHROPIC_VERSION_HEADER,
  ANTHROPIC_MAX_PAGES,
  AnthropicCostReportCollector,
  PRIORITY_TIER_EXCLUSION_NOTE,
  anthropicCostReportUrl,
} from '../src/collectors/anthropic/cost-report.ts';
import { ANTHROPIC_ADMIN_CREDENTIAL_NAME, staticSecretLookup } from '../src/net/secrets.ts';
import { ingestBillingRecords } from '../src/storage/billing-ingest.ts';
import { loadBillingRecords } from '../src/storage/billing-query.ts';
import { openDatabase } from '../src/storage/db.ts';
import { valueOf } from '../src/domain/availability.ts';
import { costReportRecordKey, withBillingHash } from '../src/domain/records.ts';
import { mapAnthropicCostReportPage } from '../src/collectors/anthropic/map.ts';
import {
  ANTHROPIC_CURSOR_A,
  ANTHROPIC_CURSOR_B,
  ANTHROPIC_RAW_BODY_MARKER,
  ANTHROPIC_RATE_LIMIT_BODY,
  SYNTHETIC_ANTHROPIC_ADMIN_SECRET,
  SYNTHETIC_ANTHROPIC_STANDARD_SECRET,
  anthropicBucket,
  anthropicCostPayload,
  anthropicEmptyInterval,
} from './helpers/anthropic.ts';

const hasPageQuery = (url: string): boolean => /(?:^|[?&])page=/.test(url);
const hasNextPageQuery = (url: string): boolean => /(?:^|[?&])next_page=/.test(url);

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
  secrets: Record<string, string> | null = { [ANTHROPIC_ADMIN_CREDENTIAL_NAME]: SYNTHETIC_ANTHROPIC_ADMIN_SECRET },
  extra: Partial<CollectorContext> = {},
): CollectorContext => ({
  httpRequest: http,
  lookupSecret: secrets === null ? staticSecretLookup({}) : staticSecretLookup(secrets),
  ...extra,
});

test('missing ANTHROPIC_ADMIN_KEY is unavailable and makes zero HTTP calls', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(anthropicCostPayload([])));
  const result = await new AnthropicCostReportCollector().collect(contextFor(http, null));
  assert.equal(result.status, 'unavailable');
  assert.equal(result.data.length, 0);
  assert.equal(requests.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'missing_credential'));
});

test('a standard Anthropic API key is not accepted as a fallback credential', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(anthropicCostPayload([])));
  const result = await new AnthropicCostReportCollector().collect(
    contextFor(http, { ANTHROPIC_API_KEY: SYNTHETIC_ANTHROPIC_STANDARD_SECRET }),
  );
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
});

test('offline mode makes zero Anthropic requests even when an admin key is present', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(anthropicCostPayload([])));
  const result = await new AnthropicCostReportCollector().collect(contextFor(http, undefined, { offline: true }));
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'offline'));
});

test('requests carry the required anthropic-version header and 1d buckets', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(anthropicCostPayload([])));
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'empty');
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.ok(request.url.startsWith(ANTHROPIC_COST_REPORT_URL), request.url);
  assert.ok(request.url.includes('bucket_width=1d'), request.url);
  assert.equal(request.url.includes('group'), false);
  const headers = Object.fromEntries(request.headerPairs ?? []);
  assert.equal(headers['anthropic-version'], ANTHROPIC_VERSION_HEADER);
  assert.equal(headers['x-api-key'], SYNTHETIC_ANTHROPIC_ADMIN_SECRET);
  assert.equal(headers['Authorization'], undefined);
});

test('exact fractional cents round-trip without Number, rounding, or dollar conversion', async () => {
  const { http } = recordingHttp(() =>
    jsonOk(anthropicCostPayload([anthropicBucket('2026-09-20', '123.78912'), anthropicBucket('2026-09-21', '0', '2026-09-22')])),
  );
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 2);
  const fractional = result.data.find((record) => valueOf(record.periodStart) === '2026-09-20')!;
  assert.equal(valueOf(fractional.amount), '123.78912');
  assert.equal(valueOf(fractional.currency), 'USD_CENT');
  assert.equal(fractional.billingKind, 'cost_report');
  assert.equal(fractional.recordKey, costReportRecordKey('2026-09-20', '2026-09-20'));
  assert.equal(fractional.provenance, 'provider_reported');
  assert.equal(fractional.confidence, 'high');
  assert.equal(fractional.invoiceId.state, 'not_applicable');
  assert.equal(fractional.invoiceStatus.state, 'not_applicable');

  const zero = result.data.find((record) => valueOf(record.periodStart) === '2026-09-21')!;
  assert.equal(zero.amount.state, 'known');
  assert.equal(valueOf(zero.amount), '0');
});

test('a malformed decimal string fails closed for that bucket', async () => {
  const { http } = recordingHttp(() =>
    jsonOk(anthropicCostPayload([anthropicBucket('2026-09-20', '1e5'), anthropicBucket('2026-09-21', '2.5')])),
  );
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  // The malformed bucket is never stored, but the valid one is retained with
  // honest partial semantics — never a false complete report.
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.equal(valueOf(result.data[0]!.amount), '2.5');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ambiguous_bucket'));
});

test('pagination follows next_page until complete', async () => {
  const { http, requests } = recordingHttp((request) => {
    if (hasPageQuery(request.url)) {
      return jsonOk(anthropicCostPayload([anthropicBucket('2026-09-21', '2')], { has_more: false }));
    }
    return jsonOk(anthropicCostPayload([anthropicBucket('2026-09-20', '1')], { has_more: true, next_page: ANTHROPIC_CURSOR_A }));
  });
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 2);
  assert.equal(requests.length, 2);
  assert.equal(hasPageQuery(requests[0]!.url), false);
  assert.equal(hasPageQuery(requests[1]!.url), true);
  assert.equal(hasNextPageQuery(requests[1]!.url), false);
  assert.ok(requests[1]!.url.includes(`page=${encodeURIComponent(ANTHROPIC_CURSOR_A)}`));
});

test('a repeated cursor stops pagination as partial', async () => {
  const { http } = recordingHttp((request) => {
    if (request.url.includes(ANTHROPIC_CURSOR_B)) {
      return jsonOk(anthropicCostPayload([anthropicBucket('2026-09-22', '3')], { has_more: true, next_page: ANTHROPIC_CURSOR_A }));
    }
    return jsonOk(anthropicCostPayload([anthropicBucket('2026-09-20', '1')], { has_more: true, next_page: ANTHROPIC_CURSOR_A }));
  });
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_repeated_cursor'));
});

test('has_more=true without a cursor is partial', async () => {
  const { http } = recordingHttp(() =>
    jsonOk(anthropicCostPayload([anthropicBucket('2026-09-20', '1')], { has_more: true })),
  );
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_missing_cursor'));
});

test('a later-page failure after validated rows is partial, never ok', async () => {
  const { http } = recordingHttp((request) => {
    if (hasPageQuery(request.url)) {
      return { ok: true, status: 503, bodyText: ANTHROPIC_RATE_LIMIT_BODY, truncated: false, byteLength: 10 };
    }
    return jsonOk(anthropicCostPayload([anthropicBucket('2026-09-20', '1')], { has_more: true, next_page: ANTHROPIC_CURSOR_A }));
  });
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'transient_error'));
  assert.equal(JSON.stringify(result.diagnostics).includes(ANTHROPIC_RATE_LIMIT_BODY), false);
});

test('an ambiguous bucket fails closed instead of guessing', async () => {
  const payload = anthropicCostPayload([
    { starting_at: '2026-09-20T00:00:00Z', ending_at: '2026-09-20T23:59:59Z', results: [{ unexpected: 'shape' }] },
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  // The ambiguous bucket is dropped (fails closed) and the run is honest
  // partial rather than a false complete.
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ambiguous_bucket'));
});

test('multiple cost entries in one bucket sum exactly', () => {
  const mapped = mapAnthropicCostReportPage(
    anthropicCostPayload([
      { starting_at: '2026-09-20T00:00:00Z', ending_at: '2026-09-20T23:59:59Z', results: [{ amount: '0.1' }, { amount: '0.2' }] },
    ]),
    '2026-09-27T00:00:00.000Z',
  );
  assert.equal(mapped.status, 'ok');
  if (mapped.status === 'ok') {
    assert.equal(mapped.records.length, 1);
    assert.equal(valueOf(mapped.records[0]!.amount), '0.3');
  }
});

test('same bucket with a changed amount updates the same row', async () => {
  const dir = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'aiuh-anthropic-idem-'));
  const handle = openDatabase({ file: (await import('node:path')).join(dir, 'usage.db') });
  try {
    const { http } = recordingHttp(() => jsonOk(anthropicCostPayload([anthropicBucket('2026-09-20', '1.25')])));
    const first = await new AnthropicCostReportCollector().collect(contextFor(http));
    ingestBillingRecords(handle.db, first.data);
    const stored = loadBillingRecords(handle.db);
    assert.equal(stored.length, 1);
    assert.equal(valueOf(stored[0]!.amount), '1.25');

    // Same bucket, different amount: updates in place, never duplicates.
    const changed = withBillingHash({
      ...first.data[0]!,
      amount: { state: 'known' as const, value: '9.75' },
      observedAt: '2026-09-28T00:00:00.000Z',
    });
    const summary = ingestBillingRecords(handle.db, [changed]);
    assert.equal(summary.inserted, 0);
    assert.equal(summary.updated, 1);
    assert.equal(loadBillingRecords(handle.db).length, 1);
    assert.equal(valueOf(loadBillingRecords(handle.db)[0]!.amount), '9.75');
  } finally {
    handle.close();
    (await import('node:fs')).rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace ids, descriptions and model dimensions are never copied', async () => {
  const payload = anthropicCostPayload([
    {
      starting_at: '2026-09-20T00:00:00Z',
      ending_at: '2026-09-20T23:59:59Z',
      workspace_id: 'ws-do-not-store',
      description: 'line item do not store',
      model: 'claude-do-not-store',
      api_key_id: 'ak-do-not-store',
      results: [{ amount: '5', currency: 'USD', workspace_id: 'ws-nested' }],
    },
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  const blob = JSON.stringify(result.data);
  assert.equal(blob.includes('ws-do-not-store'), false);
  assert.equal(blob.includes('ws-nested'), false);
  assert.equal(blob.includes('do not store'), false);
  assert.equal(blob.includes('claude-do-not-store'), false);
  assert.equal(blob.includes('ak-do-not-store'), false);
});

test('the collector description surfaces the Priority Tier exclusion', () => {
  const collector = new AnthropicCostReportCollector();
  assert.ok(collector.description.includes(PRIORITY_TIER_EXCLUSION_NOTE));
  assert.ok(collector.description.includes('not a complete Anthropic bill'));
  assert.equal(collector.id, 'anthropic-org-cost-report');
  assert.equal(collector.kind, 'billing');
});

test('HTTP 401/403 are unavailable; 429/5xx, malformed JSON, oversized and redirects are errors', async () => {
  const unauthorized = recordingHttp(() => ({ ok: true, status: 401, bodyText: `denied ${SYNTHETIC_ANTHROPIC_ADMIN_SECRET} ${ANTHROPIC_RAW_BODY_MARKER}`, truncated: false, byteLength: 10 }));
  const unauthorizedResult = await new AnthropicCostReportCollector().collect(contextFor(unauthorized.http));
  assert.equal(unauthorizedResult.status, 'unavailable');
  assert.equal(JSON.stringify(unauthorizedResult).includes(SYNTHETIC_ANTHROPIC_ADMIN_SECRET), false);
  assert.equal(JSON.stringify(unauthorizedResult).includes(ANTHROPIC_RAW_BODY_MARKER), false);
  assert.equal(JSON.stringify(unauthorizedResult).toLowerCase().includes('x-api-key'), false);

  const forbidden = recordingHttp(() => ({ ok: true, status: 403, bodyText: 'forbidden', truncated: false, byteLength: 9 }));
  assert.equal((await new AnthropicCostReportCollector().collect(contextFor(forbidden.http))).status, 'unavailable');

  const rateLimited = recordingHttp(() => ({ ok: true, status: 429, bodyText: ANTHROPIC_RATE_LIMIT_BODY, truncated: false, byteLength: 10 }));
  const rateLimitedResult = await new AnthropicCostReportCollector().collect(contextFor(rateLimited.http));
  assert.equal(rateLimitedResult.status, 'error');
  assert.equal(JSON.stringify(rateLimitedResult).includes(ANTHROPIC_RATE_LIMIT_BODY), false);

  const malformed = recordingHttp(() => ({ ok: true, status: 200, bodyText: `{bad ${ANTHROPIC_RAW_BODY_MARKER}`, truncated: false, byteLength: 5 }));
  const malformedResult = await new AnthropicCostReportCollector().collect(contextFor(malformed.http));
  assert.equal(malformedResult.status, 'error');
  assert.ok(malformedResult.diagnostics.some((entry) => entry.code === 'malformed_json'));
  assert.equal(JSON.stringify(malformedResult).includes(ANTHROPIC_RAW_BODY_MARKER), false);

  const oversized = recordingHttp(() => ({ ok: false, code: 'oversized_response', message: 'provider response exceeded the byte limit' }));
  assert.ok((await new AnthropicCostReportCollector().collect(contextFor(oversized.http))).diagnostics.some((entry) => entry.code === 'oversized_response'));

  const redirect = recordingHttp(() => ({ ok: false, code: 'redirect_blocked', message: 'cross-host redirect was not followed' }));
  assert.ok((await new AnthropicCostReportCollector().collect(contextFor(redirect.http))).diagnostics.some((entry) => entry.code === 'redirect_blocked'));
});

test('exact decimal cents survive mapper, BillingRecord, SQLite and query end to end', async () => {
  const { http } = recordingHttp(() => jsonOk(anthropicCostPayload([anthropicBucket('2026-09-20', '123.78912')])));
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  const dir = (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'aiuh-anthropic-rt-'));
  const handle = openDatabase({ file: (await import('node:path')).join(dir, 'usage.db') });
  try {
    ingestBillingRecords(handle.db, result.data);
    const stored = loadBillingRecords(handle.db)[0]!;
    assert.equal(valueOf(stored.amount), '123.78912');
    assert.equal(valueOf(stored.currency), 'USD_CENT');
    const raw = handle.db.prepare('SELECT amount_text, amount FROM billing_records').get() as {
      amount_text: string;
      amount: number | null;
    };
    assert.equal(raw.amount_text, '123.78912');
    assert.equal(raw.amount, null);
    const json = JSON.parse(JSON.stringify(stored)) as { amount: { value?: string } };
    assert.equal(json.amount.value, '123.78912');
  } finally {
    handle.close();
    (await import('node:fs')).rmSync(dir, { recursive: true, force: true });
  }
});

test('request URL uses the fixed origin and bounded window', () => {
  const url = anthropicCostReportUrl('2026-09-20T00:00:00.000Z', '2026-09-27T00:00:00.000Z');
  assert.ok(url.startsWith('https://api.anthropic.com/v1/organizations/cost_report?'));
  assert.ok(url.includes('bucket_width=1d'));
  assert.ok(url.includes('limit=31'));
});

test('documented cost_report results payload maps to a real cost row', async () => {
  const payload = {
    data: [
      {
        starting_at: '2026-09-20T00:00:00Z',
        ending_at: '2026-09-20T23:59:59Z',
        results: [
          {
            amount: '123.78912',
            currency: 'USD',
            cost_type: 'tokens',
            description: 'do-not-copy',
            model: 'claude-documented',
            workspace_id: 'ws-documented',
          },
        ],
      },
    ],
    has_more: false,
    next_page: null,
  };
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 1);
  const row = result.data[0]!;
  assert.equal(valueOf(row.amount), '123.78912');
  assert.equal(valueOf(row.currency), 'USD_CENT');
  assert.equal(row.billingKind, 'cost_report');
  assert.equal(row.recordKey, costReportRecordKey('2026-09-20', '2026-09-20'));
  assert.equal(row.provenance, 'provider_reported');
  assert.equal(row.confidence, 'high');
  assert.equal(row.invoiceId.state, 'not_applicable');
  const blob = JSON.stringify(row);
  assert.equal(blob.includes('do-not-copy'), false);
  assert.equal(blob.includes('claude-documented'), false);
  assert.equal(blob.includes('ws-documented'), false);
});

test('an empty results interval is a known zero and keeps the run ok', async () => {
  const { http } = recordingHttp(() =>
    jsonOk(
      anthropicCostPayload(
        [anthropicBucket('2026-09-20', '1.25'), anthropicEmptyInterval('2026-09-21')],
        { has_more: false },
      ),
    ),
  );
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 2);
  const zero = result.data.find((record) => valueOf(record.periodStart) === '2026-09-21')!;
  assert.equal(zero.amount.state, 'known');
  assert.equal(valueOf(zero.amount), '0');
  assert.equal(valueOf(zero.currency), 'USD_CENT');
  assert.equal(zero.billingKind, 'cost_report');
  assert.equal(zero.recordKey, costReportRecordKey('2026-09-21', '2026-09-21'));
  assert.equal(zero.provenance, 'provider_reported');
  assert.equal(zero.confidence, 'high');
  assert.equal(result.diagnostics.some((entry) => entry.code === 'ambiguous_bucket'), false);
});

test('a numeric amount is not coerced and fails closed for that bucket', async () => {
  const payload = anthropicCostPayload([
    anthropicBucket('2026-09-20', '2.5'),
    {
      starting_at: '2026-09-21T00:00:00Z',
      ending_at: '2026-09-21T23:59:59Z',
      results: [{ amount: 123.78912, currency: 'USD' }],
    },
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.equal(valueOf(result.data[0]!.amount), '2.5');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ambiguous_bucket'));
});

test('a malformed result inside an otherwise valid page is honest partial', async () => {
  const payload = anthropicCostPayload([
    anthropicBucket('2026-09-20', '2.5'),
    { starting_at: '2026-09-21T00:00:00Z', ending_at: '2026-09-21T23:59:59Z', results: [{ unexpected: 'shape' }] },
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.equal(valueOf(result.data[0]!.amount), '2.5');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'ambiguous_bucket'));
});

test('page-cap exhaustion is partial, never ok', async () => {
  let n = 0;
  const { http, requests } = recordingHttp(() => {
    n += 1;
    const day = String(n).padStart(2, '0');
    return jsonOk(
      anthropicCostPayload([anthropicBucket(`2026-09-${day}`, String(n))], {
        has_more: true,
        next_page: `cursor_${n}`,
      }),
    );
  });
  const result = await new AnthropicCostReportCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(requests.length, ANTHROPIC_MAX_PAGES);
  assert.equal(result.data.length, ANTHROPIC_MAX_PAGES);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_page_cap'));
  assert.equal(hasPageQuery(requests[1]!.url), true);
  assert.equal(hasNextPageQuery(requests[1]!.url), false);
});
