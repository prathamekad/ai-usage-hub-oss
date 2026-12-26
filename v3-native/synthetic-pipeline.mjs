/** Consolidated synthetic pipeline.
 * Collectors read only an explicitly authorized synthetic home. Provider
 * network collectors stay unavailable. Publication uses the existing
 * generation store. A sealed fixture replay is not this path.
 */
import {randomUUID} from 'node:crypto';
import {closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, writeFileSync, existsSync} from 'node:fs';
import path from 'node:path';
import {homedir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {CollectorRegistry} from '../src/collectors/registry.ts';
import {HermesStateDbCollector} from '../src/collectors/hermes/collector.ts';
import {unavailableQuotaCollector} from '../src/collectors/unavailable.ts';
import {runCollection} from '../src/application/collect.ts';
import {openDatabase} from '../src/storage/db.ts';
import {loadDashboardSnapshot} from '../src/application/dashboard.ts';
import {openGenerationStore} from './generation-store.mjs';
import {createApiAccountStore} from '../src/desktop/api-accounts.ts';
import {nodeFileIo} from '../src/desktop/atomic-file.ts';
import {createUniversalSubscriptionLedger} from '../src/desktop/subscription-ledger.ts';
import {quotaAvailability, subscriptionRoi} from '../src/desktop/shared/overview-subscription-kpis.ts';
import {computeQuotaForecast} from '../src/desktop/shared/quota-display.ts';
import {validateCustomRange} from '../src/desktop/shared/ranges.ts';

export const SETTINGS_FILE = 'operational-settings-v1.json';
export const AUTH_MARKER = 'synthetic-authorization.json';
export const INTERVALS = [5, 15, 30, 60];
const ZONE = 'Asia/Kolkata';
const DEFAULT_RANGE = {from: '2026-12-06', to: '2026-12-06'};
const RECORD_BYTES = 4096;
const exactKeys = (value, keys) => value !== null && typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length &&
  keys.every(key=>Object.hasOwn(value,key));
function readSmallRecord(file) {
  const fd=openSync(file,'r');
  try {
    const meta=fstatSync(fd);
    if(!meta.isFile()||meta.size>RECORD_BYTES)throw Error('Synthetic metadata refused');
    const bytes=Buffer.alloc(RECORD_BYTES+1);
    let used=0;
    while(used<bytes.length){
      const n=readSync(fd,bytes,used,bytes.length-used,null);
      if(n===0)break;
      used+=n;
    }
    if(used>RECORD_BYTES)throw Error('Synthetic metadata refused');
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used)));
  } finally {closeSync(fd);}
}

const samePath = (left, right) => path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
export function assertAuthorizedHome(home) {
  if (typeof home !== 'string' || home.length === 0) throw new Error('synthetic home required');
  const root = path.resolve(home);
  if (samePath(root, homedir())) throw new Error('real home refused');
  const local = process.env.LOCALAPPDATA;
  const realHermes = local ? path.resolve(local, 'hermes') : null;
  const dotHermes = path.resolve(homedir(), '.hermes');
  const under = (parent) => parent && (samePath(root, parent) || root.toLowerCase().startsWith(parent.toLowerCase() + path.sep));
  if (under(realHermes) || under(dotHermes)) throw new Error('real hermes home refused');
  const marker = path.join(root, AUTH_MARKER);
  if (!existsSync(marker)) throw new Error('synthetic home is not authorized');
  const parsed = readSmallRecord(marker);
  if (!exactKeys(parsed,['version','purpose']) || parsed.version !== 1 || parsed.purpose !== 'authorized-synthetic-home') throw new Error('synthetic home is not authorized');
  return root;
}

export function readSettings(home) {
  const root = assertAuthorizedHome(home);
  const file = path.join(root, SETTINGS_FILE);
  if (!existsSync(file)) return {version: 1, refreshIntervalMinutes: 5, runInBackground: true};
  const parsed = readSmallRecord(file);
  if (!exactKeys(parsed,['version','refreshIntervalMinutes','runInBackground']) || parsed.version !== 1 || !INTERVALS.includes(parsed.refreshIntervalMinutes) || typeof parsed.runInBackground !== 'boolean') {
    throw new Error('invalid operational settings');
  }
  return parsed;
}
export function writeSettings(home, settings) {
  const root = assertAuthorizedHome(home);
  if (!INTERVALS.includes(settings.refreshIntervalMinutes) || typeof settings.runInBackground !== 'boolean') {
    throw new Error('invalid operational settings');
  }
  const file = path.join(root, SETTINGS_FILE);
  const tmp = `${file}.in-progress-${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify({version: 1, refreshIntervalMinutes: settings.refreshIntervalMinutes, runInBackground: settings.runInBackground}),{flag:'wx'});
  renameSync(tmp, file);
  return readSettings(root);
}

const unavailable = (id, description) => ({
  kind: 'history', id, description, version: '0.0.0',
  collect: async () => ({status: 'unavailable', data: [], diagnostics: [{level: 'info', code: 'live_collection_unavailable', message: description}]}),
});

function registry(root,pinnedFixtureSeed) {
  const seed=path.join(root,'.hermes','state.db');
  // Admitted native fixtures contain precisely this host-copied database.
  // Never discover ambient profiles or read a different SQLite input here.
  const constrained=pinnedFixtureSeed===true ? {fileExists:file=>file===seed&&existsSync(seed),listDirectories:()=>[]} : {};
  return new CollectorRegistry({
    history: [
      new HermesStateDbCollector({discovery: {env: {}, platform: 'win32', ...constrained}}),
      unavailable('openai-usage', 'Official admin usage is unavailable without a native vault'),
      unavailable('anthropic-usage', 'Official admin usage is unavailable without a native vault'),
    ],
    quota: [unavailableQuotaCollector('provider-quota', 'Provider quota collection is unavailable offline')],
  });
}

export function createPipeline(home, options = {}) {
  const root = assertAuthorizedHome(home);
  const dbFile = path.join(root, 'usage.db');
  mkdirSync(root, {recursive: true});
  let uncertain = false;
  let running = null;
  let seq = 0;
  let disconnectEpoch = 0;
  const accounts = createApiAccountStore({dataDir: root, io: nodeFileIo, now: () => (options.now?.() ?? new Date()).toISOString()});
  const ledger = createUniversalSubscriptionLedger({dataDir: root, io: nodeFileIo, now: options.now ?? (() => new Date())});
  async function publish(dto, expected, intent) {
    if (options.publishOutcome === 'indeterminate') {
      uncertain = true;
      return {status: 'indeterminate'};
    }
    const handle = openDatabase({file: dbFile});
    try {
      const store = openGenerationStore(handle.db);
      const head = store.head();
      if ((head?.generation ?? 0) !== expected) throw new Error('generation conflict');
      const published = store.publish(expected, dto, intent);
      return {status: 'published', generation: published.generation, pages: published.sections.reduce((n, s) => n + s.pageCount, 0)};
    } finally {
      handle.close();
    }
  }
  async function collect(signal) {
    const handle = openDatabase({file: dbFile});
    try {
      const result = await runCollection({
        db: handle.db,
        registry: registry(root,options.pinnedFixtureSeed),
        context: {home: root, timeZone: ZONE, offline: true},
        now: options.now ?? (() => new Date()),
      });
      if (signal.aborted) return {status: 'cancelled', report: result.report};
      const range = options.range ?? DEFAULT_RANGE;
      const checked = validateCustomRange(range.from, range.to);
      if (!checked.ok) throw new Error('invalid range');
      const snapshot = loadDashboardSnapshot(handle.db, checked.range, {now: options.now ?? (() => new Date()), timeZone: ZONE});
      return {status: 'collected', report: result.report, snapshot};
    } finally {
      handle.close();
    }
  }
  function useStore(body) {
    const handle=openDatabase({file:dbFile});
    try {return body(openGenerationStore(handle.db));} finally {handle.close();}
  }
  return {
    accounts,
    ledger,
    authentication: {
      officialAdminKey: 'unavailable',
      oauth: 'unavailable',
      browserLogin: 'unavailable',
      deviceCode: 'unavailable',
    },
    settings: () => readSettings(root),
    setSettings: (settings) => writeSettings(root, settings),
    beginIntent: (base,range,intent) => useStore(store=>store.beginIntent(base,range,intent)),
    resolveIntent: (base,range,intent) => useStore(store=>store.resolveIntent(base,range,intent)),
    async request(trigger = 'manual', expectedGeneration, intent) {
      if (uncertain) return {status: 'unavailable', reason: 'indeterminate commit'};
      if (running) return {status: 'join', id: running.id};
      let before;
      if (expectedGeneration !== undefined) {
        const handle = openDatabase({file: dbFile});
        try { before = openGenerationStore(handle.db).head()?.generation ?? 0; }
        finally { handle.close(); }
        if (before !== expectedGeneration) return {status: 'conflict'};
      }
      const settings = readSettings(root);
      if (trigger === 'timer' && !settings.runInBackground) return {status: 'disabled'};
      const id = ++seq;
      const startedEpoch = disconnectEpoch;
      const signal = new AbortController();
      const job = (async () => {
        const collected = await collect(signal.signal);
        if (signal.signal.aborted || startedEpoch !== disconnectEpoch || collected.status === 'cancelled') return {status: 'cancelled', id};
        const handle = openDatabase({file: dbFile});
        let expected = 0;
        try { expected = openGenerationStore(handle.db).head()?.generation ?? 0; }
        finally { handle.close(); }
        if (before !== undefined && expected !== before) return {status: 'conflict', id};
        const published = await publish(collected.snapshot, expected, intent);
        return {...published, id, report: collected.report, snapshot: collected.snapshot};
      })();
      running = {id, signal, job};
      try { return await job; }
      finally { if (running?.id === id) running = null; }
    },
    async disconnect(accountId) {
      disconnectEpoch += 1;
      if (running) running.signal.abort();
      await accounts.load();
      const profile = await accounts.setEnabled(accountId, false);
      return {profile, outstanding: 'cancelled'};
    },
    async subscriptionView(now = Date.now()) {
      await ledger.load();
      const state = ledger.state();
      const profiles = state.subscriptions.map(profile => ({profile, allReadings: state.readings.filter(r => r.subscriptionId === profile.id)}));
      const availability = quotaAvailability([], profiles, 80, now);
      const roi = subscriptionRoi(state.subscriptions, state.readings, options.range ?? DEFAULT_RANGE, {rate: null}, false);
      const forecasts = state.subscriptions.map(profile => {
        const mine = state.readings.filter(r => r.subscriptionId === profile.id && r.unit === 'requests').sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
        const target = mine[mine.length - 1];
        return {account: profile.accountLabel, forecast: target ? computeQuotaForecast(mine, target, now) : null};
      });
      return {availability, roi, forecasts};
    },
    readPage(generation, section, page) {
      const handle = openDatabase({file: dbFile});
      try { return openGenerationStore(handle.db).readPage(generation, section, page); }
      finally { handle.close(); }
    },
    generationHead() {
      const handle = openDatabase({file: dbFile});
      try { return openGenerationStore(handle.db).head(); }
      finally { handle.close(); }
    },
    cancel() {
      if (running) running.signal.abort();
      return {status: running ? 'cancel-requested' : 'idle', uncertain};
    },
  };
}

export function plantHermesSessions(home, sessions) {
  const root = assertAuthorizedHome(home);
  const dir = path.join(root, '.hermes');
  mkdirSync(dir, {recursive: true});
  const db = new DatabaseSync(path.join(dir, 'state.db'));
  db.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, model TEXT, started_at REAL NOT NULL, ended_at REAL,
    message_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
    cache_write_tokens INTEGER, reasoning_tokens INTEGER, billing_provider TEXT, profile_name TEXT
  )`);
  const insert = db.prepare('INSERT INTO sessions (id,source,model,started_at,ended_at,message_count,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,billing_provider,profile_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (const row of sessions) insert.run(row.id, 'hermes', row.model ?? 'synthetic-model', row.started_at, row.started_at + 60, 1, row.input ?? 10, row.output ?? 4, 0, 0, 0, 'synthetic', 'main');
  db.exec('COMMIT');
  db.close();
}
