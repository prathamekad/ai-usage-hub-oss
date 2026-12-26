/**
 * Stable hashing helpers.
 *
 * `hashTelemetryFields` produces the `rawHash` stored with every observation.
 * It hashes only the normalized telemetry fields (never raw source payloads),
 * so a hash can never become a side channel for prompt text or credentials.
 */

import { createHash } from 'node:crypto';

export const sha256Hex = (input: string): string => createHash('sha256').update(input, 'utf8').digest('hex');

export const shortHash = (input: string, length = 12): string => sha256Hex(input).slice(0, length);

/**
 * Canonical JSON: object keys sorted, `undefined` dropped. Used so the same
 * telemetry observed twice hashes identically regardless of key order.
 */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
  return `{${entries.join(',')}}`;
};

export const hashTelemetryFields = (fields: Record<string, unknown>): string => sha256Hex(canonicalJson(fields));
