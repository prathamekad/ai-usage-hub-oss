/**
 * Collector registry.
 *
 * Keeps the five collector classes in separate slots so that no caller can
 * accidentally treat a quota snapshot as usage. The history slot is the only
 * one feeding the usage observation store. The provider_usage slot is the only
 * one feeding provider_usage_observations. Quota, balance and billing slots
 * are typed to their own collector classes — there is no generic provider
 * usage object that can mix them.
 */

import type {
  AnyCollector,
  BalanceCollector,
  BillingCollector,
  HistoryCollector,
  ProviderUsageCollector,
  QuotaCollector,
} from './types.ts';

export interface CollectorRegistryOptions {
  readonly history?: readonly HistoryCollector[];
  readonly providerUsage?: readonly ProviderUsageCollector[];
  readonly quota?: readonly QuotaCollector[];
  readonly balance?: readonly BalanceCollector[];
  readonly billing?: readonly BillingCollector[];
}

export class CollectorRegistry {
  readonly #history: HistoryCollector[];
  readonly #providerUsage: ProviderUsageCollector[];
  readonly #quota: QuotaCollector[];
  readonly #balance: BalanceCollector[];
  readonly #billing: BillingCollector[];

  constructor(options: CollectorRegistryOptions = {}) {
    this.#history = [...(options.history ?? [])];
    this.#providerUsage = [...(options.providerUsage ?? [])];
    this.#quota = [...(options.quota ?? [])];
    this.#balance = [...(options.balance ?? [])];
    this.#billing = [...(options.billing ?? [])];
  }

  history(): readonly HistoryCollector[] {
    return this.#history;
  }

  providerUsage(): readonly ProviderUsageCollector[] {
    return this.#providerUsage;
  }

  quota(): readonly QuotaCollector[] {
    return this.#quota;
  }

  balance(): readonly BalanceCollector[] {
    return this.#balance;
  }

  billing(): readonly BillingCollector[] {
    return this.#billing;
  }

  registerHistory(collector: HistoryCollector): void {
    this.#history.push(collector);
  }

  registerProviderUsage(collector: ProviderUsageCollector): void {
    this.#providerUsage.push(collector);
  }

  registerQuota(collector: QuotaCollector): void {
    this.#quota.push(collector);
  }

  registerBalance(collector: BalanceCollector): void {
    this.#balance.push(collector);
  }

  registerBilling(collector: BillingCollector): void {
    this.#billing.push(collector);
  }

  all(): readonly AnyCollector[] {
    return [...this.#history, ...this.#providerUsage, ...this.#quota, ...this.#balance, ...this.#billing];
  }
}
