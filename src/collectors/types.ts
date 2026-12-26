/**
 * Collector abstraction.
 *
 * Five fundamentally different source classes exist, and they are kept apart on
 * purpose. There is no generic "usage" envelope that could mix them:
 *
 *  1. history         - historical token/cost usage from local agent logs (ccusage, Hermes state DB, ...).
 *  2. provider_usage  - provider-reported organization model usage (not additive to local history).
 *  3. quota           - subscription / plan allowance windows (provider-reported or explicitly documented).
 *  4. balance         - provider credit / account balances (B.AI credits, API vendor balances, ...).
 *  5. billing         - provider invoice / billing reconciliation rows.
 *
 * Every collector returns a `CollectResult` that states whether the collection
 * succeeded, was partial, found nothing, was unavailable, or failed - with
 * machine-readable diagnostics. "No data" and "could not look" are different
 * outcomes and stay different in the result type.
 */

import type { BillingRecord, BalanceSnapshot, ProviderUsageRecord, QuotaSnapshot, UsageRecord } from '../domain/records.ts';

export type CollectorKind = 'history' | 'provider_usage' | 'quota' | 'balance' | 'billing';

export type CollectStatus = 'ok' | 'partial' | 'empty' | 'unavailable' | 'error';

export interface Diagnostic {
  readonly level: 'info' | 'warn' | 'error';
  readonly code: string;
  readonly message: string;
}

export const diagnostic = (level: Diagnostic['level'], code: string, message: string): Diagnostic => ({
  level,
  code,
  message,
});

export interface CollectResult<T> {
  readonly status: CollectStatus;
  readonly data: readonly T[];
  readonly diagnostics: readonly Diagnostic[];
}

export const collectResult = <T>(
  status: CollectStatus,
  data: readonly T[] = [],
  diagnostics: readonly Diagnostic[] = [],
): CollectResult<T> => ({ status, data, diagnostics });

export interface CollectorMetadata {
  /** Stable id, also used in source ids and natural keys, e.g. `ccusage`. */
  readonly id: string;
  readonly description: string;
  /** Version of the collector implementation itself (not the upstream tool). */
  readonly version: string;
  /** Upstream tool/source version observed during collection, when available. */
  readonly upstreamVersion?: string;
}

export interface CollectorContext {
  readonly timeZone?: string;
  readonly home?: string;
  readonly projectAliases?: Readonly<Record<string, string>>;
  /** Injectable runner so tests never need a real subprocess. */
  readonly runCommand?: RunCommand;
  /**
   * Bounded HTTPS request. Collectors must not call global fetch.
   * Ordinary unit tests inject synthetic responses; missing injection never
   * falls back to a live network call.
   */
  readonly httpRequest?: BoundedHttpRequestFn;
  /**
   * Named secret lookup. Collectors must not enumerate environment state.
   * Missing names and empty values are both "not present".
   */
  readonly lookupSecret?: LookupSecret;
  /**
   * When true, provider-network collectors must not issue HTTP requests.
   * Missing this flag is treated as online.
   */
  readonly offline?: boolean;
}

export interface RunCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorCode?: string;
  /** True when the runner terminated the subprocess after its deadline. */
  readonly timedOut?: boolean;
  /** True when stdout exceeded the configured safety cap. */
  readonly truncated?: boolean;
}

export type RunCommand = (
  command: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number },
) => Promise<RunCommandResult>;

export interface BoundedHttpRequest {
  /**
   * GET is always permitted (subject to HTTPS and other transport bounds).
   * POST is permitted only for the transport's explicit read-only allowlist.
   */
  readonly method: 'GET' | 'POST';
  readonly url: string;
  /** Request metadata only. Implementations must not echo these back. */
  readonly headerPairs?: ReadonlyArray<readonly [string, string]>;
  /**
   * JSON request body for allowlisted POST. Must be omitted for GET.
   * Implementations must not echo this value.
   */
  readonly bodyText?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  /** POST request-body byte cap. Implementations must not echo the body. */
  readonly maxRequestBytes?: number;
}

export type BoundedHttpResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly bodyText: string;
      readonly truncated: boolean;
      readonly byteLength: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

export type BoundedHttpRequestFn = (request: BoundedHttpRequest) => Promise<BoundedHttpResult>;

/** Named secret lookup. Never enumerates the surrounding environment. */
export type LookupSecret = (name: string) => string | undefined;

export interface HistoryCollector extends CollectorMetadata {
  readonly kind: 'history';
  collect(context: CollectorContext): Promise<CollectResult<UsageRecord>>;
}

export interface QuotaCollector extends CollectorMetadata {
  readonly kind: 'quota';
  collect(context: CollectorContext): Promise<CollectResult<QuotaSnapshot>>;
}

export interface BalanceCollector extends CollectorMetadata {
  readonly kind: 'balance';
  collect(context: CollectorContext): Promise<CollectResult<BalanceSnapshot>>;
}

export interface BillingCollector extends CollectorMetadata {
  readonly kind: 'billing';
  collect(context: CollectorContext): Promise<CollectResult<BillingRecord>>;
}

export interface ProviderUsageCollector extends CollectorMetadata {
  readonly kind: 'provider_usage';
  collect(context: CollectorContext): Promise<CollectResult<ProviderUsageRecord>>;
}

export type AnyCollector =
  | HistoryCollector
  | ProviderUsageCollector
  | QuotaCollector
  | BalanceCollector
  | BillingCollector;
