import type { SubscriptionProfileInput, SubscriptionReadingInput } from './subscription-ledger-types.ts';
import { ROI_FEE, ROI_VALUE } from './overview-subscription-kpis.ts';

/** Named consumer plans. Amounts are whatever the operator records; nothing here is a public price. */
export const QUICK_PLANS = [
  { key: 'chatgpt', provider: 'ChatGPT/Codex', plan: 'Monthly', accountLabel: 'ChatGPT/Codex' },
  { key: 'claude', provider: 'Claude', plan: 'Monthly', accountLabel: 'Claude' },
  { key: 'gemini', provider: 'Gemini', plan: 'Monthly', accountLabel: 'Gemini' },
  { key: 'grok', provider: 'Grok', plan: 'Monthly', accountLabel: 'Grok' },
] as const;

export type QuickPlan = (typeof QUICK_PLANS)[number];

const money = (value: number): boolean => Number.isFinite(value) && value >= 0 && value <= 100_000_000;

/** Manual fee, optional manual API value, and optional used-percent quota. No estimated amounts are filled in. */
export const quickPlanReadings = (input: {
  readonly subscriptionId: string;
  readonly currency: 'USD' | 'INR';
  readonly fee: number;
  readonly apiValue?: number;
  readonly quotaUsedPercent?: number;
  readonly periodLabel: string;
}): readonly SubscriptionReadingInput[] => {
  if (!input.subscriptionId || !input.periodLabel || !money(input.fee)) throw new Error('invalid quick plan');
  if (input.apiValue !== undefined && !money(input.apiValue)) throw new Error('invalid quick plan');
  if (input.quotaUsedPercent !== undefined && (!Number.isFinite(input.quotaUsedPercent) || input.quotaUsedPercent < 0 || input.quotaUsedPercent > 100)) {
    throw new Error('invalid quick plan');
  }
  const fee: SubscriptionReadingInput = {
    subscriptionId: input.subscriptionId,
    metricLabel: ROI_FEE,
    windowLabel: input.periodLabel,
    measure: 'used',
    unit: input.currency,
    value: input.fee,
  };
  const value: SubscriptionReadingInput | undefined = input.apiValue === undefined ? undefined : {
    subscriptionId: input.subscriptionId,
    metricLabel: ROI_VALUE,
    windowLabel: input.periodLabel,
    measure: 'used',
    unit: input.currency,
    value: input.apiValue,
  };
  const quota: SubscriptionReadingInput | undefined = input.quotaUsedPercent === undefined ? undefined : {
    subscriptionId: input.subscriptionId,
    metricLabel: 'Manual quota check',
    windowLabel: 'Current window',
    measure: 'used',
    unit: 'percent',
    value: input.quotaUsedPercent,
  };
  return [fee, ...(value ? [value] : []), ...(quota ? [quota] : [])];
};

export const quickPlanProfile = (plan: QuickPlan): SubscriptionProfileInput => ({
  provider: plan.provider,
  plan: plan.plan,
  accountLabel: plan.accountLabel,
});
