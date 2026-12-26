/** Public, secret-free personal ChatGPT allowance observations. */
export type SubscriptionWindow = 'five_hour' | 'weekly' | 'combined';
export interface SubscriptionSnapshotInput {
  readonly accountLabel: string; // local alias only, not account ID/email/token
  readonly window: SubscriptionWindow;
  readonly remainingPercent: number;
  readonly resetAt?: string; // ISO instant, optional because provider may omit it
}
export interface SubscriptionSnapshot extends SubscriptionSnapshotInput {
  readonly id: string;
  readonly observedAt: string;
  readonly evidence: 'manually_recorded';
}
export const SUBSCRIPTION_WINDOW_LABELS: Readonly<Record<SubscriptionWindow, string>> = {
  five_hour: '5-hour allowance',
  weekly: 'Weekly allowance',
  combined: 'Shared allowance (when shown)',
};
