import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoundedHttpRequest, BoundedHttpRequestFn } from '../src/collectors/types.ts';
import { testProviderCredential } from '../src/desktop/provider-connection-test.ts';
import {
  BAI_CREDENTIAL_NAME,
  XAI_MANAGEMENT_CREDENTIAL_NAME,
} from '../src/net/secrets.ts';
import {
  SYNTHETIC_BAI_SECRET,
  personalBalancePayload,
} from './helpers/bai.ts';

const FIXED_NOW = new Date('2026-10-02T08:30:00.000Z');

const httpWith = (
  handler: (request: BoundedHttpRequest) => ReturnType<BoundedHttpRequestFn> extends Promise<infer T> ? T : never,
): { readonly http: BoundedHttpRequestFn; readonly requests: BoundedHttpRequest[] } => {
  const requests: BoundedHttpRequest[] = [];
  return {
    requests,
    http: async (request) => {
      requests.push(request);
      return handler(request);
    },
  };
};

test('connection test verifies B.AI with the submitted value in memory and returns no value', async () => {
  const { http, requests } = httpWith(() => ({
    ok: true,
    status: 200,
    bodyText: JSON.stringify(personalBalancePayload()),
    truncated: false,
    byteLength: 128,
  }));

  const result = await testProviderCredential(
    BAI_CREDENTIAL_NAME,
    SYNTHETIC_BAI_SECRET,
    {
      offline: false,
      dependencies: { httpRequest: http, env: {}, now: () => FIXED_NOW },
    },
  );

  assert.equal(result.state, 'connected');
  assert.equal(result.checkedAt, FIXED_NOW.toISOString());
  assert.deepEqual(result.checks, [
    { lane: 'quota', status: 'empty' },
    { lane: 'balance', status: 'ok' },
  ]);
  assert.equal(requests.length, 1, 'shared B.AI probe must make one request for both lanes');
  assert.equal(JSON.stringify(result).includes(SYNTHETIC_BAI_SECRET), false);
});

test('connection test classifies rejected and forbidden credentials without echoing provider bodies', async () => {
  const unauthorized = await testProviderCredential(
    BAI_CREDENTIAL_NAME,
    SYNTHETIC_BAI_SECRET,
    {
      offline: false,
      dependencies: {
        env: {},
        now: () => FIXED_NOW,
        httpRequest: async () => ({
          ok: true,
          status: 401,
          bodyText: 'provider raw body must not cross',
          truncated: false,
          byteLength: 32,
        }),
      },
    },
  );
  assert.equal(unauthorized.state, 'unauthorized');
  assert.equal(JSON.stringify(unauthorized).includes('provider raw body'), false);

  const forbidden = await testProviderCredential(
    XAI_MANAGEMENT_CREDENTIAL_NAME,
    'synthetic-xai-management-value',
    {
      offline: false,
      dependencies: {
        env: {},
        now: () => FIXED_NOW,
        httpRequest: async () => ({
          ok: true,
          status: 403,
          bodyText: 'forbidden raw body',
          truncated: false,
          byteLength: 18,
        }),
      },
    },
  );
  assert.equal(forbidden.state, 'permission_missing');
  assert.equal(JSON.stringify(forbidden).includes('forbidden raw body'), false);
});

test('connection test reports rate limiting explicitly', async () => {
  const result = await testProviderCredential(
    BAI_CREDENTIAL_NAME,
    SYNTHETIC_BAI_SECRET,
    {
      offline: false,
      dependencies: {
        env: {},
        now: () => FIXED_NOW,
        httpRequest: async () => ({
          ok: true,
          status: 429,
          bodyText: 'slow down',
          truncated: false,
          byteLength: 9,
        }),
      },
    },
  );
  assert.equal(result.state, 'rate_limited');
});

test('offline connection tests make zero HTTP requests', async () => {
  let requests = 0;
  const result = await testProviderCredential(
    BAI_CREDENTIAL_NAME,
    SYNTHETIC_BAI_SECRET,
    {
      offline: true,
      dependencies: {
        env: {},
        now: () => FIXED_NOW,
        httpRequest: async () => {
          requests += 1;
          throw new Error('must not run');
        },
      },
    },
  );
  assert.equal(result.state, 'offline');
  assert.equal(requests, 0);
});

test('connection test rejects non-allowlisted names and empty values before network access', async () => {
  let requests = 0;
  const http: BoundedHttpRequestFn = async () => {
    requests += 1;
    throw new Error('must not run');
  };

  await assert.rejects(
    () => testProviderCredential('OTHER_KEY', 'value', { offline: false, dependencies: { httpRequest: http, env: {} } }),
    /invalid credential request/,
  );
  await assert.rejects(
    () => testProviderCredential(BAI_CREDENTIAL_NAME, '   ', { offline: false, dependencies: { httpRequest: http, env: {} } }),
    /invalid credential request/,
  );
  assert.equal(requests, 0);
});
