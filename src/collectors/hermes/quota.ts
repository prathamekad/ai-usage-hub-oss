/**
 * Hermes subscription & credential pool status collector (read-only).
 *
 * Invokes `hermes auth list` via `runCommand` (never reads auth.json, tokens,
 * refresh tokens, or .env; never initiates model requests or changes routing).
 * Distinguishes active/standby accounts, exhausted cooldowns, rate-limit
 * backoffs, and auth failures without fabricating numeric quota percentages or
 * presenting retry timers as confirmed provider quota resets.
 */

import { known, notProvided, unknown } from '../../domain/availability.ts';
import { hashQuotaSnapshot } from '../../domain/records.ts';
import type { QuotaSnapshot } from '../../domain/records.ts';
import { runCommandDefault } from '../ccusage/invoke.ts';
import { collectResult, diagnostic } from '../types.ts';
import type { CollectorContext, QuotaCollector } from '../types.ts';

const SOURCE = 'hermes-auth-pool';

const mapProvider = (raw: string): string => {
  const lower = raw.toLowerCase();
  if (lower.startsWith('openai')) return 'openai';
  if (lower.startsWith('xai')) return 'xai';
  if (lower.startsWith('anthropic') || lower.startsWith('claude')) return 'anthropic';
  if (lower.startsWith('google') || lower.startsWith('gemini') || lower.startsWith('antigravity')) return 'google';
  if (lower.startsWith('deepseek')) return 'deepseek';
  if (lower.startsWith('nous')) return 'nous';
  return lower;
};

const parseDurationSeconds = (text: string): number | undefined => {
  const match = text.match(/\((\d+h)?\s*(\d+m)?\s*(\d+s)?\s+left\)/i);
  if (!match) return undefined;
  const h = match[1] ? Number.parseInt(match[1], 10) : 0;
  const m = match[2] ? Number.parseInt(match[2], 10) : 0;
  const s = match[3] ? Number.parseInt(match[3], 10) : 0;
  const total = h * 3600 + m * 60 + s;
  return Number.isSafeInteger(total) && total >= 0 ? total : undefined;
};

export interface ParsedHermesPoolEntry {
  readonly rawProvider: string;
  readonly provider: string;
  readonly alias: string;
  readonly id: string;
  readonly priority: number | undefined;
  readonly active: boolean;
  readonly statusKind: 'active' | 'standby' | 'exhausted' | 'rate_limited' | 'auth_invalid' | 'disabled';
  readonly cooldownSeconds: number | undefined;
}

export const parseHermesAuthListOutput = (stdout: string): ParsedHermesPoolEntry[] => {
  const entries: ParsedHermesPoolEntry[] = [];
  let currentProvider: string | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const header = line.match(/^([a-zA-Z0-9._-]+)\s+\(\d+\s+credentials?\):$/i);
    if (header) {
      currentProvider = header[1]!;
      continue;
    }
    if (!currentProvider || !line.startsWith('#')) continue;
    // Example: #2  example-account      oauth   id=e4c9d3 priority=1 device_code exhausted (30m 30s left)
    const rowMatch = line.match(/^#\d+\s+(\S+)\s+\S+\s+id=([a-zA-Z0-9._-]+)(.*)$/);
    if (!rowMatch) continue;
    const alias = rowMatch[1]!;
    const id = rowMatch[2]!;
    const rest = rowMatch[3] ?? '';
    const active = rest.includes('←');
    const prioMatch = rest.match(/priority=(\d+)/);
    const priority = prioMatch ? Number.parseInt(prioMatch[1]!, 10) : undefined;
    const cooldownSeconds = parseDurationSeconds(rest);
    const lowerRest = rest.toLowerCase();

    let statusKind: ParsedHermesPoolEntry['statusKind'] = active ? 'active' : 'standby';
    if (/\b(dead|expired|invalid|unauthorized|revoked)\b/.test(lowerRest)) {
      statusKind = 'auth_invalid';
    } else if (/\bdisabled\b/.test(lowerRest)) {
      statusKind = 'disabled';
    } else if (/\bexhausted\b/.test(lowerRest)) {
      statusKind = 'exhausted';
    } else if (/\brate-?limited\b|\b429\b|\busage_limit_reached\b/.test(lowerRest)) {
      statusKind = 'rate_limited';
    }

    entries.push({
      rawProvider: currentProvider,
      provider: mapProvider(currentProvider),
      alias,
      id,
      priority,
      active,
      statusKind,
      cooldownSeconds,
    });
  }
  return entries;
};

export const hermesEntriesToQuotaSnapshots = (
  entries: readonly ParsedHermesPoolEntry[],
  observedAt: string,
): QuotaSnapshot[] => {
  return entries.map((entry) => {
    const limitMode =
      entry.statusKind === 'active' || entry.statusKind === 'standby' ? 'available' : entry.statusKind;
    const role =
      entry.statusKind === 'exhausted'
        ? 'exhausted_cooldown'
        : entry.statusKind === 'rate_limited'
          ? 'rate_limited_backoff'
          : entry.statusKind;

    const snapshot: Omit<QuotaSnapshot, 'rawHash'> = {
      sourceId: SOURCE,
      collectorId: SOURCE,
      provider: known(entry.provider),
      account: known(`${entry.alias} (${entry.rawProvider}:${entry.id})`),
      windowKind: `${entry.rawProvider}:pool-status`,
      unit: 'percent',
      limitMode: known(limitMode),
      role: known(role),
      // Hermes CLI does not expose numeric quota percentages; keep Unavailable rather than fabricating.
      allowance: unknown<number>(),
      consumed: unknown<number>(),
      remaining: unknown<number>(),
      windowStart: notProvided<string>(),
      windowEnd: notProvided<string>(),
      // Retry/cooldown timers are NOT confirmed provider quota resets.
      resetAt: notProvided<string>(),
      resetIntervalSeconds:
        entry.cooldownSeconds !== undefined ? known(entry.cooldownSeconds) : notProvided<number>(),
      provenance: 'exact_local',
      confidence: 'medium',
      observedAt,
    };
    return { ...snapshot, rawHash: hashQuotaSnapshot(snapshot) };
  });
};

export class HermesAuthPoolQuotaCollector implements QuotaCollector {
  readonly kind = 'quota' as const;
  readonly id = SOURCE;
  readonly version = '1.0.0';
  readonly description =
    'Read-only Hermes credential pool status via `hermes auth list`; tracks account states and cooldowns without fabricating percentages.';

  async collect(context: CollectorContext) {
    const run = context.runCommand ?? runCommandDefault;
    let outcome;
    try {
      outcome = await run('hermes', ['auth', 'list'], { timeoutMs: 10_000 });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return collectResult<QuotaSnapshot>('unavailable', [], [
        diagnostic('info', 'hermes_auth_pool_unavailable', `Hermes CLI unavailable: ${msg}`),
      ]);
    }

    if (outcome.errorCode === 'ENOENT') {
      return collectResult<QuotaSnapshot>('unavailable', [], [
        diagnostic('info', 'hermes_cli_not_found', 'Hermes CLI executable not found on PATH.'),
      ]);
    }
    if (outcome.timedOut || outcome.exitCode !== 0) {
      return collectResult<QuotaSnapshot>('error', [], [
        diagnostic(
          'warn',
          'hermes_auth_list_failed',
          `Hermes auth list failed (exit=${outcome.exitCode ?? 'null'}, timedOut=${Boolean(outcome.timedOut)}).`,
        ),
      ]);
    }

    const entries = parseHermesAuthListOutput(outcome.stdout);
    if (entries.length === 0) {
      return collectResult<QuotaSnapshot>('empty', [], [
        diagnostic('info', 'hermes_auth_pool_empty', 'No pooled Hermes credentials reported.'),
      ]);
    }

    const observedAt = new Date().toISOString();
    const snapshots = hermesEntriesToQuotaSnapshots(entries, observedAt);
    const limited = entries.filter((e) => e.statusKind === 'exhausted' || e.statusKind === 'rate_limited').length;
    const authErrors = entries.filter((e) => e.statusKind === 'auth_invalid').length;

    return collectResult<QuotaSnapshot>('ok', snapshots, [
      diagnostic(
        'info',
        'hermes_auth_pool_read',
        `Observed ${snapshots.length} Hermes pooled account(s) (${limited} rate-limited/exhausted, ${authErrors} auth-invalid); numeric quota % unavailable from CLI.`,
      ),
    ]);
  }
}
