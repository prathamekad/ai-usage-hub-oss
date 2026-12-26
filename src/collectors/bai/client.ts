/**
 * Shared B.AI GET /v1/balance probe.
 *
 * Quota and balance collectors share one probe instance so a single collect
 * run does not issue duplicate live requests. Public collector outputs remain
 * separate types.
 */

import type { BoundedHttpRequestFn, CollectResult, CollectorContext, Diagnostic, LookupSecret } from '../types.ts';
import { collectResult, diagnostic } from '../types.ts';
import { BAI_CREDENTIAL_NAME, bearerCredentialHeader } from '../../net/secrets.ts';
import { sanitizeProviderDiagnostic } from '../../net/sanitize.ts';
import { mapBaiBalancePayload } from './map.ts';
import type { BaiMappedState } from './map.ts';

export const BAI_BALANCE_URL = 'https://api.b.ai/v1/balance';
export const BAI_COLLECTOR_VERSION = '0.1.0';

export type BaiProbeOutcome =
  | { readonly status: 'ok'; readonly state: BaiMappedState; readonly diagnostics: readonly Diagnostic[] }
  | { readonly status: 'unavailable'; readonly diagnostics: readonly Diagnostic[] }
  | { readonly status: 'error'; readonly diagnostics: readonly Diagnostic[] };

const note = (level: Diagnostic['level'], code: string, message: string, extraSecrets: readonly string[] = []): Diagnostic =>
  diagnostic(level, code, sanitizeProviderDiagnostic(message, extraSecrets));

export class BaiStateProbe {
  #inflight: Promise<BaiProbeOutcome> | undefined;

  async fetch(context: CollectorContext): Promise<BaiProbeOutcome> {
    this.#inflight ??= this.#fetchOnce(context);
    return this.#inflight;
  }

  reset(): void {
    this.#inflight = undefined;
  }

  async #fetchOnce(context: CollectorContext): Promise<BaiProbeOutcome> {
    const lookup: LookupSecret | undefined = context.lookupSecret;
    const secret = lookup?.(BAI_CREDENTIAL_NAME);
    if (secret === undefined) {
      return {
        status: 'unavailable',
        diagnostics: [note('info', 'missing_credential', 'B.AI credential is not configured')],
      };
    }

    const http: BoundedHttpRequestFn | undefined = context.httpRequest;
    if (!http) {
      return {
        status: 'error',
        diagnostics: [note('error', 'http_not_configured', 'B.AI collector has no HTTP transport')],
      };
    }

    const result = await http({
      method: 'GET',
      url: BAI_BALANCE_URL,
      headerPairs: [bearerCredentialHeader(secret)],
    });

    if (!result.ok) {
      const code = result.code;
      if (code === 'timeout' || code === 'network_error') {
        return { status: 'error', diagnostics: [note('error', 'transient_error', result.message, [secret])] };
      }
      if (code === 'oversized_response') {
        return { status: 'error', diagnostics: [note('error', 'oversized_response', result.message, [secret])] };
      }
      return { status: 'error', diagnostics: [note('error', code, result.message, [secret])] };
    }

    const status = result.status;
    if (status === 401 || status === 403) {
      return {
        status: 'unavailable',
        diagnostics: [note('warn', status === 401 ? 'unauthorized' : 'forbidden', 'B.AI credential was rejected', [secret])],
      };
    }
    if (status === 429 || status >= 500) {
      return {
        status: 'error',
        diagnostics: [note('error', 'transient_error', `B.AI request failed with HTTP ${status}`, [secret])],
      };
    }
    if (status !== 200) {
      return {
        status: 'error',
        diagnostics: [note('error', 'http_error', `B.AI request failed with HTTP ${status}`, [secret])],
      };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(result.bodyText) as unknown;
    } catch {
      return {
        status: 'error',
        diagnostics: [note('error', 'malformed_json', 'B.AI response was not valid JSON', [secret])],
      };
    }

    const mapped = mapBaiBalancePayload(payload, new Date().toISOString());
    if (mapped.status === 'error') {
      return {
        status: 'error',
        diagnostics: [note('error', mapped.code, mapped.message, [secret])],
      };
    }
    return { status: 'ok', state: mapped.state, diagnostics: [] };
  }
}

export const outcomeToCollectResult = <T>(
  outcome: BaiProbeOutcome,
  select: (state: BaiMappedState) => readonly T[],
): CollectResult<T> => {
  if (outcome.status === 'unavailable') {
    return collectResult('unavailable', [], outcome.diagnostics);
  }
  if (outcome.status === 'error') {
    return collectResult('error', [], outcome.diagnostics);
  }
  const data = select(outcome.state);
  if (data.length === 0) {
    return collectResult('empty', [], outcome.diagnostics);
  }
  return collectResult('ok', data, outcome.diagnostics);
};
