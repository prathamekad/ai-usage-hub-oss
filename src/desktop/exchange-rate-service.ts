/**
 * Best-effort USD -> INR reference exchange rate service.
 *
 * Fetches a single public, zero-auth ECB reference rate endpoint via Frankfurter
 * (`api.frankfurter.dev`), sending zero user data or identifiers. Respects offline
 * mode, bounds payloads, validates JSON strictly, writes atomically to local
 * cache, and gracefully preserves cached rates when offline or unreachable.
 */

import path from 'node:path';
import { writeFileAtomic } from './atomic-file.ts';
import type { FileIo } from './atomic-file.ts';
import type { ExchangeRateSnapshot } from './shared/currency.ts';

export const EXCHANGE_RATE_CACHE_FILE = 'exchange-rate-v1.json';
export const EXCHANGE_RATE_SOURCE_URL = 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=INR';
export const EXCHANGE_RATE_SOURCE_LABEL = 'Frankfurter API (ECB reference rate)';

const MAX_BYTES = 64 * 1024;
const REFRESH_MS = 12 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;

interface CachedExchangeRateFile {
  readonly rate: number;
  readonly effectiveDate: string;
  readonly retrievedAt: string;
  readonly source: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isValidRate = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 1000;

const isIsoDay = (v: unknown): v is string =>
  typeof v === 'string' && /^20\d\d-\d\d-\d\d$/.test(v);

export const parseFrankfurterPayload = (json: unknown): { rate: number; effectiveDate: string } => {
  if (!isPlainObject(json)) throw new Error('exchange rate unavailable');
  if (json['base'] !== 'USD' || !isIsoDay(json['date']) || !isPlainObject(json['rates'])) {
    throw new Error('exchange rate unavailable');
  }
  const inr = json['rates']['INR'];
  if (!isValidRate(inr)) throw new Error('exchange rate unavailable');
  return { rate: inr, effectiveDate: json['date'] };
};

const parseCache = (text: string): CachedExchangeRateFile | undefined => {
  if (text.length > 32 * 1024) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed) || parsed['version'] !== 1) return undefined;
    if (
      !isValidRate(parsed['rate']) ||
      !isIsoDay(parsed['effectiveDate']) ||
      typeof parsed['retrievedAt'] !== 'string' ||
      !Number.isFinite(Date.parse(parsed['retrievedAt'])) ||
      typeof parsed['source'] !== 'string' ||
      parsed['source'].length === 0
    ) {
      return undefined;
    }
    return {
      rate: parsed['rate'],
      effectiveDate: parsed['effectiveDate'],
      retrievedAt: parsed['retrievedAt'],
      source: parsed['source'],
    };
  } catch {
    return undefined;
  }
};

export const createExchangeRateService = (opts: {
  dataDir: string;
  io: FileIo;
  offline: () => boolean;
  fetcher?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => Date;
}) => {
  const file = path.join(opts.dataDir, EXCHANGE_RATE_CACHE_FILE);
  let cache: CachedExchangeRateFile | undefined;
  let blocked = false;
  let loaded = false;
  let lastAttempt = 0;
  let pending: Promise<ExchangeRateSnapshot> | undefined;
  const now = () => opts.now?.() ?? new Date();

  const status = (state: ExchangeRateSnapshot['state']): ExchangeRateSnapshot => ({
    baseCurrency: 'USD',
    quoteCurrency: 'INR',
    rate: cache?.rate ?? null,
    source: cache?.source ?? EXCHANGE_RATE_SOURCE_LABEL,
    ...(cache?.effectiveDate ? { effectiveDate: cache.effectiveDate } : {}),
    ...(cache?.retrievedAt ? { retrievedAt: cache.retrievedAt } : {}),
    state,
  });

  return {
    async load(): Promise<void> {
      if (loaded) return;
      loaded = true;
      let raw: string | undefined;
      try {
        raw = await opts.io.readText(file);
      } catch {
        blocked = true;
        return;
      }
      if (raw !== undefined) {
        const parsed = parseCache(raw);
        if (parsed) cache = parsed;
        else blocked = true;
      }
    },

    snapshot(): ExchangeRateSnapshot {
      return status(opts.offline() ? 'offline' : cache ? 'cached' : 'unavailable');
    },

    async refresh(force = false): Promise<ExchangeRateSnapshot> {
      if (pending) return pending;
      pending = (async () => {
        if (!loaded) await this.load();
        if (opts.offline()) return status('offline');
        if (blocked) return status('unavailable');

        const instant = now();
        const time = instant.getTime();
        if (!force && cache && time - Date.parse(cache.retrievedAt) < REFRESH_MS) {
          return status('cached');
        }
        if (!force && time - lastAttempt < RETRY_MS) {
          return status(cache ? 'cached' : 'unavailable');
        }
        lastAttempt = time;

        try {
          const response = await (opts.fetcher ?? fetch)(EXCHANGE_RATE_SOURCE_URL, {
            method: 'GET',
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(10_000),
            headers: { Accept: 'application/json' },
          });
          if (!response.ok || !response.body) throw new Error('bad response');
          const lenHeader = response.headers.get('content-length');
          if (lenHeader && Number(lenHeader) > MAX_BYTES) throw new Error('large payload');

          const reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          let total = 0;
          try {
            while (true) {
              const next = await reader.read();
              if (next.done) break;
              total += next.value.byteLength;
              if (total > MAX_BYTES) throw new Error('large payload');
              chunks.push(next.value);
            }
          } finally {
            await reader.cancel().catch(() => undefined);
          }

          const all = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            all.set(chunk, offset);
            offset += chunk.length;
          }
          const payload: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(all));
          const parsed = parseFrankfurterPayload(payload);
          const updated: CachedExchangeRateFile = {
            rate: parsed.rate,
            effectiveDate: parsed.effectiveDate,
            retrievedAt: instant.toISOString(),
            source: EXCHANGE_RATE_SOURCE_LABEL,
          };
          await writeFileAtomic(opts.io, file, JSON.stringify({ version: 1, ...updated }));
          cache = updated;
          return status('updated');
        } catch {
          return status(cache ? 'cached' : 'unavailable');
        }
      })();
      try {
        return await pending;
      } finally {
        pending = undefined;
      }
    },
  };
};
