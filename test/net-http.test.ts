import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBoundedHttpRequestFn } from '../src/net/http.ts';
import { bearerCredentialHeader } from '../src/net/secrets.ts';
import { SYNTHETIC_BAI_SECRET } from './helpers/bai.ts';

const textResponse = (status: number, body: string, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers });

test('HTTP client rejects non-HTTPS URLs without calling fetch', async () => {
  let called = 0;
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => {
      called += 1;
      return textResponse(200, '{}');
    },
  });
  const result = await http({ method: 'GET', url: 'http://api.b.ai/v1/balance' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'https_required');
  assert.equal(called, 0);
});

test('HTTP client does not follow a cross-host redirect and does not return header values', async () => {
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () =>
      textResponse(302, '', { location: 'https://evil.example/steal' }),
  });
  const result = await http({
    method: 'GET',
    url: 'https://api.b.ai/v1/balance',
    headerPairs: [bearerCredentialHeader(SYNTHETIC_BAI_SECRET)],
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'redirect_blocked');
    assert.equal(result.message.includes(SYNTHETIC_BAI_SECRET), false);
    assert.equal(result.message.toLowerCase().includes('authorization'), false);
    assert.equal(result.message.includes('evil.example'), false);
  }
});

test('HTTP client follows a same-host HTTPS redirect', async () => {
  const urls: string[] = [];
  const http = createBoundedHttpRequestFn({
    fetchImpl: async (input) => {
      const url = String(input);
      urls.push(url);
      if (url === 'https://api.b.ai/v1/balance') {
        return textResponse(307, '', { location: 'https://api.b.ai/v1/balance/current' });
      }
      return textResponse(200, '{"success":true}');
    },
  });
  const result = await http({ method: 'GET', url: 'https://api.b.ai/v1/balance' });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.status, 200);
    assert.equal(result.bodyText, '{"success":true}');
  }
  assert.equal(urls.length, 2);
});

test('HTTP client treats an oversized body as an error and does not return it', async () => {
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => textResponse(200, 'x'.repeat(200)),
  });
  const result = await http({
    method: 'GET',
    url: 'https://api.b.ai/v1/balance',
    maxResponseBytes: 50,
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'oversized_response');
    assert.equal(result.message.includes('x'.repeat(20)), false);
  }
});

test('HTTP client maps abort to timeout without echoing credentials', async () => {
  const http = createBoundedHttpRequestFn({
    fetchImpl: async (_input, init) => {
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    },
  });
  const result = await http({
    method: 'GET',
    url: 'https://api.b.ai/v1/balance',
    timeoutMs: 20,
    headerPairs: [bearerCredentialHeader(SYNTHETIC_BAI_SECRET)],
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'timeout');
    assert.equal(result.message.includes(SYNTHETIC_BAI_SECRET), false);
  }
});

const XAI_TEAM = '65c1e471-205f-4566-9c5a-07198badf4ce';
const XAI_USAGE_URL = `https://management-api.x.ai/v1/billing/teams/${XAI_TEAM}/usage`;
const JSON_OBJECT_BODY = '{"analyticsRequest":{}}';

const mutationPostUrls = [
  `https://management-api.x.ai/v1/billing/teams/${XAI_TEAM}/prepaid/top-up`,
  `https://management-api.x.ai/v1/billing/teams/${XAI_TEAM}/billing-info`,
  `https://management-api.x.ai/v1/billing/teams/${XAI_TEAM}/postpaid/spending-limits`,
  `https://management-api.x.ai/v1/billing/teams/${XAI_TEAM}/payment-method/default`,
  `https://management-api.x.ai/auth/teams/${XAI_TEAM}/api-keys`,
  `https://management-api.x.ai/auth/api-keys/${XAI_TEAM}`,
];

test('HTTP client allows POST only for the xAI historical-usage route', async () => {
  const calls: Array<{ url: string; method: string | undefined; contentType: string | null; body: unknown }> = [];
  const http = createBoundedHttpRequestFn({
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method,
        contentType: headers.get('content-type'),
        body: init?.body,
      });
      return textResponse(200, '{"timeSeries":[],"limitReached":false}');
    },
  });
  const result = await http({
    method: 'POST',
    url: XAI_USAGE_URL,
    bodyText: JSON_OBJECT_BODY,
    headerPairs: [bearerCredentialHeader(SYNTHETIC_BAI_SECRET)],
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.url, XAI_USAGE_URL);
  assert.equal(calls[0]?.contentType, 'application/json');
  assert.equal(calls[0]?.body, JSON_OBJECT_BODY);
  if (result.ok) {
    assert.equal(JSON.stringify(result).includes(SYNTHETIC_BAI_SECRET), false);
    assert.equal(JSON.stringify(result).includes(JSON_OBJECT_BODY), false);
  }
});

test('HTTP client rejects mutation POST targets before fetch', async () => {
  for (const url of mutationPostUrls) {
    let called = 0;
    const http = createBoundedHttpRequestFn({
      fetchImpl: async () => {
        called += 1;
        return textResponse(200, '{}');
      },
    });
    const result = await http({ method: 'POST', url, bodyText: JSON_OBJECT_BODY });
    assert.equal(result.ok, false, url);
    if (!result.ok) {
      assert.equal(result.code, 'method_not_allowed');
      assert.equal(result.message.includes(url), false);
      assert.equal(result.message.includes(JSON_OBJECT_BODY), false);
    }
    assert.equal(called, 0, url);
  }
});

test('HTTP client never follows POST redirects, including same-host', async () => {
  let called = 0;
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => {
      called += 1;
      return textResponse(302, '', { location: `https://management-api.x.ai/v1/billing/teams/${XAI_TEAM}/usage/next` });
    },
  });
  const result = await http({ method: 'POST', url: XAI_USAGE_URL, bodyText: JSON_OBJECT_BODY });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'redirect_not_followed');
    assert.equal(result.message.includes('usage/next'), false);
    assert.equal(result.message.includes(JSON_OBJECT_BODY), false);
  }
  assert.equal(called, 1);
});

test('HTTP client rejects POST with a missing, oversized, or non-object body before fetch', async () => {
  let called = 0;
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => {
      called += 1;
      return textResponse(200, '{}');
    },
  });
  const missing = await http({ method: 'POST', url: XAI_USAGE_URL });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'missing_request_body');

  const oversized = await http({
    method: 'POST',
    url: XAI_USAGE_URL,
    bodyText: JSON_OBJECT_BODY,
    maxRequestBytes: 4,
  });
  assert.equal(oversized.ok, false);
  if (!oversized.ok) {
    assert.equal(oversized.code, 'oversized_request');
    assert.equal(oversized.message.includes(JSON_OBJECT_BODY), false);
  }

  const arrayBody = await http({ method: 'POST', url: XAI_USAGE_URL, bodyText: '[]' });
  assert.equal(arrayBody.ok, false);
  if (!arrayBody.ok) assert.equal(arrayBody.code, 'invalid_request_body');

  const junk = await http({ method: 'POST', url: XAI_USAGE_URL, bodyText: '{not-json' });
  assert.equal(junk.ok, false);
  if (!junk.ok) {
    assert.equal(junk.code, 'invalid_request_body');
    assert.equal(junk.message.includes('{not-json'), false);
  }
  assert.equal(called, 0);
});

test('HTTP client rejects GET with a body and does not weaken GET redirect rules', async () => {
  let called = 0;
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => {
      called += 1;
      return textResponse(200, '{}');
    },
  });
  const withBody = await http({ method: 'GET', url: 'https://api.b.ai/v1/balance', bodyText: JSON_OBJECT_BODY });
  assert.equal(withBody.ok, false);
  if (!withBody.ok) assert.equal(withBody.code, 'request_body_not_allowed');
  assert.equal(called, 0);

  const redirectHttp = createBoundedHttpRequestFn({
    fetchImpl: async () => textResponse(302, '', { location: 'https://evil.example/steal' }),
  });
  const blocked = await redirectHttp({ method: 'GET', url: 'https://api.b.ai/v1/balance' });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, 'redirect_blocked');
});

test('HTTP client rejects POST with a query string or HTTP scheme before fetch', async () => {
  let called = 0;
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => {
      called += 1;
      return textResponse(200, '{}');
    },
  });
  const queried = await http({ method: 'POST', url: `${XAI_USAGE_URL}?debug=1`, bodyText: JSON_OBJECT_BODY });
  assert.equal(queried.ok, false);
  if (!queried.ok) assert.equal(queried.code, 'method_not_allowed');

  const insecure = await http({
    method: 'POST',
    url: `http://management-api.x.ai/v1/billing/teams/${XAI_TEAM}/usage`,
    bodyText: JSON_OBJECT_BODY,
  });
  assert.equal(insecure.ok, false);
  if (!insecure.ok) assert.equal(insecure.code, 'https_required');
  assert.equal(called, 0);
});


test('HTTP client rejects arbitrary HTTPS hosts before fetch, even with a credential header', async () => {
  let called = 0;
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => {
      called += 1;
      return textResponse(200, '{}');
    },
  });

  const result = await http({
    method: 'GET',
    url: 'https://example.invalid/collect',
    headerPairs: [bearerCredentialHeader(SYNTHETIC_BAI_SECRET)],
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'provider_host_not_allowed');
    assert.equal(result.message.includes('example.invalid'), false);
    assert.equal(result.message.includes(SYNTHETIC_BAI_SECRET), false);
  }
  assert.equal(called, 0);
});

test('HTTP client rejects credentials embedded in an otherwise allowlisted provider URL', async () => {
  let called = 0;
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => {
      called += 1;
      return textResponse(200, '{}');
    },
  });

  const result = await http({
    method: 'GET',
    url: 'https://user:pass@api.b.ai/v1/balance',
  });

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'provider_host_not_allowed');
  assert.equal(called, 0);
});


test('HTTP client rejects same-host redirects that add URL credentials', async () => {
  let called = 0;
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => {
      called += 1;
      return textResponse(302, '', {
        location: 'https://user:pass@api.b.ai/v1/balance/current',
      });
    },
  });

  const result = await http({
    method: 'GET',
    url: 'https://api.b.ai/v1/balance',
    headerPairs: [bearerCredentialHeader(SYNTHETIC_BAI_SECRET)],
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'redirect_blocked');
    assert.equal(result.message.includes(SYNTHETIC_BAI_SECRET), false);
    assert.equal(result.message.includes('user:pass'), false);
  }
  assert.equal(called, 1);
});


test('HTTP client rejects non-allowlisted request headers before fetch', async () => {
  let called = 0;
  const http = createBoundedHttpRequestFn({
    fetchImpl: async () => {
      called += 1;
      return textResponse(200, '{}');
    },
  });

  const marker = 'SYNTHETIC_HEADER_SECRET_DO_NOT_SEND';
  const result = await http({
    method: 'GET',
    url: 'https://api.openai.com/v1/organization/costs',
    headerPairs: [['x-debug-secret', marker]],
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'request_header_not_allowed');
    assert.equal(result.message.includes(marker), false);
    assert.equal(result.message.includes('x-debug-secret'), false);
  }
  assert.equal(called, 0);
});
