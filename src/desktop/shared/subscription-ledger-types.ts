/** Provider/model/agent-neutral subscription data. Never includes login or credential data. */
export const SUBSCRIPTION_UNITS = ['percent', 'tokens', 'messages', 'requests', 'credits', 'minutes', 'USD', 'INR'] as const;
export type SubscriptionUnit = typeof SUBSCRIPTION_UNITS[number];
export type SubscriptionMeasure = 'remaining' | 'used';
export interface SubscriptionProfileInput {
  readonly provider: string;
  readonly plan: string;
  readonly accountLabel: string;
}
export interface SubscriptionProfile extends SubscriptionProfileInput {
  readonly id: string;
  readonly createdAt: string;
  readonly source: 'manual' | 'legacy_import';
}
export interface SubscriptionReadingInput {
  readonly subscriptionId: string;
  readonly metricLabel: string;
  readonly windowLabel: string;
  readonly measure: SubscriptionMeasure;
  readonly unit: SubscriptionUnit;
  readonly value: number;
  readonly limit?: number;
  readonly resetAt?: string;
  readonly model?: string;
  readonly agent?: string;
}
export interface SubscriptionReading extends SubscriptionReadingInput {
  readonly id: string;
  readonly observedAt: string;
  readonly evidence: 'manually_recorded' | 'legacy_import';
}
export interface SubscriptionLedgerState {
  readonly subscriptions: readonly SubscriptionProfile[];
  readonly readings: readonly SubscriptionReading[];
}
/** Optional native live capability, not part of the Electron preload. */
export interface LiveSubscriptionMutations {
  updateSubscriptionProfile(id: string, input: SubscriptionProfileInput): Promise<SubscriptionLedgerState>;
  deleteSubscriptionProfile(id: string): Promise<SubscriptionLedgerState>;
  updateSubscriptionReading(id: string, input: SubscriptionReadingInput): Promise<SubscriptionLedgerState>;
  deleteSubscriptionReading(id: string): Promise<SubscriptionLedgerState>;
}
