import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BoundedHttpRequest, BoundedHttpRequestFn, BoundedHttpResult, CollectorContext } from '../src/collectors/types.ts';
import { OpenAiUsageCollector, OPENAI_USAGE_URL, openAiUsageUrl } from '../src/collectors/openai/usage.ts';
import { mapOpenAiUsagePage } from '../src/collectors/openai/usage-map.ts';
import { OPENAI_ADMIN_CREDENTIAL_NAME, staticSecretLookup } from '../src/net/secrets.ts';
import { completeUtcDaysWindow } from '../src/domain/period.ts';
import { valueOf } from '../src/domain/availability.ts';
import {
  OPENAI_CURSOR_A,
  OPENAI_CURSOR_B,
  OPENAI_RAW_BODY_MARKER,
  OPENAI_RATE_LIMIT_BODY,
  SYNTHETIC_OPENAI_ADMIN_SECRET,
  SYNTHETIC_OPENAI_STANDARD_SECRET,
  dayStart,
  openAiUsageBucket,
  openAiUsagePayload,
  openAiUsageResult,
} from './helpers/openai.ts';

const PAGE_PARAM = /(?:^|[?&])page=/;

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
  const { http, requests } = recordingHttp(() => jsonOk(openAiUsagePayload([])));
  const result = await new OpenAiUsageCollector().collect(contextFor(http, null));
  assert.equal(result.status, 'unavailable');
  assert.equal(result.data.length, 0);
  assert.equal(requests.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'missing_credential'));
});

test('the standard inference credential is not accepted as a fallback', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(openAiUsagePayload([])));
  const result = await new OpenAiUsageCollector().collect(contextFor(http, { OPENAI_API_KEY: SYNTHETIC_OPENAI_STANDARD_SECRET }));
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
});

test('offline mode makes zero OpenAI usage requests even when an admin key is present', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(openAiUsagePayload([])));
  const result = await new OpenAiUsageCollector().collect(contextFor(http, undefined, { offline: true }));
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'offline'));
});

test('requests hit only the completions usage URL with 1d buckets and model+service_tier grouping', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(openAiUsagePayload([])));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'empty');
  assert.equal(requests.length, 1);
  const url = requests[0]!.url;
  assert.ok(url.startsWith(OPENAI_USAGE_URL), url);
  assert.ok(url.includes('bucket_width=1d'), url);
  assert.ok(url.includes('limit=31'), url);
  const params = new URL(url).searchParams;
  assert.deepEqual(params.getAll('group_by'), ['model', 'service_tier']);
  assert.deepEqual(params.getAll('group_by[]'), []);
  assert.equal(url.includes('project'), false, url);
  assert.equal(url.includes('user_id'), false, url);
  assert.equal(url.includes('batch'), false, url);
  const window = completeUtcDaysWindow(new Date());
  assert.ok(url.includes(`start_time=${Math.floor(window.start.getTime() / 1000)}`));
  assert.ok(url.includes(`end_time=${Math.floor(window.end.getTime() / 1000)}`));
  const header = Object.fromEntries(requests[0]!.headerPairs ?? []);
  assert.equal(header['Authorization'], `Bearer ${SYNTHETIC_OPENAI_ADMIN_SECRET}`);
});

test('documented data[].results[] payload maps uncached/cache/output and keeps inclusive input separate', async () => {
  const d1 = dayStart('2026-09-20');
  const payload = openAiUsagePayload([
    openAiUsageBucket(d1, [
      openAiUsageResult({
        model: 'gpt-4.1',
        serviceTier: 'default',
        inputUncached: 100,
        inputCached: 20,
        inputCacheWrite: 5,
        output: 40,
        inputTokens: 125,
        modelRequests: 7,
      }),
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 1);
  const row = result.data[0]!;
  assert.equal(valueOf(row.tokens.input), 100);
  assert.equal(valueOf(row.tokens.cacheRead), 20);
  assert.equal(valueOf(row.tokens.cacheWrite), 5);
  assert.equal(valueOf(row.tokens.output), 40);
  assert.equal(row.tokens.reasoning.state, 'not_provided');
  assert.equal(valueOf(row.providerInputTotal), 125);
  assert.equal(valueOf(row.modelRequests), 7);
  assert.equal(row.webSearchRequests.state, 'not_provided');
  assert.equal(valueOf(row.model), 'gpt-4.1');
  assert.equal(valueOf(row.serviceTier), 'default');
  assert.equal(row.periodStart, '2026-09-20T00:00:00.000Z');
  assert.equal(row.periodEnd, '2026-09-21T00:00:00.000Z');
  assert.equal(row.account.state, 'not_provided');
  assert.equal(row.provenance, 'provider_reported');
});

test('inclusive input_tokens is not mapped into tokens.input', () => {
  const mapped = mapOpenAiUsagePage(
    openAiUsagePayload([
      openAiUsageBucket(dayStart('2026-09-20'), [
        openAiUsageResult({
          model: 'gpt-4.1',
          serviceTier: 'default',
          inputUncached: 3,
          inputCached: 1,
          inputTokens: 4,
          output: 0,
        }),
      ]),
    ]),
    '2026-09-27T00:00:00.000Z',
  );
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(valueOf(mapped.records[0]!.tokens.input), 3);
  assert.equal(valueOf(mapped.records[0]!.providerInputTotal), 4);
});

test('provider input-total mismatch keeps reported values and degrades the run', async () => {
  const payload = openAiUsagePayload([
    openAiUsageBucket(dayStart('2026-09-20'), [
      openAiUsageResult({
        model: 'gpt-4.1',
        serviceTier: 'default',
        inputUncached: 500,
        inputCached: 400,
        inputCacheWrite: 100,
        inputTokens: 900,
        output: 1,
      }),
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.equal(valueOf(result.data[0]!.tokens.input), 500);
  assert.equal(valueOf(result.data[0]!.tokens.cacheRead), 400);
  assert.equal(valueOf(result.data[0]!.tokens.cacheWrite), 100);
  assert.equal(valueOf(result.data[0]!.providerInputTotal), 900);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'provider_input_total_mismatch'));
});

test('documented inclusive input_tokens includes cache-write and stays ok', async () => {
  const payload = openAiUsagePayload([
    openAiUsageBucket(dayStart('2026-09-20'), [
      openAiUsageResult({
        model: 'gpt-4.1',
        serviceTier: 'default',
        inputUncached: 500,
        inputCached: 400,
        inputCacheWrite: 100,
        inputTokens: 1000,
        output: 0,
      }),
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 1);
  const row = result.data[0]!;
  assert.equal(valueOf(row.tokens.input), 500);
  assert.equal(valueOf(row.tokens.cacheRead), 400);
  assert.equal(valueOf(row.tokens.cacheWrite), 100);
  assert.equal(valueOf(row.providerInputTotal), 1000);
  assert.equal(
    result.diagnostics.some((entry) => entry.code === 'provider_input_total_mismatch'),
    false,
  );
});

test('inclusive input consistency is not claimed when a required component is missing', () => {
  const mapped = mapOpenAiUsagePage(
    openAiUsagePayload([
      openAiUsageBucket(dayStart('2026-09-20'), [
        {
          object: 'organization.usage.completions.result',
          model: 'gpt-4.1',
          service_tier: 'default',
          input_uncached_tokens: 500,
          input_cached_tokens: 400,
          input_tokens: 1000,
          output_tokens: 0,
        },
      ]),
    ]),
    '2026-09-27T00:00:00.000Z',
  );
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(mapped.degradedCodes.includes('provider_input_total_mismatch'), false);
  assert.equal(mapped.records[0]!.tokens.cacheWrite.state, 'not_provided');
  assert.equal(valueOf(mapped.records[0]!.providerInputTotal), 1000);
});

test('known zero counters stay known zero and missing counters stay unavailable', () => {
  const mapped = mapOpenAiUsagePage(
    openAiUsagePayload([
      openAiUsageBucket(dayStart('2026-09-20'), [
        {
          object: 'organization.usage.completions.result',
          input_uncached_tokens: 0,
          output_tokens: 0,
          num_model_requests: 0,
          model: 'gpt-4.1',
          service_tier: 'default',
        },
      ]),
    ]),
    '2026-09-27T00:00:00.000Z',
  );
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  const row = mapped.records[0]!;
  assert.equal(row.tokens.input.state, 'known');
  assert.equal(valueOf(row.tokens.input), 0);
  assert.equal(row.tokens.cacheRead.state, 'not_provided');
  assert.equal(row.providerInputTotal.state, 'not_provided');
});

test('negative, fractional, unsafe, and string counters are skipped as partial', async () => {
  const d1 = dayStart('2026-09-20');
  const payload = openAiUsagePayload([
    openAiUsageBucket(d1, [
      openAiUsageResult({ model: 'ok', serviceTier: 'default', inputUncached: 1, output: 1 }),
      openAiUsageResult({ model: 'bad-neg', serviceTier: 'default', inputUncached: -1, output: 1 }),
      openAiUsageResult({ model: 'bad-frac', serviceTier: 'default', extra: { input_uncached_tokens: 1.5 } }),
      { model: 'bad-string', service_tier: 'default', input_uncached_tokens: '10', output_tokens: 1 },
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.equal(valueOf(result.data[0]!.model), 'ok');
});

test('MAX_SAFE_INTEGER is accepted', async () => {
  const payload = openAiUsagePayload([
    openAiUsageBucket(dayStart('2026-09-20'), [
      openAiUsageResult({
        model: 'gpt-4.1',
        serviceTier: 'default',
        inputUncached: Number.MAX_SAFE_INTEGER,
        inputCached: 0,
        inputTokens: Number.MAX_SAFE_INTEGER,
        output: 0,
      }),
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(valueOf(result.data[0]!.tokens.input), Number.MAX_SAFE_INTEGER);
});

test('empty grouped buckets emit no fake model/tier row and stay complete', async () => {
  const payload = openAiUsagePayload([
    openAiUsageBucket(dayStart('2026-09-20'), []),
    openAiUsageBucket(dayStart('2026-09-21'), [
      openAiUsageResult({ model: 'gpt-4.1', serviceTier: 'default', inputUncached: 1, output: 0 }),
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 1);
});

test('duplicate identities in one response are not last-write-win', async () => {
  const d1 = dayStart('2026-09-20');
  const payload = openAiUsagePayload([
    openAiUsageBucket(d1, [
      openAiUsageResult({ model: 'gpt-4.1', serviceTier: 'default', inputUncached: 1, output: 1 }),
      openAiUsageResult({ model: 'gpt-4.1', serviceTier: 'default', inputUncached: 9, output: 9 }),
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.equal(valueOf(result.data[0]!.tokens.input), 1);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'duplicate_identity'));
});

test('pagination follows next_page until complete', async () => {
  const d1 = dayStart('2026-09-20');
  const d2 = dayStart('2026-09-21');
  const { http, requests } = recordingHttp((request) => {
    if (PAGE_PARAM.test(request.url)) {
      return jsonOk(
        openAiUsagePayload([openAiUsageBucket(d2, [openAiUsageResult({ model: 'b', serviceTier: 'default', inputUncached: 2 })])]),
      );
    }
    return jsonOk(
      openAiUsagePayload([openAiUsageBucket(d1, [openAiUsageResult({ model: 'a', serviceTier: 'default', inputUncached: 1 })])], {
        has_more: true,
        next_page: OPENAI_CURSOR_A,
      }),
    );
  });
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 2);
  assert.equal(requests.length, 2);
  assert.ok(PAGE_PARAM.test(requests[1]!.url));
  assert.equal(requests[1]!.url.includes('next_page='), false);
});

test('a repeated cursor stops pagination as partial without dropping valid rows', async () => {
  const { http } = recordingHttp(() =>
    jsonOk(
      openAiUsagePayload(
        [openAiUsageBucket(dayStart('2026-09-20'), [openAiUsageResult({ model: 'a', serviceTier: 'default', inputUncached: 1 })])],
        { has_more: true, next_page: OPENAI_CURSOR_A },
      ),
    ),
  );
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_repeated_cursor'));
});

test('an A-B-A cursor cycle stops pagination as partial without dropping valid rows', async () => {
  const { http, requests } = recordingHttp((request) => {
    if (request.url.includes(OPENAI_CURSOR_B)) {
      return jsonOk(
        openAiUsagePayload(
          [openAiUsageBucket(dayStart('2026-09-22'), [openAiUsageResult({ model: 'c', serviceTier: 'default', inputUncached: 3 })])],
          { has_more: true, next_page: OPENAI_CURSOR_A },
        ),
      );
    }
    if (request.url.includes(OPENAI_CURSOR_A)) {
      return jsonOk(
        openAiUsagePayload(
          [openAiUsageBucket(dayStart('2026-09-21'), [openAiUsageResult({ model: 'b', serviceTier: 'default', inputUncached: 2 })])],
          { has_more: true, next_page: OPENAI_CURSOR_B },
        ),
      );
    }
    return jsonOk(
      openAiUsagePayload(
        [openAiUsageBucket(dayStart('2026-09-20'), [openAiUsageResult({ model: 'a', serviceTier: 'default', inputUncached: 1 })])],
        { has_more: true, next_page: OPENAI_CURSOR_A },
      ),
    );
  });
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 3);
  assert.equal(requests.length, 3);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_repeated_cursor'));
});

test('has_more=true without a cursor is partial', async () => {
  const { http } = recordingHttp(() =>
    jsonOk(
      openAiUsagePayload(
        [openAiUsageBucket(dayStart('2026-09-20'), [openAiUsageResult({ model: 'a', serviceTier: 'default', inputUncached: 1 })])],
        { has_more: true },
      ),
    ),
  );
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_missing_cursor'));
});

test('a later-page HTTP failure after valid rows is partial, never ok', async () => {
  const { http } = recordingHttp((request) => {
    if (PAGE_PARAM.test(request.url)) {
      return { ok: true, status: 500, bodyText: OPENAI_RATE_LIMIT_BODY, truncated: false, byteLength: 10 };
    }
    return jsonOk(
      openAiUsagePayload(
        [openAiUsageBucket(dayStart('2026-09-20'), [openAiUsageResult({ model: 'a', serviceTier: 'default', inputUncached: 1 })])],
        { has_more: true, next_page: OPENAI_CURSOR_A },
      ),
    );
  });
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.equal(JSON.stringify(result.diagnostics).includes(OPENAI_RATE_LIMIT_BODY), false);
});

test('a first-page failure before any trustworthy data is an error', async () => {
  const { http } = recordingHttp(() => ({ ok: true, status: 500, bodyText: OPENAI_RATE_LIMIT_BODY, truncated: false, byteLength: 10 }));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.equal(result.data.length, 0);
});

test('page-cap exhaustion is partial', async () => {
  let page = 0;
  const { http, requests } = recordingHttp(() => {
    page += 1;
    return jsonOk(
      openAiUsagePayload(
        [openAiUsageBucket(dayStart('2026-09-20'), [openAiUsageResult({ model: `m${page}`, serviceTier: 'default', inputUncached: 1 })])],
        { has_more: true, next_page: `cursor-${page}` },
      ),
    );
  });
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(requests.length, 8);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_page_cap'));
});

test('401 is unavailable and diagnostics omit secrets and raw bodies', async () => {
  const { http } = recordingHttp(() => ({
    ok: true,
    status: 401,
    bodyText: OPENAI_RAW_BODY_MARKER,
    truncated: false,
    byteLength: 10,
  }));
  const result = await new OpenAiUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'unavailable');
  const blob = JSON.stringify(result);
  assert.equal(blob.includes(SYNTHETIC_OPENAI_ADMIN_SECRET), false);
  assert.equal(blob.includes(OPENAI_RAW_BODY_MARKER), false);
});

test('openAiUsageUrl is the documented completions endpoint', () => {
  const url = openAiUsageUrl(1, 2);
  assert.ok(url.startsWith('https://api.openai.com/v1/organization/usage/completions?'));
});
