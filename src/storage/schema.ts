/**
 * Storage schema.
 *
 * Design notes:
 *  - every metric column has a companion `<metric>_state` column holding the
 *    availability state ('known' | 'unknown' | 'not_provided' | 'not_applicable').
 *    A NULL value with state 'known' is a bug; a value with state != 'known' is
 *    never written. This is what keeps "known zero" distinguishable from
 *    "unknown" at the storage layer.
 *  - `natural_key` is UNIQUE: ingestion is idempotent per (source, agent, grain,
 *    period, model, project, account, provider, channel). These dimensions are
 *    part of the identity because one daily model bucket may legitimately exist
 *    across several projects, profiles, providers, or gateways on the same day.
 *    Re-running a collection updates the same row.
 *  - raw source payloads are NOT stored. Only `raw_hash` (a hash over the
 *    normalized telemetry fields) is kept, for change detection. This keeps the
 *    database free of any prompt/content material by construction.
 *  - observations store what the source reported; derived pricing is a separate
 *    concern (Phase 2 `derived_*` tables keyed by observation id + pricing
 *    version) so provider price changes never rewrite observations.
 */

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

/** Columns carrying metric value + availability state. */
export const METRIC_COLUMNS = [
  'input_tokens',
  'output_tokens',
  'reasoning_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'total_tokens',
] as const;

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial telemetry schema',
    statements: [
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version INTEGER PRIMARY KEY,
         name TEXT NOT NULL,
         applied_at TEXT NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS sources (
         id TEXT PRIMARY KEY,
         kind TEXT NOT NULL,
         collector_version TEXT,
         upstream_version TEXT,
         detail TEXT,
         first_seen_at TEXT NOT NULL,
         last_seen_at TEXT NOT NULL
       )`,
      `CREATE TABLE IF NOT EXISTS collect_runs (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         source_id TEXT NOT NULL,
         started_at TEXT NOT NULL,
         finished_at TEXT,
         status TEXT NOT NULL,
         records INTEGER NOT NULL DEFAULT 0,
         diagnostics TEXT NOT NULL DEFAULT '[]'
       )`,
      `CREATE TABLE IF NOT EXISTS usage_observations (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         natural_key TEXT NOT NULL UNIQUE,
         source_id TEXT NOT NULL,
         collector TEXT NOT NULL,
         collector_priority INTEGER NOT NULL,
         agent TEXT NOT NULL,
         provider TEXT,
         provider_state TEXT NOT NULL,
         channel TEXT,
         channel_state TEXT NOT NULL,
         model TEXT,
         model_state TEXT NOT NULL,
         account TEXT,
         account_state TEXT NOT NULL,
         grain TEXT NOT NULL,
         period_key TEXT NOT NULL,
         session_id TEXT,
         session_state TEXT NOT NULL,
         project_id TEXT,
         project_label TEXT,
         project_basis TEXT,
         input_tokens INTEGER, input_state TEXT NOT NULL,
         output_tokens INTEGER, output_state TEXT NOT NULL,
         reasoning_tokens INTEGER, reasoning_state TEXT NOT NULL,
         cache_read_tokens INTEGER, cache_read_state TEXT NOT NULL,
         cache_write_tokens INTEGER, cache_write_state TEXT NOT NULL,
         total_tokens INTEGER, total_state TEXT NOT NULL,
         tokens_provenance TEXT NOT NULL,
         tokens_confidence TEXT NOT NULL,
         actual_cost_usd REAL, actual_cost_state TEXT NOT NULL,
         actual_cost_provenance TEXT NOT NULL, actual_cost_confidence TEXT NOT NULL, actual_cost_note TEXT,
         estimated_cost_usd REAL, estimated_cost_state TEXT NOT NULL,
         estimated_cost_provenance TEXT NOT NULL, estimated_cost_confidence TEXT NOT NULL, estimated_cost_note TEXT,
         currency TEXT NOT NULL DEFAULT 'USD',
         started_at TEXT,
         ended_at TEXT,
         recorded_at TEXT NOT NULL,
         raw_hash TEXT NOT NULL,
         ingested_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS idx_usage_agent_grain_period
         ON usage_observations (agent, grain, period_key)`,
      `CREATE INDEX IF NOT EXISTS idx_usage_agent_model
         ON usage_observations (agent, model)`,
      `CREATE INDEX IF NOT EXISTS idx_usage_project
         ON usage_observations (project_id)`,
      `CREATE INDEX IF NOT EXISTS idx_usage_session
         ON usage_observations (grain, period_key)`,
      `CREATE TABLE IF NOT EXISTS projects (
         project_id TEXT PRIMARY KEY,
         label TEXT NOT NULL,
         basis TEXT NOT NULL,
         first_seen_at TEXT NOT NULL,
         last_seen_at TEXT NOT NULL,
         alias TEXT
       )`,
    ],
  },
  {
    version: 2,
    name: 'project-aware observation identity',
    statements: [
      `UPDATE usage_observations
         SET natural_key = natural_key || '|' || COALESCE(project_id, '*')`,
    ],
  },
  {
    version: 3,
    name: 'account-aware observation identity',
    statements: [
      `UPDATE usage_observations
         SET natural_key = natural_key || '|' || CASE WHEN account_state = 'known' THEN account ELSE '*' END`,
    ],
  },
  {
    version: 4,
    name: 'provider-channel-aware observation identity',
    statements: [
      `UPDATE usage_observations
         SET natural_key = natural_key || '|' ||
           CASE WHEN provider_state = 'known' THEN provider ELSE '*' END || '|' ||
           CASE WHEN channel_state = 'known' THEN channel ELSE '*' END`,
    ],
  },
  {
    version: 5,
    name: 'provider quota and balance snapshots',
    statements: [
      `CREATE TABLE IF NOT EXISTS quota_snapshots (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         natural_key TEXT NOT NULL UNIQUE,
         source_id TEXT NOT NULL,
         collector TEXT NOT NULL,
         provider TEXT,
         provider_state TEXT NOT NULL,
         account TEXT,
         account_state TEXT NOT NULL,
         window_kind TEXT NOT NULL,
         unit TEXT NOT NULL,
         limit_mode TEXT,
         limit_mode_state TEXT NOT NULL,
         role TEXT,
         role_state TEXT NOT NULL,
         allowance INTEGER, allowance_state TEXT NOT NULL,
         consumed INTEGER, consumed_state TEXT NOT NULL,
         remaining INTEGER, remaining_state TEXT NOT NULL,
         window_start TEXT, window_start_state TEXT NOT NULL,
         window_end TEXT, window_end_state TEXT NOT NULL,
         reset_at TEXT, reset_at_state TEXT NOT NULL,
         reset_interval_seconds INTEGER, reset_interval_state TEXT NOT NULL,
         provenance TEXT NOT NULL,
         confidence TEXT NOT NULL,
         observed_at TEXT NOT NULL,
         raw_hash TEXT NOT NULL,
         ingested_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS idx_quota_provider_account
         ON quota_snapshots (provider, account, window_kind)`,
      `CREATE TABLE IF NOT EXISTS balance_snapshots (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         natural_key TEXT NOT NULL UNIQUE,
         source_id TEXT NOT NULL,
         collector TEXT NOT NULL,
         provider TEXT,
         provider_state TEXT NOT NULL,
         account TEXT,
         account_state TEXT NOT NULL,
         balance_kind TEXT NOT NULL,
         balance INTEGER, balance_state TEXT NOT NULL,
         currency TEXT,
         currency_state TEXT NOT NULL,
         provenance TEXT NOT NULL,
         confidence TEXT NOT NULL,
         observed_at TEXT NOT NULL,
         raw_hash TEXT NOT NULL,
         ingested_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS idx_balance_provider_account
         ON balance_snapshots (provider, account, balance_kind)`,
    ],
  },
  {
    version: 6,
    name: 'provider billing records',
    statements: [
      `CREATE TABLE IF NOT EXISTS billing_records (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         natural_key TEXT NOT NULL UNIQUE,
         source_id TEXT NOT NULL,
         collector TEXT NOT NULL,
         provider TEXT NOT NULL,
         account TEXT,
         account_state TEXT NOT NULL,
         period_start TEXT, period_start_state TEXT NOT NULL,
         period_end TEXT, period_end_state TEXT NOT NULL,
         amount INTEGER, amount_state TEXT NOT NULL,
         currency TEXT,
         currency_state TEXT NOT NULL,
         invoice_id TEXT,
         invoice_id_state TEXT NOT NULL,
         invoice_status TEXT,
         invoice_status_state TEXT NOT NULL,
         provenance TEXT NOT NULL,
         confidence TEXT NOT NULL,
         observed_at TEXT NOT NULL,
         raw_hash TEXT NOT NULL,
         ingested_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS idx_billing_provider_account
         ON billing_records (provider, account, invoice_id)`,
    ],
  },
  {
    version: 7,
    name: 'exact decimal billing amounts and generalized billing identity',
    statements: [
      `ALTER TABLE billing_records ADD COLUMN billing_kind TEXT NOT NULL DEFAULT 'invoice'`,
      `ALTER TABLE billing_records ADD COLUMN record_key TEXT`,
      `ALTER TABLE billing_records ADD COLUMN amount_text TEXT`,
      // Backfill the authoritative decimal text from the legacy INTEGER cents
      // losslessly. SQLite CAST(x AS TEXT) renders the exact stored integer.
      `UPDATE billing_records
         SET amount_text = CASE WHEN amount_state = 'known' AND amount IS NOT NULL
                                THEN CAST(amount AS TEXT)
                                ELSE NULL END,
             record_key = 'invoice:' || COALESCE(invoice_id, '*')`,
      // Rewrite the natural key to the generalized identity
      // source|provider|account|billingKind|recordKey so pre-existing xAI
      // invoice rows remain idempotent after the domain change.
      `UPDATE billing_records
         SET natural_key = source_id || '|' || provider || '|' ||
             CASE WHEN account_state = 'known' THEN COALESCE(account, '*') ELSE '*' END || '|' ||
             billing_kind || '|' || COALESCE(record_key, '')`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_natural_identity
         ON billing_records (source_id, provider, account, billing_kind, record_key)`,
    ],
  },
  {
    version: 8,
    name: 'provider organization usage observations',
    statements: [
      `CREATE TABLE IF NOT EXISTS provider_usage_observations (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         natural_key TEXT UNIQUE NOT NULL,
         source_id TEXT NOT NULL,
         collector TEXT NOT NULL,
         provider TEXT NOT NULL,
         account TEXT,
         account_state TEXT NOT NULL,
         usage_kind TEXT NOT NULL,
         period_start TEXT NOT NULL,
         period_end TEXT NOT NULL,
         model TEXT,
         model_state TEXT NOT NULL,
         service_tier TEXT,
         service_tier_state TEXT NOT NULL,
         input_tokens INTEGER, input_state TEXT NOT NULL,
         output_tokens INTEGER, output_state TEXT NOT NULL,
         reasoning_tokens INTEGER, reasoning_state TEXT NOT NULL,
         cache_read_tokens INTEGER, cache_read_state TEXT NOT NULL,
         cache_write_tokens INTEGER, cache_write_state TEXT NOT NULL,
         total_tokens INTEGER, total_state TEXT NOT NULL,
         provider_input_total_tokens INTEGER, provider_input_total_state TEXT NOT NULL,
         model_requests INTEGER, model_requests_state TEXT NOT NULL,
         web_search_requests INTEGER, web_search_requests_state TEXT NOT NULL,
         provenance TEXT NOT NULL,
         confidence TEXT NOT NULL,
         observed_at TEXT NOT NULL,
         raw_hash TEXT NOT NULL,
         ingested_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS idx_provider_usage_provider_period
         ON provider_usage_observations (provider, period_start, period_end)`,
      `CREATE INDEX IF NOT EXISTS idx_provider_usage_provider_model
         ON provider_usage_observations (provider, model)`,
    ],
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;
