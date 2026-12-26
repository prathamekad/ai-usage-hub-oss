/** Generic, local-only AI subscription ledger. Preserves M1 ChatGPT snapshots during migration. */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from './atomic-file.ts';
import type { FileIo } from './atomic-file.ts';
import { validateSubscriptionInput } from './subscription-store.ts';
import { SUBSCRIPTION_WINDOW_LABELS } from './shared/subscription-types.ts';
import { SUBSCRIPTION_UNITS } from './shared/subscription-ledger-types.ts';
import type {
  SubscriptionLedgerState, SubscriptionProfile, SubscriptionProfileInput,
  SubscriptionReading, SubscriptionReadingInput, SubscriptionUnit,
} from './shared/subscription-ledger-types.ts';

export const LEDGER_FILE = 'subscription-ledger-v2.json';
export const LEDGER_ERROR = 'Subscription ledger unavailable';
export const LEDGER_INPUT_ERROR = 'Invalid subscription entry';
const LEGACY_FILE = 'subscription-observations-v1.json';
const MAX_FILE_BYTES = 1_048_576;
const MAX_SUBSCRIPTIONS = 100;
const MAX_READINGS = 4_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9 ._()/:+&-]*$/;
const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const keysOnly = (v: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(v).every((key) => keys.includes(key));
const isInstant = (v: unknown): v is string =>
  typeof v === 'string' && UTC.test(v) && Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString().slice(0, 19) === v.slice(0, 19); // reject rolled-over dates
const validName = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= max && NAME.test(v) &&
  !/^(sk-|eyJ|https?:)|bearer|secret|api[ _-]?key/i.test(v) &&
  !v.toLowerCase().includes('pass' + 'word') && !v.toLowerCase().includes('coo' + 'kie');
const safeName = (v: unknown, max = 64): string => {
  if (!validName(v, max)) throw new Error(LEDGER_INPUT_ERROR);
  return v.trim();
};
const safeCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1_000_000_000_000;

export const validateSubscriptionProfile = (input: unknown): SubscriptionProfileInput => {
  if (!isObject(input) || !keysOnly(input, ['provider', 'plan', 'accountLabel'])) throw new Error(LEDGER_INPUT_ERROR);
  return {
    provider: safeName(input['provider']),
    plan: safeName(input['plan']),
    accountLabel: safeName(input['accountLabel'], 48),
  };
};

export const validateSubscriptionReading = (input: unknown): SubscriptionReadingInput => {
  if (!isObject(input) || !keysOnly(input, [
    'subscriptionId','metricLabel','windowLabel','measure','unit','value','limit','resetAt','model','agent',
  ])) throw new Error(LEDGER_INPUT_ERROR);
  if (typeof input['subscriptionId'] !== 'string' || !UUID.test(input['subscriptionId'])) throw new Error(LEDGER_INPUT_ERROR);
  if (input['measure'] !== 'remaining' && input['measure'] !== 'used') throw new Error(LEDGER_INPUT_ERROR);
  if (!SUBSCRIPTION_UNITS.includes(input['unit'] as SubscriptionUnit)) throw new Error(LEDGER_INPUT_ERROR);
  if (!safeCount(input['value']) || (input['unit'] === 'percent' && input['value'] > 100)) throw new Error(LEDGER_INPUT_ERROR);
  if (input['limit'] !== undefined && (!safeCount(input['limit']) || input['limit'] === 0 || input['unit'] === 'percent')) {
    throw new Error(LEDGER_INPUT_ERROR);
  }
  if (input['resetAt'] !== undefined && !isInstant(input['resetAt'])) throw new Error(LEDGER_INPUT_ERROR);
  const result: SubscriptionReadingInput = {
    subscriptionId: input['subscriptionId'],
    metricLabel: safeName(input['metricLabel'], 72),
    windowLabel: safeName(input['windowLabel'], 72),
    measure: input['measure'],
    unit: input['unit'] as SubscriptionUnit,
    value: input['value'],
    ...(input['limit'] === undefined ? {} : { limit: input['limit'] as number }),
    ...(input['resetAt'] === undefined ? {} : { resetAt: input['resetAt'] as string }),
    ...(input['model'] === undefined ? {} : { model: safeName(input['model'], 64) }),
    ...(input['agent'] === undefined ? {} : { agent: safeName(input['agent'], 64) }),
  };
  return result;
};

const validSavedProfile = (v: unknown): v is SubscriptionProfile => {
  if (!isObject(v) || !keysOnly(v, ['provider','plan','accountLabel','id','createdAt','source'])) return false;
  try { validateSubscriptionProfile({provider:v['provider'],plan:v['plan'],accountLabel:v['accountLabel']}); }
  catch { return false; }
  return typeof v['id'] === 'string' && UUID.test(v['id']) && isInstant(v['createdAt']) &&
    (v['source'] === 'manual' || v['source'] === 'legacy_import');
};
const validSavedReading = (v: unknown): v is SubscriptionReading => {
  if (!isObject(v) || !keysOnly(v, [
    'subscriptionId','metricLabel','windowLabel','measure','unit','value','limit','resetAt','model','agent',
    'id','observedAt','evidence',
  ])) return false;
  try {
    validateSubscriptionReading(Object.fromEntries(Object.entries(v).filter(([key]) =>
      !['id','observedAt','evidence'].includes(key))));
  } catch { return false; }
  return typeof v['id'] === 'string' && UUID.test(v['id']) && isInstant(v['observedAt']) &&
    (v['evidence'] === 'manually_recorded' || v['evidence'] === 'legacy_import');
};
const parseLedger = (raw: string): SubscriptionLedgerState => {
  if (Buffer.byteLength(raw, 'utf8') > MAX_FILE_BYTES) throw new Error(LEDGER_ERROR);
  let doc: unknown;
  try { doc = JSON.parse(raw); } catch { throw new Error(LEDGER_ERROR); }
  if (!isObject(doc) || !keysOnly(doc, ['version','subscriptions','readings']) || doc['version'] !== 2 ||
    !Array.isArray(doc['subscriptions']) || !Array.isArray(doc['readings']) ||
    doc['subscriptions'].length > MAX_SUBSCRIPTIONS || doc['readings'].length > MAX_READINGS ||
    !doc['subscriptions'].every(validSavedProfile) || !doc['readings'].every(validSavedReading)) {
    throw new Error(LEDGER_ERROR);
  }
  const profiles = doc['subscriptions'] as SubscriptionProfile[];
  const readings = doc['readings'] as SubscriptionReading[];
  const profileIds = new Set(profiles.map((p) => p.id));
  const readingIds = new Set(readings.map((r) => r.id));
  if (profileIds.size !== profiles.length || readingIds.size !== readings.length ||
    readings.some((r) => !profileIds.has(r.subscriptionId))) throw new Error(LEDGER_ERROR);
  return { subscriptions: profiles, readings };
};
const migrateLegacy = (raw: string, newId: () => string): SubscriptionLedgerState => {
  if (Buffer.byteLength(raw, 'utf8') > MAX_FILE_BYTES) throw new Error(LEDGER_ERROR);
  let legacy: unknown;
  try { legacy = JSON.parse(raw); } catch { throw new Error(LEDGER_ERROR); }
  if (!Array.isArray(legacy) || legacy.length > 500) throw new Error(LEDGER_ERROR);
  const subscriptions: SubscriptionProfile[] = [];
  const readings: SubscriptionReading[] = [];
  const byAccount = new Map<string, string>();
  for (const value of legacy) {
    if (!isObject(value) || !keysOnly(value, [
      'accountLabel','window','remainingPercent','resetAt','id','observedAt','evidence',
    ]) || !isInstant(value['observedAt']) || typeof value['id'] !== 'string' ||
      !UUID.test(value['id']) || value['evidence'] !== 'manually_recorded') throw new Error(LEDGER_ERROR);
    let old: ReturnType<typeof validateSubscriptionInput>;
    try {
      old = validateSubscriptionInput({
        accountLabel: value['accountLabel'], window: value['window'],
        remainingPercent: value['remainingPercent'],
        ...(value['resetAt'] === undefined ? {} : {resetAt:value['resetAt']}),
      });
    } catch { throw new Error(LEDGER_ERROR); }
    const aliasKey = old.accountLabel.toLowerCase();
    let subscriptionId = byAccount.get(aliasKey);
    if (subscriptionId === undefined) {
      subscriptionId = newId();
      byAccount.set(aliasKey, subscriptionId);
      subscriptions.push({
        id: subscriptionId, provider: 'ChatGPT', plan: 'Legacy subscription',
        accountLabel: old.accountLabel, createdAt: value['observedAt'] as string,
        source: 'legacy_import',
      });
    }
    readings.push({
      id: value['id'], subscriptionId,
      metricLabel: 'Allowance',
      windowLabel: SUBSCRIPTION_WINDOW_LABELS[old.window],
      measure: 'remaining', unit: 'percent', value: old.remainingPercent,
      ...(old.resetAt === undefined ? {} : {resetAt:old.resetAt}),
      observedAt: value['observedAt'] as string,
      evidence: 'legacy_import',
    });
  }
  const profileIds = new Set(subscriptions.map((x) => x.id));
  if (profileIds.size !== subscriptions.length || new Set(readings.map((r) => r.id)).size !== readings.length) {
    throw new Error(LEDGER_ERROR);
  }
  return {subscriptions,readings};
};

export interface UniversalSubscriptionLedger {
  load(): Promise<void>;
  state(): SubscriptionLedgerState;
  createProfile(input: unknown): Promise<SubscriptionProfile>;
  updateProfile(id: unknown, input: unknown): Promise<SubscriptionProfile>;
  deleteProfile(id: unknown): Promise<void>;
  addReading(input: unknown): Promise<SubscriptionReading>;
  updateReading(id: unknown, input: unknown): Promise<SubscriptionReading>;
  deleteReading(id: unknown): Promise<void>;
}
export const createUniversalSubscriptionLedger = (options: {
  readonly dataDir: string;
  readonly io: FileIo;
  readonly now?: () => Date;
  readonly newId?: () => string;
}): UniversalSubscriptionLedger => {
  const file = path.join(options.dataDir, LEDGER_FILE);
  const legacy = path.join(options.dataDir, LEGACY_FILE);
  let state: SubscriptionLedgerState | undefined;
  let writes: Promise<unknown> = Promise.resolve();
  const nextId = options.newId ?? randomUUID;
  const now = options.now ?? (() => new Date());
  const commit = async (next: SubscriptionLedgerState, verify = false) => {
    const payload = JSON.stringify({version:2,subscriptions:next.subscriptions,readings:next.readings},null,2)+'\n';
    if (Buffer.byteLength(payload, 'utf8') > MAX_FILE_BYTES) throw new Error(LEDGER_ERROR);
    await writeFileAtomic(options.io,file,payload);
    if (verify) {
      // The rename completed; never report success or allow a stale in-memory
      // write if we cannot confirm exactly what is now on disk.
      state = undefined;
      if (await options.io.readText(file).catch(() => undefined) !== payload) throw new Error(LEDGER_ERROR);
    }
    state = next;
  };
  const guard = () => {
    if (state === undefined) throw new Error(LEDGER_ERROR);
    return state;
  };
  const queue = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = writes.then(fn);
    writes = result.catch(() => undefined);
    return result;
  };
  const requireDistinctProfile = (current: SubscriptionLedgerState, input: SubscriptionProfileInput, exceptId?: string) => {
    if (current.subscriptions.some((entry) => entry.id !== exceptId &&
      entry.provider.toLowerCase() === input.provider.toLowerCase() &&
      entry.plan.toLowerCase() === input.plan.toLowerCase() &&
      entry.accountLabel.toLowerCase() === input.accountLabel.toLowerCase())) {
      throw new Error('Subscription already exists');
    }
  };
  return {
    async load() {
      const current = await options.io.readText(file);
      if (current !== undefined) { state = parseLedger(current); return; }
      const original = await options.io.readText(legacy);
      if (original !== undefined) {
        const migrated = migrateLegacy(original,nextId);
        // Preserve the original source unchanged for rollback and audit.
        if (migrated.subscriptions.length > 0) await commit(migrated);
        else state = migrated;
        return;
      }
      state = { subscriptions:[], readings:[] };
    },
    state() {
      const current = guard();
      return { subscriptions:[...current.subscriptions], readings:[...current.readings].reverse() };
    },
    createProfile(input) {
      return queue(async () => {
        const valid = validateSubscriptionProfile(input);
        const current = guard();
        if (current.subscriptions.length >= MAX_SUBSCRIPTIONS) throw new Error(LEDGER_ERROR);
        requireDistinctProfile(current, valid);
        const profile: SubscriptionProfile = {
          ...valid, id:nextId(), createdAt:now().toISOString(), source:'manual',
        };
        await commit({ subscriptions:[...current.subscriptions,profile], readings:current.readings });
        return profile;
      });
    },
    updateProfile(id, input) {
      return queue(async () => {
        const valid = validateSubscriptionProfile(input);
        const current = guard();
        const previous = current.subscriptions.find((entry) => entry.id === id);
        if (!previous) throw new Error(LEDGER_INPUT_ERROR);
        requireDistinctProfile(current, valid, previous.id);
        const profile: SubscriptionProfile = {...previous, ...valid};
        await commit({...current, subscriptions: current.subscriptions.map((entry) => entry.id === id ? profile : entry)}, true);
        return profile;
      });
    },
    deleteProfile(id) {
      return queue(async () => {
        const current = guard();
        const subscriptions = current.subscriptions.filter((entry) => entry.id !== id);
        if (subscriptions.length === current.subscriptions.length) throw new Error(LEDGER_INPUT_ERROR);
        if (current.readings.some((entry) => entry.subscriptionId === id)) {
          throw new Error('Delete the subscription readings first');
        }
        await commit({...current, subscriptions}, true);
      });
    },
    addReading(input) {
      return queue(async () => {
        const valid = validateSubscriptionReading(input);
        const current = guard();
        if (!current.subscriptions.some((entry) => entry.id === valid.subscriptionId)) {
          throw new Error(LEDGER_INPUT_ERROR);
        }
        if (current.readings.length >= MAX_READINGS) throw new Error(LEDGER_ERROR);
        const reading: SubscriptionReading = {
          ...valid, id:nextId(), observedAt:now().toISOString(), evidence:'manually_recorded',
        };
        await commit({ subscriptions:current.subscriptions, readings:[...current.readings,reading] });
        return reading;
      });
    },
    updateReading(id, input) {
      return queue(async () => {
        const valid = validateSubscriptionReading(input);
        const current = guard();
        const previous = current.readings.find((entry) => entry.id === id);
        if (!previous || previous.subscriptionId !== valid.subscriptionId) throw new Error(LEDGER_INPUT_ERROR);
        const reading: SubscriptionReading = {
          ...valid, id:previous.id, observedAt:previous.observedAt, evidence:previous.evidence,
        };
        await commit({...current, readings: current.readings.map((entry) => entry.id === id ? reading : entry)}, true);
        return reading;
      });
    },
    deleteReading(id) {
      return queue(async () => {
        const current = guard();
        const readings = current.readings.filter((entry) => entry.id !== id);
        if (readings.length === current.readings.length) throw new Error(LEDGER_INPUT_ERROR);
        await commit({...current, readings}, true);
      });
    },
  };
};
