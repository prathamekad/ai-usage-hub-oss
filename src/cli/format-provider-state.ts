/**
 * Text readout for latest quota and balance snapshots.
 * This is diagnostic CLI output, not a dashboard.
 */

import { describeMetric } from '../domain/availability.ts';
import { describeProvenance } from '../domain/provenance.ts';
import type { BalanceSnapshot, BillingRecord, ProviderUsageRecord, QuotaSnapshot } from '../domain/records.ts';

export const formatQuotaLine = (snapshot: QuotaSnapshot): string => {
  const provider = describeMetric(snapshot.provider);
  const account = describeMetric(snapshot.account);
  const mode = describeMetric(snapshot.limitMode);
  const allowance = describeMetric(snapshot.allowance);
  const consumed = describeMetric(snapshot.consumed);
  const remaining = describeMetric(snapshot.remaining);
  const resetAt = describeMetric(snapshot.resetAt);
  return `${provider} ${snapshot.windowKind} account=${account} mode=${mode} unit=${snapshot.unit} allowance=${allowance} consumed=${consumed} remaining=${remaining} reset=${resetAt} (${describeProvenance(snapshot.provenance)}, ${snapshot.confidence})`;
};

export const formatBalanceLine = (snapshot: BalanceSnapshot): string => {
  const provider = describeMetric(snapshot.provider);
  const account = describeMetric(snapshot.account);
  const amount = describeMetric(snapshot.balance);
  const currency = describeMetric(snapshot.currency);
  if (snapshot.balanceKind === 'xai-prepaid-ledger') {
    return `${provider} xAI-reported prepaid ledger account=${account} ledger=${amount} ${currency} (stored as returned, not converted to available USD) (${describeProvenance(snapshot.provenance)}, ${snapshot.confidence})`;
  }
  return `${provider} ${snapshot.balanceKind} account=${account} balance=${amount} ${currency} (${describeProvenance(snapshot.provenance)}, ${snapshot.confidence})`;
};

export const formatBillingLine = (record: BillingRecord): string => {
  const account = describeMetric(record.account);
  const amount = describeMetric(record.amount);
  const currency = describeMetric(record.currency);
  const invoiceId = describeMetric(record.invoiceId);
  const status = describeMetric(record.invoiceStatus);
  const period = `${describeMetric(record.periodStart)}..${describeMetric(record.periodEnd)}`;
  if (record.billingKind === 'cost_report') {
    // Cost reports are provider-reported period aggregates, not invoices:
    // invoice fields are not_applicable and are never displayed as invoice
    // semantics. OpenAI rows are OpenAI API organization costs (not ChatGPT
    // consumer usage); Anthropic rows are Anthropic API organization cost
    // report rows (Priority Tier costs are excluded by the provider endpoint).
    return `${record.provider} cost report ${record.recordKey} account=${account} period=${period} amount=${amount} ${currency} (provider-reported cost, not a finalized invoice) (${describeProvenance(record.provenance)}, ${record.confidence})`;
  }
  return `${record.provider} invoice ${invoiceId} account=${account} status=${status} period=${period} amount=${amount} ${currency} (${describeProvenance(record.provenance)}, ${record.confidence})`;
};

export const OPENAI_USAGE_SECTION =
  'OpenAI API organization usage (provider-reported; not additive to local agent history)';
export const ANTHROPIC_USAGE_SECTION =
  'Anthropic API organization usage (provider-reported; not additive to local agent history)';
export const XAI_HISTORICAL_COST_SECTION =
  'xAI API team historical usage cost (provider-reported daily USD; not Grok subscription usage and not an invoice)';

export const formatProviderUsageLine = (record: ProviderUsageRecord): string => {
  const model = describeMetric(record.model);
  const tier = describeMetric(record.serviceTier);
  const uncached = describeMetric(record.tokens.input);
  const cacheRead = describeMetric(record.tokens.cacheRead);
  const cacheWrite = describeMetric(record.tokens.cacheWrite);
  const output = describeMetric(record.tokens.output);
  const total = describeMetric(record.tokens.total);
  const requests = describeMetric(record.modelRequests);
  const webSearch = describeMetric(record.webSearchRequests);
  return `${record.periodStart}..${record.periodEnd} model=${model} tier=${tier} uncached=${uncached} cache-read=${cacheRead} cache-write=${cacheWrite} output=${output} total=${total} requests=${requests} web-search=${webSearch}`;
};
