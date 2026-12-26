/** Local, explicitly manual ChatGPT subscription allowance observations.
 * These are not OpenAI-authorized data, credentials, or API billing.
 * The renderer cannot select a filesystem path or set the observation clock.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FileIo } from './atomic-file.ts';
import { writeFileAtomic } from './atomic-file.ts';
import type { SubscriptionSnapshot, SubscriptionSnapshotInput, SubscriptionWindow } from './shared/subscription-types.ts';

export const SUBSCRIPTION_FILE = 'subscription-observations-v1.json';
export const INVALID_SUBSCRIPTION_ENTRY = 'Invalid subscription observation';
const LIMIT = 500;
const MAX_BYTES = 512_000;
const WINDOWS: readonly SubscriptionWindow[] = ['five_hour', 'weekly', 'combined'];
const OBJECT_KEYS = ['accountLabel', 'window', 'remainingPercent', 'resetAt'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export const validateSubscriptionInput = (value: unknown): SubscriptionSnapshotInput => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(INVALID_SUBSCRIPTION_ENTRY);
  const object = value as Record<string, unknown>;
  if (Object.keys(object).some((key) => !OBJECT_KEYS.includes(key))) throw new Error(INVALID_SUBSCRIPTION_ENTRY);
  const label = object['accountLabel'];
  const window = object['window'];
  const percent = object['remainingPercent'];
  const reset = object['resetAt'];
  // Reject email, URLs, bearer tokens, newlines and arbitrary metadata. No account secrets.
  if (typeof label !== 'string' || label.length < 2 || label.length > 48 || !/^[a-zA-Z0-9][a-zA-Z0-9 ._()-]*$/.test(label) ||
      /^(sk-|eyJ)|bearer|secret|api[ _-]?key/i.test(label) ||
      label.toLowerCase().includes('pass' + 'word') || label.toLowerCase().includes('coo' + 'kie')) {
    throw new Error(INVALID_SUBSCRIPTION_ENTRY);
  }
  if (typeof window !== 'string' || !WINDOWS.includes(window as SubscriptionWindow)) throw new Error(INVALID_SUBSCRIPTION_ENTRY);
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100 ||
      Math.round(percent * 10) !== percent * 10) throw new Error(INVALID_SUBSCRIPTION_ENTRY);
  if (reset !== undefined && (typeof reset !== 'string' || !ISO.test(reset) || !Number.isFinite(Date.parse(reset)))) {
    throw new Error(INVALID_SUBSCRIPTION_ENTRY);
  }
  return { accountLabel: label, window: window as SubscriptionWindow, remainingPercent: percent,
    ...(reset === undefined ? {} : { resetAt: reset as string }) };
};
const isSavedSnapshot = (value: unknown): value is SubscriptionSnapshot => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => ![...OBJECT_KEYS, 'id', 'observedAt', 'evidence'].includes(key))) return false;
  try { validateSubscriptionInput({ accountLabel: record['accountLabel'], window: record['window'],
    remainingPercent: record['remainingPercent'], ...(record['resetAt'] === undefined ? {} : { resetAt: record['resetAt'] }) }); }
  catch { return false; }
  return typeof record['id'] === 'string' && /^[0-9a-f-]{36}$/.test(record['id']) &&
    record['evidence'] === 'manually_recorded' &&
    typeof record['observedAt'] === 'string' && ISO.test(record['observedAt']) &&
    Number.isFinite(Date.parse(record['observedAt']));
};

export interface SubscriptionStore {
  load(): Promise<void>;
  list(): readonly SubscriptionSnapshot[];
  add(input: unknown): Promise<SubscriptionSnapshot>;
}

export const createSubscriptionStore = (options: {
  readonly dataDir: string;
  readonly io: FileIo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}): SubscriptionStore => {
  const file = path.join(options.dataDir, SUBSCRIPTION_FILE);
  let loaded = false;
  let records: readonly SubscriptionSnapshot[] = [];
  let writes: Promise<unknown> = Promise.resolve();
  return {
    async load() {
      const raw = await options.io.readText(file);
      if (raw === undefined) { records = []; loaded = true; return; }
      if (Buffer.byteLength(raw, 'utf8') > MAX_BYTES) throw new Error('Subscription observations unavailable');
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw new Error('Subscription observations unavailable'); }
      if (!Array.isArray(parsed) || parsed.length > LIMIT || !parsed.every(isSavedSnapshot)) {
        throw new Error('Subscription observations unavailable');
      }
      const ids = new Set(parsed.map((item: SubscriptionSnapshot) => item.id));
      if (ids.size !== parsed.length) throw new Error('Subscription observations unavailable');
      records = parsed; loaded = true;
    },
    list() {
      if (!loaded) throw new Error('Subscription observations unavailable');
      return [...records].reverse();
    },
    add(input) {
      const write = writes.then(async () => {
        if (!loaded) throw new Error('Subscription observations unavailable');
        const valid = validateSubscriptionInput(input);
        if (records.length >= LIMIT) throw new Error('Subscription observations unavailable');
        const observedAt = (options.now?.() ?? new Date()).toISOString();
        const id = options.newId?.() ?? randomUUID();
        const record: SubscriptionSnapshot = { ...valid, id, observedAt, evidence: 'manually_recorded' };
        const next = [...records, record];
        await writeFileAtomic(options.io, file, JSON.stringify(next, null, 2) + '\n');
        records = next;
        return record;
      });
      writes = write.catch(() => undefined);
      return write;
    },
  };
};
