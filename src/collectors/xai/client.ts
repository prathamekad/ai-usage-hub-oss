/**
 * Per-collection-run xAI Management client.
 *
 * Resolves the named xAI Management credential, validates it, then resolves the team
 * before exposing read-only prepaid-balance, invoice, and historical-usage
 * methods. Memoization is per instance and has an explicit reset(); there is
 * no process-global cache.
 *
 * This client never falls back to the xAI inference credential, OAuth,
 * browser session state, or Hermes auth. Quota, balance and billing remain
 * separate collector outputs.
 */

import type {
  BoundedHttpRequestFn,
  BoundedHttpResult,
  CollectResult,
  CollectorContext,
  Diagnostic,
  LookupSecret,
} from '../types.ts';
import { collectResult, diagnostic } from '../types.ts';
import { bearerCredentialHeader, XAI_MANAGEMENT_CREDENTIAL_NAME } from '../../net/secrets.ts';
import { sanitizeProviderDiagnostic } from '../../net/sanitize.ts';
import type { BalanceSnapshot, BillingRecord } from '../../domain/records.ts';
import { resolveXaiTeam, XAI_TEAM_ID_NAME } from './team.ts';
import { mapXaiInvoices, mapXaiPrepaidBalance, XAI_COLLECTOR_VERSION } from './map.ts';
import {
  buildXaiHistoricalUsageRequest,
  mapXaiHistoricalUsage,
  previousCompleteUtcDays,
} from './historical-map.ts';

export { XAI_COLLECTOR_VERSION };

export const XAI_MANAGEMENT_ORIGIN = 'https://management-api.x.ai';
export const XAI_MANAGEMENT_VALIDATION_URL = `${XAI_MANAGEMENT_ORIGIN}/auth/management-keys/validation`;

export const xaiPrepaidBalanceUrl = (teamId: string): string =>
  `${XAI_MANAGEMENT_ORIGIN}/v1/billing/teams/${encodeURIComponent(teamId)}/prepaid/balance`;

export const xaiInvoicesUrl = (teamId: string): string =>
  `${XAI_MANAGEMENT_ORIGIN}/v1/billing/teams/${encodeURIComponent(teamId)}/invoices`;

export const xaiHistoricalUsageUrl = (teamId: string): string =>
  `${XAI_MANAGEMENT_ORIGIN}/v1/billing/teams/${encodeURIComponent(teamId)}/usage`;

type SessionOk = { readonly status: 'ok'; readonly secret: string; readonly teamId: string };
type SessionFail = { readonly status: 'unavailable' | 'error'; readonly diagnostics: readonly Diagnostic[] };
type Session = SessionOk | SessionFail;

const note = (level: Diagnostic['level'], code: string, message: string, extraSecrets: readonly string[] = []): Diagnostic =>
  diagnostic(level, code, sanitizeProviderDiagnostic(message, extraSecrets));

const fail = (status: 'unavailable' | 'error', level: Diagnostic['level'], code: string, message: string, secrets: readonly string[] = []): SessionFail => ({
  status,
  diagnostics: [note(level, code, message, secrets)],
});

const mapTransport = (result: Extract<BoundedHttpResult, { ok: false }>, secret: string): SessionFail => {
  if (result.code === 'timeout' || result.code === 'network_error') {
    return fail('error', 'error', 'transient_error', result.message, [secret]);
  }
  if (result.code === 'oversized_response') {
    return fail('error', 'error', 'oversized_response', result.message, [secret]);
  }
  return fail('error', 'error', result.code, result.message, [secret]);
};

const mapHttpStatus = (status: number, secret: string): SessionFail | undefined => {
  if (status === 401 || status === 403) {
    return fail('unavailable', 'warn', status === 401 ? 'unauthorized' : 'forbidden', 'xAI management credential was rejected', [secret]);
  }
  if (status === 429 || status >= 500) {
    return fail('error', 'error', 'transient_error', `xAI management request failed with HTTP ${status}`, [secret]);
  }
  if (status !== 200) {
    return fail('error', 'error', 'http_error', `xAI management request failed with HTTP ${status}`, [secret]);
  }
  return undefined;
};

type JsonParse = { readonly ok: true; readonly payload: unknown } | { readonly ok: false; readonly fail: SessionFail };

const parseJson = (bodyText: string, secret: string): JsonParse => {
  try {
    return { ok: true, payload: JSON.parse(bodyText) as unknown };
  } catch {
    return { ok: false, fail: fail('error', 'error', 'malformed_json', 'xAI management response was not valid JSON', [secret]) };
  }
};

const sessionToCollect = <T>(session: SessionFail): CollectResult<T> => collectResult(session.status, [], session.diagnostics);

export class XaiManagementClient {
  #session: Promise<Session> | undefined;

  async session(context: CollectorContext): Promise<Session> {
    this.#session ??= this.#resolveSession(context);
    return this.#session;
  }

  reset(): void {
    this.#session = undefined;
  }

  async prepaidBalance(context: CollectorContext): Promise<CollectResult<BalanceSnapshot>> {
    const session = await this.session(context);
    if (session.status !== 'ok') return sessionToCollect(session);
    const http = context.httpRequest;
    if (!http) {
      return collectResult('error', [], [note('error', 'http_not_configured', 'xAI collector has no HTTP transport')]);
    }
    const result = await http({
      method: 'GET',
      url: xaiPrepaidBalanceUrl(session.teamId),
      headerPairs: [bearerCredentialHeader(session.secret)],
    });
    if (!result.ok) {
      const mapped = mapTransport(result, session.secret);
      return sessionToCollect(mapped);
    }
    const statusFail = mapHttpStatus(result.status, session.secret);
    if (statusFail) return sessionToCollect(statusFail);
    const parsed = parseJson(result.bodyText, session.secret);
    if (!parsed.ok) return sessionToCollect(parsed.fail);
    const mapped = mapXaiPrepaidBalance(parsed.payload, session.teamId, new Date().toISOString());
    if (mapped.status === 'error') {
      return collectResult('error', [], [note('error', mapped.code, mapped.message, [session.secret])]);
    }
    if (mapped.status === 'empty') {
      return collectResult('empty', []);
    }
    return collectResult('ok', [mapped.snapshot]);
  }

  async invoices(context: CollectorContext): Promise<CollectResult<BillingRecord>> {
    const session = await this.session(context);
    if (session.status !== 'ok') return sessionToCollect(session);
    const http = context.httpRequest;
    if (!http) {
      return collectResult('error', [], [note('error', 'http_not_configured', 'xAI collector has no HTTP transport')]);
    }
    const result = await http({
      method: 'GET',
      url: xaiInvoicesUrl(session.teamId),
      headerPairs: [bearerCredentialHeader(session.secret)],
    });
    if (!result.ok) {
      return sessionToCollect(mapTransport(result, session.secret));
    }
    const statusFail = mapHttpStatus(result.status, session.secret);
    if (statusFail) return sessionToCollect(statusFail);
    const parsed = parseJson(result.bodyText, session.secret);
    if (!parsed.ok) return sessionToCollect(parsed.fail);
    const mapped = mapXaiInvoices(parsed.payload, session.teamId, new Date().toISOString());
    if (mapped.status === 'error') {
      return collectResult('error', [], [note('error', mapped.code, mapped.message, [session.secret])]);
    }
    const diagnostics = mapped.skipped.map((skip) => note('warn', skip.code, skip.message, [session.secret]));
    if (mapped.records.length === 0 && mapped.skipped.length > 0) {
      return collectResult('error', [], diagnostics);
    }
    if (mapped.records.length === 0) {
      return collectResult('empty', [], diagnostics);
    }
    if (mapped.skipped.length > 0) {
      return collectResult('partial', mapped.records, diagnostics);
    }
    return collectResult('ok', mapped.records, diagnostics);
  }

  async historicalUsage(context: CollectorContext, now: Date = new Date()): Promise<CollectResult<BillingRecord>> {
    const session = await this.session(context);
    if (session.status !== 'ok') return sessionToCollect(session);
    const http = context.httpRequest;
    if (!http) {
      return collectResult('error', [], [note('error', 'http_not_configured', 'xAI collector has no HTTP transport')]);
    }
    const requestedDays = previousCompleteUtcDays(now);
    const bodyText = JSON.stringify(buildXaiHistoricalUsageRequest(requestedDays));
    const result = await http({
      method: 'POST',
      url: xaiHistoricalUsageUrl(session.teamId),
      headerPairs: [bearerCredentialHeader(session.secret)],
      bodyText,
    });
    if (!result.ok) {
      return sessionToCollect(mapTransport(result, session.secret));
    }
    const statusFail = mapHttpStatus(result.status, session.secret);
    if (statusFail) return sessionToCollect(statusFail);
    const parsed = parseJson(result.bodyText, session.secret);
    if (!parsed.ok) return sessionToCollect(parsed.fail);
    const mapped = mapXaiHistoricalUsage(parsed.payload, {
      teamId: session.teamId,
      requestedDays,
      observedAt: now.toISOString(),
    });
    if (mapped.status === 'error') {
      return collectResult('error', [], [note('error', mapped.code, mapped.message, [session.secret])]);
    }
    if (mapped.status === 'partial') {
      return collectResult('partial', [], [note('warn', mapped.code, mapped.message, [session.secret])]);
    }
    if (mapped.status === 'empty') {
      return collectResult('empty', []);
    }
    return collectResult('ok', mapped.records);
  }

  async #resolveSession(context: CollectorContext): Promise<Session> {
    const lookup: LookupSecret | undefined = context.lookupSecret;
    const secret = lookup?.(XAI_MANAGEMENT_CREDENTIAL_NAME);
    if (secret === undefined) {
      return fail('unavailable', 'info', 'missing_credential', 'xAI management credential is not configured');
    }
    if (context.offline === true) {
      return fail('unavailable', 'info', 'offline', 'xAI management requests are skipped while offline');
    }
    const http: BoundedHttpRequestFn | undefined = context.httpRequest;
    if (!http) {
      return fail('error', 'error', 'http_not_configured', 'xAI collector has no HTTP transport', [secret]);
    }
    const configuredTeamId = lookup?.(XAI_TEAM_ID_NAME);
    const result = await http({
      method: 'GET',
      url: XAI_MANAGEMENT_VALIDATION_URL,
      headerPairs: [bearerCredentialHeader(secret)],
    });
    if (!result.ok) return mapTransport(result, secret);
    const statusFail = mapHttpStatus(result.status, secret);
    if (statusFail) return statusFail;
    const parsed = parseJson(result.bodyText, secret);
    if (!parsed.ok) return parsed.fail;
    const team = resolveXaiTeam(parsed.payload, configuredTeamId);
    if (team.status === 'error') {
      return fail('error', 'error', team.code, team.message, [secret]);
    }
    return { status: 'ok', secret, teamId: team.teamId };
  }
}
