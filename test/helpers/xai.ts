/**
 * Synthetic xAI Management API payloads. Hand-written; no captured credentials.
 */

export const SYNTHETIC_XAI_MANAGEMENT_SECRET = 'SYN-XAI-MGMT-CREDENTIAL-0001';
export const SYNTHETIC_XAI_INFERENCE_SECRET = 'SYN-XAI-INFERENCE-KEY-0001';
export const XAI_RAW_BODY_MARKER = 'UNIQUE_XAI_RAW_BODY_MARKER_7c21';
export const XAI_PROVIDER_ERROR_MARKER = 'XAI_PROVIDER_ERROR_BODY_DO_NOT_STORE';
export const XAI_RATE_LIMIT_BODY = 'XAI_RATE_LIMIT_BODY_DO_NOT_STORE';
export const XAI_BILLING_ADDRESS_MARKER = '123 Management Ave Do Not Store';
export const XAI_TAX_NUMBER_MARKER = 'TAX-ID-DO-NOT-STORE-998877';
export const XAI_PAYMENT_MARKER = 'pm_card_do_not_store';
export const XAI_INVOICE_PDF_MARKER = 'invoices/pdf/do-not-store.pdf';
export const XAI_INVOICE_CSV_MARKER = 'invoices/csv/do-not-store.csv';

export const TEAM_A = '65c1e471-205f-4566-9c5a-07198badf4ce';
export const TEAM_B = 'aa11bb22-3333-4455-8666-777788889999';
export const ORG_ID = 'org-1111-2222-3333-444455556666';

export const teamScopedValidation = (teamId = TEAM_A, extra: Record<string, unknown> = {}) => ({
  apiKeyId: 'b86ba29d-9f47-4b3a-a6ae-e69432d5f0dc',
  teamId,
  scope: 'SCOPE_TEAM',
  scopeId: teamId,
  ownerUserId: '4d52c406-6ec6-4361-9b7c-40dc7e8ff284',
  name: 'test key',
  acls: ['team-token:endpoint:ListApiKeys'],
  redactedApiKey: 'xai-...r42q',
  extraIgnored: 'ignore-me',
  ...extra,
});

export const orgScopedValidation = (extra: Record<string, unknown> = {}) => ({
  apiKeyId: 'org-key-id',
  scope: 'SCOPE_ORGANIZATION',
  scopeId: ORG_ID,
  teamId: null,
  ...extra,
});

export const deprecatedTeamValidation = (teamId = TEAM_A) => ({
  apiKeyId: 'legacy-key',
  teamId,
});

export const prepaidBalancePayload = (totalVal: string, extra: Record<string, unknown> = {}) => ({
  changes: [
    {
      teamId: TEAM_A,
      changeOrigin: 'PURCHASE',
      amount: { val: totalVal },
      invoiceId: 'change-invoice',
      paymentProcessor: { kind: 'STRIPE' },
    },
  ],
  total: { val: totalVal },
  ...extra,
});

export const paidInvoice = (overrides: Record<string, unknown> = {}) => ({
  teamId: TEAM_A,
  invoiceId: 'inv-paid-001',
  invoiceNumber: '062-446-653-166',
  invoiceStatus: 'PAID',
  createTime: '2026-02-24T15:28:02.308840Z',
  billingCycle: { year: 2026, month: 2 },
  total: '22500',
  subtotal: '20000',
  tax: '2500',
  invoicePdfAssetKeySuffix: XAI_INVOICE_PDF_MARKER,
  billingItemsCsvAssetKeySuffix: XAI_INVOICE_CSV_MARKER,
  lines: [{ description: 'usage', amount: '22500', unitPrice: '1' }],
  chargerAttempts: [{ paymentMethodId: XAI_PAYMENT_MARKER, successful: true }],
  ...overrides,
});

export const invoicesPayload = (invoices: unknown[] = [paidInvoice()], extra: Record<string, unknown> = {}) => ({
  invoices,
  billingAddress: XAI_BILLING_ADDRESS_MARKER,
  taxNumber: XAI_TAX_NUMBER_MARKER,
  ...extra,
});

export const XAI_USAGE_DESCRIPTION_MARKER = 'grok-3-chat-do-not-store';
export const XAI_USAGE_GROUP_LABEL_MARKER = 'group-label-do-not-store';
export const XAI_USAGE_API_KEY_MARKER = 'xai-key-id-do-not-store';
export const XAI_USAGE_IP_MARKER = '203.0.113.77';
export const XAI_USAGE_CLUSTER_MARKER = 'cluster-do-not-store';
export const XAI_USAGE_TOKEN_TYPE_MARKER = 'token-type-do-not-store';
export const XAI_USAGE_WINDOW_NOW = '2026-09-28T12:00:00.000Z';
export const XAI_USAGE_DAYS = [
  '2026-09-21',
  '2026-09-22',
  '2026-09-23',
  '2026-09-24',
  '2026-09-25',
  '2026-09-26',
  '2026-09-27',
] as const;

export const xaiUsagePoint = (day: string, value: number, extra: Record<string, unknown> = {}) => ({
  timestamp: `${day}T00:00:00Z`,
  values: [value],
  ...extra,
});

export const xaiUsageSeries = (
  description: string,
  values: readonly number[],
  days: readonly string[] = XAI_USAGE_DAYS,
  extra: Record<string, unknown> = {},
) => ({
  group: [description],
  groupLabels: [description],
  dataPoints: days.map((day, index) => xaiUsagePoint(day, values[index] ?? 0)),
  ...extra,
});

export const xaiUsagePayload = (
  series: unknown[] = [xaiUsageSeries('chat', [0, 0, 0, 0, 0, 0, 0])],
  extra: Record<string, unknown> = {},
) => ({
  timeSeries: series,
  limitReached: false,
  ...extra,
});
