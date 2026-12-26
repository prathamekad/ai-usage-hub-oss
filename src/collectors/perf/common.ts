/**
 * Shared helpers and measurement bounds for performance telemetry adapters.
 */

import { createHash } from 'node:crypto';
import { formatDateKey } from '../../domain/grain.ts';

/**
 * Minimum streaming span (ms) required before computing visible tokens/sec so
 * coarse OS timer quantization never creates extreme TPS artifacts.
 */
export const MIN_STREAM_DURATION_MS = 50;

/**
 * Maximum plausible single request/turn latency (10 minutes). Spans longer
 * than this represent laptop sleep, paused tool approvals, or resumed sessions
 * and must not pollute request latency / P95 calculations.
 */
export const MAX_TURN_LATENCY_MS = 600_000;

export const opaqueHash = (value: string, length = 16): string =>
  createHash('sha256').update(value).digest('hex').slice(0, length);

export const watermarkKey = (sourceId: string, filePath: string): string =>
  `${sourceId}:file:${opaqueHash(filePath, 24)}`;

export const formatPerfPeriodKey = (epochMs: number, timeZone?: string): string =>
  formatDateKey(epochMs, timeZone);

export const roundMs = (value: number): number => Math.round(value * 100) / 100;

export const inferPerfProvider = (model: string | null | undefined, hint?: string | null): string | null => {
  const h = (hint ?? '').trim().toLowerCase();
  if (h) {
    if (h.includes('openai') || h === 'chatgpt') return 'openai';
    if (h.includes('anthropic') || h === 'claude') return 'anthropic';
    if (h.includes('google') || h === 'gemini' || h === 'antigravity') return 'google';
    if (h === 'xai' || h.includes('grok')) return 'xai';
    if (h === 'openrouter') return 'openrouter';
    if (h.includes('nous') || h.includes('hermes')) return 'nous';
    return h;
  }
  const m = (model ?? '').trim().toLowerCase();
  if (!m) return null;
  if (m.startsWith('gemini')) return 'google';
  if (m.startsWith('claude')) return 'anthropic';
  if (m.startsWith('gpt-') || /^o[134](-|$)/.test(m)) return 'openai';
  if (m.startsWith('grok')) return 'xai';
  if (m.startsWith('deepseek')) return 'deepseek';
  if (m.includes('/')) {
    const prefix = m.split('/')[0]!;
    if (prefix) return prefix;
  }
  return null;
};

export const finitePositiveMs = (value: number | undefined | null, maxMs = MAX_TURN_LATENCY_MS): number | null => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > maxMs) return null;
  return roundMs(value);
};
