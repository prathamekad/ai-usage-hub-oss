import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BoundedHttpRequest, BoundedHttpRequestFn, BoundedHttpResult, CollectorContext } from '../src/collectors/types.ts';
import { XaiManagementClient, XAI_MANAGEMENT_VALIDATION_URL, xaiInvoicesUrl, xaiPrepaidBalanceUrl } from '../src/collectors/xai/client.ts';
import { XaiBalanceCollector } from '../src/collectors/xai/balance.ts';
import { XaiBillingCollector } from '../src/collectors/xai/billing.ts';
import { unavailableQuotaCollector } from '../src/collectors/unavailable.ts';
import { XAI_MANAGEMENT_CREDENTIAL_NAME, staticSecretLookup } from '../src/net/secrets.ts';
import { XAI_TEAM_ID_NAME } from '../src/collectors/xai/team.ts';
import { valueOf } from '../src/domain/availability.ts';
import {
  ORG_ID,
  SYNTHETIC_XAI_INFERENCE_SECRET,
  SYNTHETIC_XAI_MANAGEMENT_SECRET,
  TEAM_A,
  TEAM_B,
  XAI_PROVIDER_ERROR_MARKER,
  XAI_RATE_LIMIT_BODY,
  XAI_RAW_BODY_MARKER,
  deprecatedTeamValidation,
  invoicesPayload,
  orgScopedValidation,
  paidInvoice,
  prepaidBalancePayload,
  teamScopedValidation,
} from './helpers/xai.ts';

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
  byteLength: JSON.stringify(payload).length,
});

const httpStatus = (status: number, body: string): BoundedHttpResult => ({
  ok: true,
  status,
  bodyText: body,
  truncated: false,
  byteLength: body.length,
});

const contextFor = (
  http: BoundedHttpRequestFn,
  secrets: Record<string, string> | null = { [XAI_MANAGEMENT_CREDENTIAL_NAME]: SYNTHETIC_XAI_MANAGEMENT_SECRET },
  extra: Partial<CollectorContext> = {},
): CollectorContext => ({
  httpRequest: http,
  lookupSecret: secrets === null ? staticSecretLookup({}) : staticSecretLookup(secrets),
  ...extra,
});

const routingHttp = (routes: {
  validation?: BoundedHttpResult | ((request: BoundedHttpRequest) => BoundedHttpResult);
  prepaid?: BoundedHttpResult;
  invoices?: BoundedHttpResult;
}): { http: BoundedHttpRequestFn; requests: BoundedHttpRequest[] } =>
  recordingHttp((request) => {
    if (request.url === XAI_MANAGEMENT_VALIDATION_URL) {
      const value = routes.validation ?? jsonOk(teamScopedValidation());
      return typeof value === 'function' ? value(request) : value;
    }
    if (request.url === xaiPrepaidBalanceUrl(TEAM_A) || request.url === xaiPrepaidBalanceUrl(TEAM_B)) {
      return routes.prepaid ?? jsonOk(prepaidBalancePayload('-1000'));
    }
    if (request.url === xaiInvoicesUrl(TEAM_A) || request.url === xaiInvoicesUrl(TEAM_B)) {
      return routes.invoices ?? jsonOk(invoicesPayload());
    }
    return { ok: false, code: 'unexpected_url', message: request.url };
  });

test('missing management key is unavailable and makes no HTTP call', async () => {
  const { http, requests } = routingHttp({});
  const client = new XaiManagementClient();
  const result = await new XaiBalanceCollector(client).collect(contextFor(http, null));
  assert.equal(result.status, 'unavailable');
  assert.equal(result.data.length, 0);
  assert.equal(requests.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'missing_credential'));
});

test('inference API key is not accepted as a management key', async () => {
  const { http, requests } = routingHttp({});
  const result = await new XaiBalanceCollector().collect(
    contextFor(http, { XAI_API_KEY: SYNTHETIC_XAI_INFERENCE_SECRET }),
  );
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
});

test('offline mode makes no xAI network request even when a management key is present', async () => {
  const { http, requests } = routingHttp({});
  const result = await new XaiBalanceCollector().collect(contextFor(http, undefined, { offline: true }));
  assert.equal(result.status, 'unavailable');
  assert.equal(requests.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'offline'));
});

test('team-scoped key validates once then reads prepaid balance and invoices', async () => {
  const { http, requests } = routingHttp({});
  const client = new XaiManagementClient();
  const balance = await new XaiBalanceCollector(client).collect(contextFor(http));
  const billing = await new XaiBillingCollector(client).collect(contextFor(http));
  assert.equal(balance.status, 'ok');
  assert.equal(valueOf(balance.data[0]!.balance), -1000);
  assert.equal(billing.status, 'ok');
  assert.equal(valueOf(billing.data[0]!.invoiceId), 'inv-paid-001');
  assert.equal(requests.filter((request) => request.url === XAI_MANAGEMENT_VALIDATION_URL).length, 1);
  assert.equal(requests.some((request) => request.url === xaiPrepaidBalanceUrl(TEAM_A)), true);
  assert.equal(requests.some((request) => request.url === xaiInvoicesUrl(TEAM_A)), true);
});

test('deprecated teamId fallback is used when scope is absent', async () => {
  const { http } = routingHttp({ validation: jsonOk(deprecatedTeamValidation(TEAM_A)) });
  const result = await new XaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(valueOf(result.data[0]!.account), TEAM_A);
});

test('organization-scoped key requires XAI_TEAM_ID and does not guess the org id', async () => {
  const { http, requests } = routingHttp({
    validation: jsonOk(orgScopedValidation()),
    prepaid: jsonOk(prepaidBalancePayload('0')),
  });
  const missing = await new XaiBalanceCollector().collect(contextFor(http));
  assert.equal(missing.status, 'error');
  assert.ok(missing.diagnostics.some((entry) => entry.code === 'team_id_required'));
  assert.equal(requests.some((request) => request.url.includes(ORG_ID)), false);

  const { http: http2, requests: requests2 } = routingHttp({
    validation: jsonOk(orgScopedValidation()),
    prepaid: jsonOk(prepaidBalancePayload('0')),
  });
  const configured = await new XaiBalanceCollector().collect(
    contextFor(http2, {
      [XAI_MANAGEMENT_CREDENTIAL_NAME]: SYNTHETIC_XAI_MANAGEMENT_SECRET,
      [XAI_TEAM_ID_NAME]: TEAM_B,
    }),
  );
  assert.equal(configured.status, 'ok');
  assert.equal(valueOf(configured.data[0]!.account), TEAM_B);
  assert.equal(requests2.some((request) => request.url === xaiPrepaidBalanceUrl(TEAM_B)), true);
});

test('team-id conflict fails closed without choosing either team', async () => {
  const { http, requests } = routingHttp({});
  const result = await new XaiBalanceCollector().collect(
    contextFor(http, {
      [XAI_MANAGEMENT_CREDENTIAL_NAME]: SYNTHETIC_XAI_MANAGEMENT_SECRET,
      [XAI_TEAM_ID_NAME]: TEAM_B,
    }),
  );
  assert.equal(result.status, 'error');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'team_id_conflict'));
  assert.equal(result.data.length, 0);
  assert.equal(requests.some((request) => request.url.includes('/prepaid/')), false);
});

test('HTTP 401 is unavailable without leaking the secret or body', async () => {
  const { http } = routingHttp({
    validation: httpStatus(401, `unauthorized ${SYNTHETIC_XAI_MANAGEMENT_SECRET} ${XAI_RAW_BODY_MARKER}`),
  });
  const result = await new XaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'unavailable');
  const blob = JSON.stringify(result);
  assert.equal(blob.includes(SYNTHETIC_XAI_MANAGEMENT_SECRET), false);
  assert.equal(blob.includes(XAI_RAW_BODY_MARKER), false);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'unauthorized'));
});

test('HTTP 403 is unavailable/forbidden', async () => {
  const { http } = routingHttp({ validation: httpStatus(403, 'forbidden') });
  const result = await new XaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'unavailable');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'forbidden'));
});

test('HTTP 429 is a transient error and drops the body', async () => {
  const { http } = routingHttp({ validation: httpStatus(429, XAI_RATE_LIMIT_BODY) });
  const result = await new XaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.ok(result.diagnostics.some((entry) => entry.code === 'transient_error'));
  assert.equal(JSON.stringify(result).includes(XAI_RATE_LIMIT_BODY), false);
});

test('HTTP 5xx is a transient error', async () => {
  const { http } = routingHttp({ validation: httpStatus(503, XAI_PROVIDER_ERROR_MARKER) });
  const result = await new XaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.equal(JSON.stringify(result).includes(XAI_PROVIDER_ERROR_MARKER), false);
});

test('malformed JSON and oversized responses are errors without the raw body', async () => {
  const { http } = routingHttp({ validation: { ok: true, status: 200, bodyText: `{not json ${XAI_RAW_BODY_MARKER}`, truncated: false, byteLength: 10 } });
  const malformed = await new XaiBalanceCollector().collect(contextFor(http));
  assert.equal(malformed.status, 'error');
  assert.ok(malformed.diagnostics.some((entry) => entry.code === 'malformed_json'));
  assert.equal(JSON.stringify(malformed).includes(XAI_RAW_BODY_MARKER), false);

  const { http: oversizedHttp } = routingHttp({
    validation: { ok: false, code: 'oversized_response', message: 'provider response exceeded the byte limit' },
  });
  const oversized = await new XaiBalanceCollector().collect(contextFor(oversizedHttp));
  assert.equal(oversized.status, 'error');
  assert.ok(oversized.diagnostics.some((entry) => entry.code === 'oversized_response'));
});

test('cross-host redirect and HTTPS downgrade remain errors', async () => {
  const { http } = routingHttp({
    validation: { ok: false, code: 'redirect_blocked', message: 'cross-host redirect was not followed' },
  });
  const redirect = await new XaiBalanceCollector().collect(contextFor(http));
  assert.equal(redirect.status, 'error');
  assert.ok(redirect.diagnostics.some((entry) => entry.code === 'redirect_blocked'));

  const { http: http2 } = routingHttp({
    validation: { ok: false, code: 'https_required', message: 'provider endpoints must use HTTPS' },
  });
  const downgrade = await new XaiBalanceCollector().collect(contextFor(http2));
  assert.equal(downgrade.status, 'error');
  assert.ok(downgrade.diagnostics.some((entry) => entry.code === 'https_required'));
});

test('malformed signed cents on prepaid produce error with empty data', async () => {
  const { http } = routingHttp({ prepaid: jsonOk(prepaidBalancePayload('12.5')) });
  const result = await new XaiBalanceCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.equal(result.data.length, 0);
});

test('invoice missing id yields error with empty data when it is the only invoice', async () => {
  const { http } = routingHttp({ invoices: jsonOk(invoicesPayload([paidInvoice({ invoiceId: '' })])) });
  const result = await new XaiBillingCollector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.equal(result.data.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'missing_invoice_id'));
});

test('Grok consumer subscription remains unavailable and is not the xAI management collector', async () => {
  const grok = unavailableQuotaCollector(
    'grok-subscription',
    'Grok consumer subscription usage is not available until a documented programmatic source is integrated.',
  );
  const result = await grok.collect({});
  assert.equal(result.status, 'unavailable');
  assert.notEqual(grok.id, 'xai-management-balance');
  assert.notEqual(grok.id, 'xai-management-billing');
});
