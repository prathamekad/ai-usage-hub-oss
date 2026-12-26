import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BoundedHttpRequest, BoundedHttpRequestFn, BoundedHttpResult, CollectorContext } from '../src/collectors/types.ts';
import {
  AnthropicUsageCollector,
  ANTHROPIC_USAGE_URL,
  ANTHROPIC_VERSION_HEADER,
  anthropicUsageUrl,
} from '../src/collectors/anthropic/usage.ts';
import { mapAnthropicUsagePage } from '../src/collectors/anthropic/usage-map.ts';
import { ANTHROPIC_ADMIN_CREDENTIAL_NAME, staticSecretLookup } from '../src/net/secrets.ts';
import { completeUtcDaysWindow } from '../src/domain/period.ts';
import { valueOf } from '../src/domain/availability.ts';
import {
  ANTHROPIC_CURSOR_A,
  ANTHROPIC_RAW_BODY_MARKER,
  ANTHROPIC_RATE_LIMIT_BODY,
  SYNTHETIC_ANTHROPIC_ADMIN_SECRET,
  SYNTHETIC_ANTHROPIC_STANDARD_SECRET,
  anthropicUsageBucket,
  anthropicUsagePayload,
  anthropicUsageResult,
} from './helpers/anthropic.ts';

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
  secrets: Record<string, string> | null = { [ANTHROPIC_ADMIN_CREDENTIAL_NAME]: SYNTHETIC_ANTHROPIC_ADMIN_SECRET },
  extra: Partial<CollectorContext> = {},
): CollectorContext => ({
  httpRequest: http,
  lookupSecret: secrets === null ? staticSecretLookup({}) : staticSecretLookup(secrets),
  ...extra,
});

test('missing ANTHROPIC_ADMIN_KEY is unavailable and makes zero HTTP calls', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(anthropicUsagePayload([])));
  const result = await new AnthropicUsageCollector().collect(contextFor(http, null));
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
});

test('ordinary Anthropic inference credentials are not accepted as a fallback', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(anthropicUsagePayload([])));
  const result = await new AnthropicUsageCollector().collect(
    contextFor(http, { ANTHROPIC_API_KEY: SYNTHETIC_ANTHROPIC_STANDARD_SECRET }),
  );
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
});

test('offline mode makes zero Anthropic usage requests even when an admin key is present', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(anthropicUsagePayload([])));
  const result = await new AnthropicUsageCollector().collect(contextFor(http, undefined, { offline: true }));
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
});

test('requests hit only the messages usage URL with 1d buckets, version header, and model+service_tier grouping', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(anthropicUsagePayload([])));
  const result = await new AnthropicUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'empty');
  assert.equal(requests.length, 1);
  const url = requests[0]!.url;
  assert.ok(url.startsWith(ANTHROPIC_USAGE_URL), url);
  assert.ok(url.includes('bucket_width=1d'), url);
  assert.ok(url.includes('limit=31'), url);
  const params = new URL(url).searchParams;
  assert.deepEqual(params.getAll('group_by[]'), ['model', 'service_tier']);
  assert.deepEqual(params.getAll('group_by'), []);
  assert.equal(url.includes('workspace'), false, url);
  assert.equal(url.includes('account_id'), false, url);
  assert.equal(url.includes('context_window'), false, url);
  assert.equal(url.includes('inference_geo'), false, url);
  assert.equal(url.includes('speed'), false, url);
  const window = completeUtcDaysWindow(new Date());
  assert.ok(url.includes(`starting_at=${encodeURIComponent(window.start.toISOString())}`));
  assert.ok(url.includes(`ending_at=${encodeURIComponent(window.end.toISOString())}`));
  const header = Object.fromEntries(requests[0]!.headerPairs ?? []);
  assert.equal(header['x-api-key'], SYNTHETIC_ANTHROPIC_ADMIN_SECRET);
  assert.equal(header['anthropic-version'], ANTHROPIC_VERSION_HEADER);
});

test('documented data[].results[] payload maps cache-creation sum, web search, and Priority Tier', async () => {
  const payload = anthropicUsagePayload([
    anthropicUsageBucket('2026-09-20', [
      anthropicUsageResult({
        model: 'claude-sonnet-4-5',
        serviceTier: 'priority',
        uncached: 80,
        cacheRead: 10,
        cacheWrite5m: 4,
        cacheWrite1h: 6,
        output: 25,
        webSearch: 3,
      }),
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new AnthropicUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 1);
  const row = result.data[0]!;
  assert.equal(valueOf(row.tokens.input), 80);
  assert.equal(valueOf(row.tokens.cacheRead), 10);
  assert.equal(valueOf(row.tokens.cacheWrite), 10);
  assert.equal(valueOf(row.tokens.output), 25);
  assert.equal(row.tokens.reasoning.state, 'not_provided');
  assert.equal(row.providerInputTotal.state, 'not_provided');
  assert.equal(row.modelRequests.state, 'not_provided');
  assert.equal(valueOf(row.webSearchRequests), 3);
  assert.equal(valueOf(row.model), 'claude-sonnet-4-5');
  assert.equal(valueOf(row.serviceTier), 'priority');
  assert.equal(row.periodStart, '2026-09-20T00:00:00.000Z');
  assert.equal(row.account.state, 'not_provided');
});

test('Anthropic cache-creation overflow fails closed', () => {
  const mapped = mapAnthropicUsagePage(
    anthropicUsagePayload([
      anthropicUsageBucket('2026-09-20', [
        anthropicUsageResult({
          model: 'claude-sonnet-4-5',
          serviceTier: 'standard',
          cacheWrite5m: Number.MAX_SAFE_INTEGER,
          cacheWrite1h: 1,
        }),
      ]),
    ]),
    '2026-09-27T00:00:00.000Z',
  );
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(mapped.records.length, 0);
  assert.ok(mapped.degradedCodes.includes('cache_write_overflow'));
});

test('a single missing cache-creation TTL fails closed rather than under-counting', () => {
  const mapped = mapAnthropicUsagePage(
    anthropicUsagePayload([
      anthropicUsageBucket('2026-09-20', [
        {
          model: 'claude-sonnet-4-5',
          service_tier: 'standard',
          uncached_input_tokens: 1,
          output_tokens: 1,
          cache_creation: { ephemeral_5m_input_tokens: 4 },
        },
      ]),
    ]),
    '2026-09-27T00:00:00.000Z',
  );
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(mapped.records.length, 0);
  assert.ok(mapped.degradedCodes.includes('invalid_counter'));
});

test('known zero cache-creation stays known zero', () => {
  const mapped = mapAnthropicUsagePage(
    anthropicUsagePayload([
      anthropicUsageBucket('2026-09-20', [
        anthropicUsageResult({
          model: 'claude-sonnet-4-5',
          serviceTier: 'standard',
          uncached: 0,
          cacheRead: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          output: 0,
          webSearch: 0,
        }),
      ]),
    ]),
    '2026-09-27T00:00:00.000Z',
  );
  assert.equal(mapped.status, 'ok');
  if (mapped.status !== 'ok') return;
  assert.equal(valueOf(mapped.records[0]!.tokens.cacheWrite), 0);
  assert.equal(mapped.records[0]!.tokens.cacheWrite.state, 'known');
});

test('empty grouped buckets emit no fake model/tier row and stay complete', async () => {
  const payload = anthropicUsagePayload([
    anthropicUsageBucket('2026-09-20', []),
    anthropicUsageBucket('2026-09-21', [
      anthropicUsageResult({ model: 'claude-sonnet-4-5', serviceTier: 'standard', uncached: 1 }),
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new AnthropicUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 1);
});

test('malformed results make the page partial while retaining valid rows', async () => {
  const payload = anthropicUsagePayload([
    anthropicUsageBucket('2026-09-20', [
      anthropicUsageResult({ model: 'ok', serviceTier: 'standard', uncached: 1 }),
      { model: 'bad', service_tier: 'standard', uncached_input_tokens: -2 },
    ]),
  ]);
  const { http } = recordingHttp(() => jsonOk(payload));
  const result = await new AnthropicUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
});

test('pagination follows next_page until complete', async () => {
  const { http, requests } = recordingHttp((request) => {
    if (PAGE_PARAM.test(request.url)) {
      return jsonOk(
        anthropicUsagePayload([
          anthropicUsageBucket('2026-09-21', [anthropicUsageResult({ model: 'b', serviceTier: 'standard', uncached: 2 })]),
        ]),
      );
    }
    return jsonOk(
      anthropicUsagePayload(
        [anthropicUsageBucket('2026-09-20', [anthropicUsageResult({ model: 'a', serviceTier: 'standard', uncached: 1 })])],
        { has_more: true, next_page: ANTHROPIC_CURSOR_A },
      ),
    );
  });
  const result = await new AnthropicUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 2);
  assert.ok(PAGE_PARAM.test(requests[1]!.url));
});

test('has_more=true without a cursor is partial', async () => {
  const { http } = recordingHttp(() =>
    jsonOk(
      anthropicUsagePayload(
        [anthropicUsageBucket('2026-09-20', [anthropicUsageResult({ model: 'a', serviceTier: 'standard', uncached: 1 })])],
        { has_more: true },
      ),
    ),
  );
  const result = await new AnthropicUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'pagination_missing_cursor'));
});

test('a later-page failure after valid rows is partial', async () => {
  const { http } = recordingHttp((request) => {
    if (PAGE_PARAM.test(request.url)) {
      return { ok: true, status: 500, bodyText: ANTHROPIC_RATE_LIMIT_BODY, truncated: false, byteLength: 10 };
    }
    return jsonOk(
      anthropicUsagePayload(
        [anthropicUsageBucket('2026-09-20', [anthropicUsageResult({ model: 'a', serviceTier: 'standard', uncached: 1 })])],
        { has_more: true, next_page: ANTHROPIC_CURSOR_A },
      ),
    );
  });
  const result = await new AnthropicUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 1);
  assert.equal(JSON.stringify(result.diagnostics).includes(ANTHROPIC_RATE_LIMIT_BODY), false);
});

test('a first-page failure is an error', async () => {
  const { http } = recordingHttp(() => ({
    ok: true,
    status: 500,
    bodyText: ANTHROPIC_RATE_LIMIT_BODY,
    truncated: false,
    byteLength: 10,
  }));
  const result = await new AnthropicUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.equal(result.data.length, 0);
});

test('401 is unavailable and omits secrets and raw bodies', async () => {
  const { http } = recordingHttp(() => ({
    ok: true,
    status: 401,
    bodyText: ANTHROPIC_RAW_BODY_MARKER,
    truncated: false,
    byteLength: 10,
  }));
  const result = await new AnthropicUsageCollector().collect(contextFor(http));
  assert.equal(result.status, 'unavailable');
  const blob = JSON.stringify(result);
  assert.equal(blob.includes(SYNTHETIC_ANTHROPIC_ADMIN_SECRET), false);
  assert.equal(blob.includes(ANTHROPIC_RAW_BODY_MARKER), false);
  assert.equal(blob.toLowerCase().includes('x-api-key'), false);
});

test('anthropicUsageUrl is the documented messages usage endpoint', () => {
  const url = anthropicUsageUrl('2026-09-21T00:00:00.000Z', '2026-09-28T00:00:00.000Z');
  assert.ok(url.startsWith('https://api.anthropic.com/v1/organizations/usage_report/messages?'));
});
