/**
 * Currency formatting & transparent exchange-rate provenance.
 *
 * Exact provider billing amounts (`BillingRecord.amount`) remain canonical
 * decimal text in their native currency and are never rewritten or converted.
 * When the user enables INR display mode for USD-denominated metrics
 * (API-equivalent value, USD subscriptions, local estimated costs), conversion
 * uses ONLY:
 *  1) an explicit user-configured offline rate, or
 *  2) a cached/live rate fetched from Frankfurter (ECB euro reference cross-rate),
 * and stays explicitly unavailable rather than guessing a hardcoded figure.
 */

import type { DesktopCurrency, DesktopSettingsV1 } from '../settings.ts';

export type ExchangeRateStatus =
  | 'manual'
  | 'live'
  | 'cached'
  | 'stale'
  | 'unavailable'
  | 'offline_cached';

export interface ExchangeRateSnapshot {
  readonly baseCurrency: 'USD';
  readonly quoteCurrency: 'INR';
  readonly rate: number | null;
  readonly source: string;
  readonly effectiveDate?: string;
  readonly retrievedAt?: string;
  readonly state: 'updated' | 'cached' | 'unavailable' | 'offline';
}

export interface ExchangeRateProvenance {
  readonly baseCurrency: 'USD';
  readonly quoteCurrency: 'INR';
  readonly rate: number | null;
  readonly status: ExchangeRateStatus;
  readonly source: string;
  readonly effectiveDate?: string;
  readonly retrievedAt?: string;
  readonly ageDays: number | null;
  readonly isStale: boolean;
  readonly disclaimer: string;
}

export const EXCHANGE_RATE_STALE_DAYS = 7;

export const resolveExchangeRate = (
  settings: Pick<DesktopSettingsV1, 'offline' | 'manualExchangeRateInrPerUsd'>,
  fxSnapshot: ExchangeRateSnapshot | null | undefined,
  nowMs: number = Date.now(),
): ExchangeRateProvenance => {
  const disclaimer =
    'Display conversion only for USD-denominated views. Native provider invoices and cost reports preserve their original currency.';

  if (
    typeof settings.manualExchangeRateInrPerUsd === 'number' &&
    Number.isFinite(settings.manualExchangeRateInrPerUsd) &&
    settings.manualExchangeRateInrPerUsd >= 1 &&
    settings.manualExchangeRateInrPerUsd <= 1000
  ) {
    return {
      baseCurrency: 'USD',
      quoteCurrency: 'INR',
      rate: settings.manualExchangeRateInrPerUsd,
      status: 'manual',
      source: 'User-configured offline INR/USD exchange rate',
      ageDays: null,
      isStale: false,
      disclaimer,
    };
  }

  if (
    fxSnapshot &&
    typeof fxSnapshot.rate === 'number' &&
    Number.isFinite(fxSnapshot.rate) &&
    fxSnapshot.rate >= 1 &&
    fxSnapshot.rate <= 1000
  ) {
    const stampMs = fxSnapshot.retrievedAt
      ? Date.parse(fxSnapshot.retrievedAt)
      : fxSnapshot.effectiveDate
        ? Date.parse(fxSnapshot.effectiveDate)
        : Number.NaN;
    const ageDays = Number.isFinite(stampMs)
      ? Math.max(0, Math.floor((nowMs - stampMs) / 86_400_000))
      : null;
    const isStale = ageDays !== null && ageDays > EXCHANGE_RATE_STALE_DAYS;
    const status: ExchangeRateStatus = isStale
      ? 'stale'
      : fxSnapshot.state === 'updated'
        ? 'live'
        : settings.offline
          ? 'offline_cached'
          : 'cached';

    return {
      baseCurrency: 'USD',
      quoteCurrency: 'INR',
      rate: fxSnapshot.rate,
      status,
      source: fxSnapshot.source,
      ...(fxSnapshot.effectiveDate ? { effectiveDate: fxSnapshot.effectiveDate } : {}),
      ...(fxSnapshot.retrievedAt ? { retrievedAt: fxSnapshot.retrievedAt } : {}),
      ageDays,
      isStale,
      disclaimer,
    };
  }

  return {
    baseCurrency: 'USD',
    quoteCurrency: 'INR',
    rate: null,
    status: 'unavailable',
    source: 'No exchange rate fetched or manually configured',
    ageDays: null,
    isStale: false,
    disclaimer,
  };
};

/**
 * Renderer-wide privacy mask for monetary strings. The provider sets this from
 * the already-validated settings value before painting; a workspace formatter
 * that bypasses `formatMoney` must call `maskCurrencyText` too.
 */
let privacyMasked = false;
export const setCurrencyPrivacyMask = (enabled: boolean): void => { privacyMasked = enabled; };
export const currencyPrivacyMasked = (): boolean => privacyMasked;
export const maskCurrencyText = (text: string): string =>
  !privacyMasked ? text : text.replace(/(?:USD|INR|Rs\.?|[$₹])\s*-?\d[\d,]*(?:\.\d+)?/gi, '••••');

export const formatMoney = (
  amountUsd: number | null | undefined,
  currency: DesktopCurrency = 'USD',
  decimals = 2,
  exchangeRate?: ExchangeRateProvenance | number | null,
): string => {
  if (privacyMasked) return '••••';
  if (amountUsd === null || amountUsd === undefined || !Number.isFinite(amountUsd)) return '—';
  const rateNum =
    typeof exchangeRate === 'number'
      ? exchangeRate
      : exchangeRate && typeof exchangeRate === 'object'
        ? exchangeRate.rate
        : null;

  if (currency === 'INR' && typeof rateNum === 'number' && Number.isFinite(rateNum) && rateNum > 0) {
    const converted = amountUsd * rateNum;
    const abs = Math.abs(converted);
    const sign = converted < 0 ? '-' : '';
    return `${sign}₹${abs.toLocaleString('en-IN', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })}`;
  }

  const abs = Math.abs(amountUsd);
  const sign = amountUsd < 0 ? '-' : '';
  const usdText = `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
  if (currency === 'INR') {
    return `${usdText} (USD; INR N/A)`;
  }
  return usdText;
};
