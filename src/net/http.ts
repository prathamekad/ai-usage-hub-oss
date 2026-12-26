/**
 * Bounded HTTPS client for provider-state collectors.
 *
 * Safeguards:
 *  - HTTPS only
 *  - GET always (subject to the bounds below)
 *  - POST only for an explicit read-only allowlist
 *  - bounded timeout
 *  - bounded request-body bytes (POST)
 *  - bounded response bytes
 *  - GET: same-host redirects only; credentials never follow a cross-host redirect
 *  - POST: redirects are never followed
 *  - response headers are not returned to callers
 *  - request headers and request bodies are never echoed in results
 *
 * Ordinary unit tests inject a fetch double. Collectors must not call global
 * fetch themselves.
 */

import type { BoundedHttpRequest, BoundedHttpRequestFn, BoundedHttpResult } from '../collectors/types.ts';

export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
export const DEFAULT_MAX_REQUEST_BYTES = 8 * 1024;
export const MAX_REDIRECTS = 3;

const ALLOWED_PROVIDER_HOSTS: ReadonlySet<string> = new Set([
  'api.b.ai',
  'api.openai.com',
  'api.anthropic.com',
  'management-api.x.ai',
]);

const ALLOWED_PROVIDER_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'anthropic-version',
]);

const isAllowedProviderUrl = (url: URL): boolean =>
  url.protocol === 'https:' &&
  url.username === '' &&
  url.password === '' &&
  (url.port === '' || url.port === '443') &&
  ALLOWED_PROVIDER_HOSTS.has(url.hostname);

export interface BoundedHttpDependencies {
  readonly fetchImpl?: typeof fetch;
}

const failure = (code: string, message: string): BoundedHttpResult => ({ ok: false, code, message });

const readBoundedBody = async (
  response: Response,
  maxBytes: number,
): Promise<{ text: string; byteLength: number; truncated: boolean }> => {
  const body = response.body;
  if (!body) {
    return { text: '', byteLength: 0, truncated: false };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      byteLength += value.byteLength;
      if (byteLength > maxBytes) {
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  } catch {
    return { text: '', byteLength, truncated: true };
  }
  if (truncated) {
    return { text: '', byteLength, truncated: true };
  }
  const merged = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(merged), byteLength, truncated: false };
};

const headersFromPairs = (pairs: ReadonlyArray<readonly [string, string]> | undefined): Headers => {
  const headers = new Headers();
  for (const [name, value] of pairs ?? []) {
    headers.set(name, value);
  }
  return headers;
};

const isJsonObjectText = (text: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
};

/**
 * The only POST target this transport will send. Matches the documented xAI
 * Management historical-usage analytics endpoint and nothing else.
 */
const isAllowedReadOnlyPostUrl = (url: URL): boolean =>
  url.protocol === 'https:' &&
  url.username === '' &&
  url.password === '' &&
  url.hostname === 'management-api.x.ai' &&
  (url.port === '' || url.port === '443') &&
  url.search === '' &&
  url.hash === '' &&
  /^\/v1\/billing\/teams\/[^/]+\/usage$/.test(url.pathname);

export const createBoundedHttpRequestFn = (dependencies: BoundedHttpDependencies = {}): BoundedHttpRequestFn => {
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  return async (request: BoundedHttpRequest): Promise<BoundedHttpResult> => {
    if (request.method !== 'GET' && request.method !== 'POST') {
      return failure('method_not_allowed', 'only GET and a narrow read-only POST allowlist are supported');
    }
    let currentUrl: URL;
    try {
      currentUrl = new URL(request.url);
    } catch {
      return failure('invalid_url', 'provider URL could not be parsed');
    }
    if (currentUrl.protocol !== 'https:') {
      return failure('https_required', 'provider endpoints must use HTTPS');
    }
    if (!isAllowedProviderUrl(currentUrl)) {
      return failure('provider_host_not_allowed', 'provider endpoint is not allowlisted');
    }

    if (request.method === 'GET' && request.bodyText !== undefined) {
      return failure('request_body_not_allowed', 'GET requests must not include a body');
    }

    if (request.method === 'POST') {
      if (!isAllowedReadOnlyPostUrl(currentUrl)) {
        return failure('method_not_allowed', 'POST is not allowed for this URL');
      }
      if (request.bodyText === undefined || request.bodyText.length === 0) {
        return failure('missing_request_body', 'POST requires a JSON object body');
      }
      const maxRequestBytes = request.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
      const requestBytes = new TextEncoder().encode(request.bodyText).byteLength;
      if (requestBytes > maxRequestBytes) {
        return failure('oversized_request', 'request body exceeded the byte limit');
      }
      if (!isJsonObjectText(request.bodyText)) {
        return failure('invalid_request_body', 'POST body must be a JSON object');
      }
    }

    const timeoutMs = request.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const maxBytes = request.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const headerPairs = request.headerPairs ?? [];
    if (headerPairs.some(([name]) => !ALLOWED_PROVIDER_REQUEST_HEADERS.has(name.toLowerCase()))) {
      return failure('request_header_not_allowed', 'provider request header is not allowlisted');
    }

    const send = async (url: URL, method: 'GET' | 'POST'): Promise<BoundedHttpResult | { kind: 'redirect'; nextUrl: URL } | { kind: 'response'; response: Response }> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const headers = headersFromPairs(headerPairs);
      if (method === 'POST') {
        headers.set('Content-Type', 'application/json');
      }
      try {
        const response = await fetchImpl(url, {
          method,
          headers,
          ...(method === 'POST' ? { body: request.bodyText } : {}),
          redirect: 'manual',
          signal: controller.signal,
        });
        const status = response.status;
        if (status >= 300 && status < 400) {
          if (method === 'POST') {
            return failure('redirect_not_followed', 'POST redirects are not followed');
          }
          const location = response.headers.get('location');
          if (!location) {
            return failure('redirect_missing', 'redirect response had no location');
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, url);
          } catch {
            return failure('redirect_invalid', 'redirect location could not be parsed');
          }
          if (nextUrl.protocol !== 'https:') {
            return failure('https_required', 'provider endpoints must use HTTPS');
          }
          if (!isAllowedProviderUrl(nextUrl) || nextUrl.host !== url.host) {
            return failure('redirect_blocked', 'redirect target was not allowed');
          }
          return { kind: 'redirect', nextUrl };
        }
        return { kind: 'response', response };
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          return failure('timeout', 'provider request exceeded the timeout');
        }
        return failure('network_error', 'provider request failed');
      } finally {
        clearTimeout(timer);
      }
    };

    if (request.method === 'POST') {
      const outcome = await send(currentUrl, 'POST');
      if ('ok' in outcome) {
        return outcome;
      }
      if (outcome.kind === 'redirect') {
        return failure('redirect_not_followed', 'POST redirects are not followed');
      }
      const body = await readBoundedBody(outcome.response, maxBytes);
      if (body.truncated) {
        return failure('oversized_response', 'provider response exceeded the byte limit');
      }
      return {
        ok: true,
        status: outcome.response.status,
        bodyText: body.text,
        truncated: false,
        byteLength: body.byteLength,
      };
    }

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const outcome = await send(currentUrl, 'GET');
      if ('ok' in outcome) {
        return outcome;
      }
      if (outcome.kind === 'redirect') {
        if (hop === MAX_REDIRECTS) {
          return failure('redirect_limit', 'too many redirects');
        }
        currentUrl = outcome.nextUrl;
        continue;
      }
      const body = await readBoundedBody(outcome.response, maxBytes);
      if (body.truncated) {
        return failure('oversized_response', 'provider response exceeded the byte limit');
      }
      return {
        ok: true,
        status: outcome.response.status,
        bodyText: body.text,
        truncated: false,
        byteLength: body.byteLength,
      };
    }

    return failure('redirect_limit', 'too many redirects');
  };
};

export const productionHttpRequest: BoundedHttpRequestFn = createBoundedHttpRequestFn();
