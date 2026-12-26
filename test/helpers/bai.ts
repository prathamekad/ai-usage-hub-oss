/**
 * Synthetic B.AI GET /v1/balance payloads. Hand-written; no captured credentials.
 */

export const SYNTHETIC_BAI_SECRET = 'SYN-BAI-CREDENTIAL-VALUE-0001';
export const RAW_BODY_MARKER = 'UNIQUE_RAW_BODY_MARKER_9f3a';
export const PROVIDER_ERROR_MARKER = 'PROVIDER_ERROR_BODY_DO_NOT_STORE';
export const RATE_LIMIT_BODY = 'RATE_LIMIT_BODY_DO_NOT_STORE';

export const PROVIDER_TIMESTAMP_MS = 1_789_550_088_169;

export const personalBalancePayload = (balance = 1_250_000, extra: Record<string, unknown> = {}) => ({
  success: true,
  message: '',
  data: {
    user_id: 'user_123',
    api_key_type: 'personal',
    timestamp: PROVIDER_TIMESTAMP_MS,
    personal_balance: balance,
    active_status: 'active',
    ...extra,
  },
});

export const teamAdminLimitedPayload = () => ({
  success: true,
  message: '',
  data: {
    user_id: 'user_123',
    api_key_type: 'team',
    active_status: 'active',
    timestamp: PROVIDER_TIMESTAMP_MS,
    team: {
      team_role: 'admin',
      quota_limit_type: 'limited',
      team_balance: 8_000_000,
      member_quota_limit: 3_000_000,
      member_quota_used: 450_000,
      member_reset_interval: 2_592_000,
      quota_reset_at: '2026-09-30T16:00:00Z',
    },
  },
});

export const teamMemberLimitedNoBalancePayload = () => ({
  success: true,
  message: '',
  data: {
    user_id: 'user_789',
    api_key_type: 'team',
    active_status: 'active',
    timestamp: PROVIDER_TIMESTAMP_MS,
    team: {
      team_role: 'member',
      quota_limit_type: 'limited',
      member_quota_limit: 1_000_000,
      member_quota_used: 10_000,
    },
  },
});

export const teamMemberUnlimitedPayload = () => ({
  success: true,
  message: '',
  data: {
    user_id: 'user_456',
    api_key_type: 'team',
    active_status: 'active',
    timestamp: PROVIDER_TIMESTAMP_MS,
    team: {
      team_role: 'member',
      quota_limit_type: 'unlimited',
      member_quota_used: 12,
    },
  },
});

export const teamLimitedZeroAllowancePayload = () => ({
  success: true,
  message: '',
  data: {
    user_id: 'user_000',
    api_key_type: 'team',
    active_status: 'active',
    timestamp: PROVIDER_TIMESTAMP_MS,
    team: {
      team_role: 'member',
      quota_limit_type: 'limited',
      member_quota_limit: 0,
      member_quota_used: 0,
    },
  },
});

export const teamOmittedOptionalFieldsPayload = () => ({
  success: true,
  message: '',
  data: {
    user_id: 'user_omit',
    api_key_type: 'team',
    active_status: 'active',
    timestamp: PROVIDER_TIMESTAMP_MS,
    team: {
      team_role: 'member',
      quota_limit_type: 'limited',
    },
  },
});

export const successFalsePayload = () => ({
  success: false,
  message: PROVIDER_ERROR_MARKER,
  data: {},
});
