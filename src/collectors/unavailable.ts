/**
 * Placeholders for collector classes that are not implemented in this phase.
 *
 * Billing reconciliation for xAI Management invoices is implemented in
 * Phase 2B. ChatGPT, Claude, and Grok consumer subscription quota remain
 * unavailable until a documented programmatic source exists. Unimplemented
 * classes report `unavailable` with a reason instead of quietly producing zeros.
 */

import type {
  BalanceCollector,
  BillingCollector,
  CollectResult,
  CollectorContext,
  QuotaCollector,
} from './types.ts';
import { collectResult, diagnostic } from './types.ts';
import type { BillingRecord, BalanceSnapshot, QuotaSnapshot } from '../domain/records.ts';

const notImplemented = (kind: string, reason: string): CollectResult<never> =>
  collectResult<never>('unavailable', [], [diagnostic('info', `${kind}_not_implemented`, reason)]);

export const unavailableQuotaCollector = (id: string, reason: string): QuotaCollector => ({
  kind: 'quota',
  id,
  description: `Quota collector placeholder (${id})`,
  version: '0.0.0',
  collect: async (_context: CollectorContext): Promise<CollectResult<QuotaSnapshot>> =>
    notImplemented('quota', reason),
});

export const unavailableBalanceCollector = (id: string, reason: string): BalanceCollector => ({
  kind: 'balance',
  id,
  description: `Balance collector placeholder (${id})`,
  version: '0.0.0',
  collect: async (_context: CollectorContext): Promise<CollectResult<BalanceSnapshot>> =>
    notImplemented('balance', reason),
});

export const unavailableBillingCollector = (id: string, reason: string): BillingCollector => ({
  kind: 'billing',
  id,
  description: `Billing collector placeholder (${id})`,
  version: '0.0.0',
  collect: async (_context: CollectorContext): Promise<CollectResult<BillingRecord>> =>
    notImplemented('billing', reason),
});
