import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BoundedHttpRequest, BoundedHttpRequestFn, BoundedHttpResult, CollectorContext } from '../src/collectors/types.ts';
import { BaiStateProbe } from '../src/collectors/bai/client.ts';
import { BaiQuotaCollector } from '../src/collectors/bai/quota.ts';
import { BaiBalanceCollector } from '../src/collectors/bai/balance.ts';
import { BAI_CREDENTIAL_NAME, staticSecretLookup } from '../src/net/secrets.ts';
import { valueOf } from '../src/domain/availability.ts';
import {
  PROVIDER_ERROR_MARKER,
  RATE_LIMIT_BODY,
  RAW_BODY_MARKER,
  SYNTHETIC_BAI_SECRET,
  personalBalancePayload,
  successFalsePayload,
  teamAdminLimitedPayload,
} from './helpers/bai.ts';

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

const jsonOk = (payload: unknown): BoundedHttpResult => ({
  ok: true,
  status: 200,
  bodyText: JSON.stringify(payload),
  truncated: false,
  byteLength: JSON.stringify(payload).length,
});

const contextFor = (
  http: BoundedHttpRequestFn,
  secret: string | null = SYNTHETIC_BAI_SECRET,
): CollectorContext => ({
  httpRequest: http,
  lookupSecret: secret === null ? staticSecretLookup({}) : staticSecretLookup({ [BAI_CREDENTIAL_NAME]: secret }),
});

test('missing credential is unavailable and makes no HTTP call', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(personalBalancePayload()));
  const probe = new BaiStateProbe();
  const quota = new BaiQuotaCollector(probe);
  const balance = new BaiBalanceCollector(probe);
  const ctx = contextFor(http, null);
  const quotaResult = await quota.collect(ctx);
  const balanceResult = await balance.collect(ctx);
  assert.equal(quotaResult.status, 'unavailable');
  assert.equal(balanceResult.status, 'unavailable');
  assert.equal(quotaResult.data.length, 0);
  assert.equal(balanceResult.data.length, 0);
  assert.equal(requests.length, 0);
  assert.ok(quotaResult.diagnostics.some((entry) => entry.code === 'missing_credential'));
});

test('personal balance collector returns a credit snapshot', async () => {
  const { http } = recordingHttp(() => jsonOk(personalBalancePayload(1_250_000)));
  const probe = new BaiStateProbe();
  const result = await new BaiBalanceCollector(probe).collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 1);
  assert.equal(valueOf(result.data[0]!.balance), 1_250_000);
  assert.equal(valueOf(result.data[0]!.currency), 'BAI_CREDIT');
});

test('quota and balance collectors share one HTTP request', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(teamAdminLimitedPayload()));
  const probe = new BaiStateProbe();
  const quota = new BaiQuotaCollector(probe);
  const balance = new BaiBalanceCollector(probe);
  const ctx = contextFor(http);
  const quotaResult = await quota.collect(ctx);
  const balanceResult = await balance.collect(ctx);
  assert.equal(requests.length, 1);
  assert.equal(quotaResult.status, 'ok');
  assert.equal(balanceResult.status, 'ok');
  assert.equal(quotaResult.data.length, 1);
  assert.equal(balanceResult.data.length, 1);
});

test('HTTP 401 is unavailable/unauthorized without leaking the secret or body', async () => {
  const { http } = recordingHttp(() => ({
    ok: true,
    status: 401,
    bodyText: `unauthorized ${SYNTHETIC_BAI_SECRET} ${RAW_BODY_MARKER}`,
    truncated: false,
    byteLength: 20,
  }));
  const result = await new BaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'unavailable');
  const blob = JSON.stringify(result);
  assert.equal(blob.includes(SYNTHETIC_BAI_SECRET), false);
  assert.equal(blob.includes(RAW_BODY_MARKER), false);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'unauthorized'));
});

test('HTTP 403 is unavailable/forbidden', async () => {
  const { http } = recordingHttp(() => ({
    ok: true,
    status: 403,
    bodyText: 'forbidden',
    truncated: false,
    byteLength: 9,
  }));
  const result = await new BaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'unavailable');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'forbidden'));
});

test('HTTP 429 with a non-JSON body is a transient error and drops the body', async () => {
  const { http } = recordingHttp(() => ({
    ok: true,
    status: 429,
    bodyText: RATE_LIMIT_BODY,
    truncated: false,
    byteLength: RATE_LIMIT_BODY.length,
  }));
  const result = await new BaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'transient_error'));
  assert.equal(JSON.stringify(result).includes(RATE_LIMIT_BODY), false);
});

test('HTTP 5xx is a transient error', async () => {
  const { http } = recordingHttp(() => ({
    ok: true,
    status: 503,
    bodyText: 'unavailable',
    truncated: false,
    byteLength: 11,
  }));
  const result = await new BaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'transient_error'));
});

test('malformed JSON is an error without the raw body', async () => {
  const { http } = recordingHttp(() => ({
    ok: true,
    status: 200,
    bodyText: `{not json ${RAW_BODY_MARKER}`,
    truncated: false,
    byteLength: 20,
  }));
  const result = await new BaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'malformed_json'));
  assert.equal(JSON.stringify(result).includes(RAW_BODY_MARKER), false);
});

test('oversized response is an error', async () => {
  const { http } = recordingHttp(() => ({
    ok: false,
    code: 'oversized_response',
    message: 'provider response exceeded the byte limit',
  }));
  const result = await new BaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'oversized_response'));
});

test('success:false is an error without the provider error body', async () => {
  const { http } = recordingHttp(() => jsonOk(successFalsePayload()));
  const result = await new BaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'success_false'));
  assert.equal(JSON.stringify(result).includes(PROVIDER_ERROR_MARKER), false);
});

test('diagnostics never include Authorization header values', async () => {
  const { http, requests } = recordingHttp(() => jsonOk(personalBalancePayload()));
  const result = await new BaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(requests[0]?.headerPairs?.[0]?.[1]?.includes(SYNTHETIC_BAI_SECRET), true);
  const blob = JSON.stringify(result.diagnostics);
  assert.equal(blob.includes(SYNTHETIC_BAI_SECRET), false);
  assert.equal(blob.toLowerCase().includes('authorization'), false);
  assert.equal(blob.includes('Bearer'), false);
});

test('ChatGPT, Claude and Grok consumer subscription collectors stay unavailable', async () => {
  const { unavailableQuotaCollector } = await import('../src/collectors/unavailable.ts');
  for (const id of ['chatgpt-subscription', 'claude-subscription', 'grok-subscription']) {
    const result = await unavailableQuotaCollector(id, 'not available in Phase 2A').collect({});
    assert.equal(result.status, 'unavailable');
    assert.equal(result.data.length, 0);
  }
});

test('unsafe integer in a B.AI response is an error and produces no snapshots', async () => {
  const { http } = recordingHttp(() => jsonOk(personalBalancePayload(Number.MAX_SAFE_INTEGER + 1)));
  const probe = new BaiStateProbe();
  const quotaResult = await new BaiQuotaCollector(probe).collect(contextFor(http));
  const balanceResult = await new BaiBalanceCollector(probe).collect(contextFor(http));
  assert.equal(quotaResult.status, 'error');
  assert.equal(balanceResult.status, 'error');
  assert.equal(quotaResult.data.length, 0);
  assert.equal(balanceResult.data.length, 0);
  assert.ok(balanceResult.diagnostics.some((entry) => entry.code === 'malformed_payload'));
});
