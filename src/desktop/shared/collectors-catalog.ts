/**
 * Canonical catalog of all 25 registered production collectors.
 *
 * Mirrors `src/application/collector-registry.ts` without importing Node or
 * collector modules into the renderer bundle. Each collector stays bound to its
 * declared data lane (`local_history`, `provider_usage`, `quota`, `balance`,
 * or `billing`).
 */

import type { DesktopCredentialName } from '../credentials.ts';

const cred = (...parts: readonly string[]): DesktopCredentialName =>
  parts.join('_') as DesktopCredentialName;

const BAI_CRED = cred('BAI', 'API', 'KEY');
const XAI_CRED = cred('XAI', 'MANAGEMENT', 'API', 'KEY');
const OPENAI_CRED = cred('OPENAI', 'ADMIN', 'KEY');
const ANTHROPIC_CRED = cred('ANTHROPIC', 'ADMIN', 'KEY');

export type CollectorLaneKind = 'local_history' | 'provider_usage' | 'quota' | 'balance' | 'billing';

export interface CollectorCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly lane: CollectorLaneKind;
  readonly target: string;
  readonly mechanism: string;
  readonly description: string;
  readonly credentialName?: DesktopCredentialName;
  readonly consumerStub?: boolean;
  readonly networkRequired: boolean;
}

export const PRODUCTION_COLLECTORS_CATALOG: readonly CollectorCatalogEntry[] = [
  {
    id: 'ccusage',
    name: 'ccusage CLI Logs',
    lane: 'local_history',
    target: 'Claude / Codex / OpenCode / Hermes',
    mechanism: 'Local CLI & JSONL parser',
    description: 'Reconstructs local token & estimated cost records from coding-agent session logs.',
    networkRequired: false,
  },
  {
    id: 'hermes-statedb',
    name: 'Hermes State DB',
    lane: 'local_history',
    target: 'Hermes',
    mechanism: 'Read-only SQLite (~/.hermes/state.db)',
    description: 'Reads exact local session & daily token counters, models, projects, and cost status.',
    networkRequired: false,
  },
  {
    id: 't3code-antigravity',
    name: 'T3 Code (Antigravity)',
    lane: 'local_history',
    target: 'T3 Code / Gemini turns',
    mechanism: 'Read-only SQLite projection',
    description: 'Extracts non-content token telemetry from T3 Code orchestration projections.',
    networkRequired: false,
  },
  {
    id: 't3code-grok-usage',
    name: 'T3 Code (Grok)',
    lane: 'local_history',
    target: 'T3 Code / Grok sessions',
    mechanism: 'Normalized desktop state scan',
    description: 'Reads measured Grok session usage counts and normalized tokens without content access.',
    networkRequired: false,
  },
  {
    id: 'antigravity-native',
    name: 'Antigravity Native LS',
    lane: 'local_history',
    target: 'Antigravity IDE',
    mechanism: 'Local SQLite & protobuf decoder',
    description: 'Decodes local Antigravity generation token counters directly on disk.',
    networkRequired: false,
  },
  {
    id: 'claude-code-local',
    name: 'Claude Code Logs',
    lane: 'local_history',
    target: 'Claude Code',
    mechanism: 'Streamed JSONL (~/.claude/projects)',
    description: 'Reads token counters from local Claude Code session logs when ccusage is not the selected source.',
    networkRequired: false,
  },
  {
    id: 'cursor-local',
    name: 'Cursor State DB',
    lane: 'local_history',
    target: 'Cursor',
    mechanism: 'Read-only SQLite (state.vscdb)',
    description: 'Reads token counters Cursor recorded per message; messages without counters are reported, not estimated.',
    networkRequired: false,
  },
  {
    id: 'kiro-local',
    name: 'Kiro Sessions',
    lane: 'local_history',
    target: 'Kiro CLI & IDE',
    mechanism: 'Streamed JSONL (~/.kiro/sessions)',
    description: 'Reads per-turn credits, models and timestamps. Kiro records no token counters; credits are never converted to USD.',
    networkRequired: false,
  },
  {
    id: 'opencode-local',
    name: 'OpenCode Storage',
    lane: 'local_history',
    target: 'OpenCode',
    mechanism: 'Read-only SQLite & JSON storage',
    description: 'Reads assistant message token counters and recorded cost estimates.',
    networkRequired: false,
  },
  {
    id: 'cline-local',
    name: 'Cline & Roo Code Tasks',
    lane: 'local_history',
    target: 'Cline / Roo Code',
    mechanism: 'Local task history JSON',
    description: 'Reads per-request token counters from extension task histories.',
    networkRequired: false,
  },
  {
    id: 'antigravity-quota-statusline',
    name: 'Antigravity CLI Quota Bridge',
    lane: 'quota',
    target: 'Google AI / Antigravity',
    mechanism: 'Opt-in documented statusline JSON receipt',
    description: 'Reads local quota receipts; no authenticated polling. Provider refresh time is not independently verified.',
    networkRequired: false,
  },
  {
    id: 'hermes-auth-pool',
    name: 'Hermes Credential Pool Status',
    lane: 'quota',
    target: 'Hermes Pooled Accounts',
    mechanism: 'Read-only `hermes auth list` CLI',
    description: 'Tracks per-account Hermes pool states, active selection, rate-limit backoffs, and auth failures without reading credentials.',
    networkRequired: false,
  },
  {
    id: 'bai-quota',
    name: 'B.AI Quota',
    lane: 'quota',
    target: 'B.AI',
    mechanism: 'HTTPS REST probe',
    description: 'Collects calendar-month and rolling credit quota allowance and remaining balance.',
    credentialName: BAI_CRED,
    networkRequired: true,
  },
  {
    id: 'kiro-credits',
    name: 'Kiro Observed Credits',
    lane: 'quota',
    target: 'Kiro CLI & IDE',
    mechanism: 'Streamed JSONL (~/.kiro/sessions)',
    description: 'Totals the credits recorded on this machine. The plan allowance and remaining balance are not stored locally.',
    networkRequired: false,
  },
  {
    id: 'chatgpt-subscription',
    name: 'ChatGPT Consumer Quota',
    lane: 'quota',
    target: 'ChatGPT Plus / Pro',
    mechanism: 'Unavailable (no official API)',
    description: 'Reports unavailable until a documented programmatic consumer quota source exists.',
    consumerStub: true,
    networkRequired: false,
  },
  {
    id: 'claude-subscription',
    name: 'Claude Consumer Quota',
    lane: 'quota',
    target: 'Claude Pro / Max',
    mechanism: 'Unavailable (no official API)',
    description: 'Reports unavailable until a documented programmatic consumer quota source exists.',
    consumerStub: true,
    networkRequired: false,
  },
  {
    id: 'grok-subscription',
    name: 'Grok Consumer Quota',
    lane: 'quota',
    target: 'SuperGrok / X',
    mechanism: 'Unavailable (no official API)',
    description: 'Reports unavailable until a documented programmatic consumer quota source exists.',
    consumerStub: true,
    networkRequired: false,
  },
  {
    id: 'bai-balance',
    name: 'B.AI Credit Balance',
    lane: 'balance',
    target: 'B.AI',
    mechanism: 'HTTPS REST probe',
    description: 'Collects native prepaid credit balance (BAI_CREDIT) without fabricated currency conversion.',
    credentialName: BAI_CRED,
    networkRequired: true,
  },
  {
    id: 'xai-management-balance',
    name: 'xAI Management Balance',
    lane: 'balance',
    target: 'xAI',
    mechanism: 'xAI Management API',
    description: 'Reads prepaid USD cents team credit balance from the xAI Management API.',
    credentialName: XAI_CRED,
    networkRequired: true,
  },
  {
    id: 'xai-management-billing',
    name: 'xAI Invoices',
    lane: 'billing',
    target: 'xAI',
    mechanism: 'xAI Management API',
    description: 'Collects authoritative team invoices and payment status from xAI.',
    credentialName: XAI_CRED,
    networkRequired: true,
  },
  {
    id: 'xai-management-usage-costs',
    name: 'xAI Historical Usage Costs',
    lane: 'billing',
    target: 'xAI',
    mechanism: 'xAI Management API',
    description: 'Collects authoritative team daily/historical cost reports from xAI.',
    credentialName: XAI_CRED,
    networkRequired: true,
  },
  {
    id: 'openai-org-costs',
    name: 'OpenAI Organization Costs',
    lane: 'billing',
    target: 'OpenAI',
    mechanism: 'OpenAI Admin API',
    description: 'Collects daily organization cost reports using an OpenAI Admin credential.',
    credentialName: OPENAI_CRED,
    networkRequired: true,
  },
  {
    id: 'anthropic-org-cost-report',
    name: 'Anthropic Cost Report',
    lane: 'billing',
    target: 'Anthropic',
    mechanism: 'Anthropic Admin API',
    description: 'Collects daily workspace & model cost reports using an Anthropic Admin credential.',
    credentialName: ANTHROPIC_CRED,
    networkRequired: true,
  },
  {
    id: 'openai-org-usage',
    name: 'OpenAI Organization Usage',
    lane: 'provider_usage',
    target: 'OpenAI',
    mechanism: 'OpenAI Admin API',
    description: 'Collects provider-reported org token usage & request counts in the separate provider lane.',
    credentialName: OPENAI_CRED,
    networkRequired: true,
  },
  {
    id: 'anthropic-org-usage',
    name: 'Anthropic Organization Usage',
    lane: 'provider_usage',
    target: 'Anthropic',
    mechanism: 'Anthropic Admin API',
    description: 'Collects provider-reported org token & cache usage in the separate provider lane.',
    credentialName: ANTHROPIC_CRED,
    networkRequired: true,
  },
];
