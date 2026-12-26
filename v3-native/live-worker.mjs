// Separate live-only process entry; its data directory is owned by the native host.
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {readdirSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import {nodeFileIo, writeFileAtomic} from '../src/desktop/atomic-file.ts';
import {createDesktopSettingsStore} from '../src/desktop/settings-store.ts';
import {createExchangeRateService, EXCHANGE_RATE_SOURCE_LABEL} from '../src/desktop/exchange-rate-service.ts';
import {createModelPricingService, MODEL_PRICE_LABEL} from '../src/desktop/model-pricing-service.ts';
import {createUniversalSubscriptionLedger} from '../src/desktop/subscription-ledger.ts';
import {createApiAccountStore} from '../src/desktop/api-accounts.ts';
import {runCollection} from '../src/application/collect.ts';
import {loadDashboardSnapshot} from '../src/application/dashboard.ts';
import {detectLocalTimeZone} from '../src/domain/grain.ts';
import {CollectorRegistry} from '../src/collectors/registry.ts';
import {collectResult, diagnostic} from '../src/collectors/types.ts';
import {T3CodeGrokUsageCollector} from '../src/collectors/t3code-grok-usage.ts';
import {T3CodeGeminiCollector} from '../src/collectors/t3code.ts';
import {HermesStateDbCollector} from '../src/collectors/hermes/collector.ts';
import {resolveHermesHomes} from '../src/collectors/hermes/discovery.ts';
import {AntigravityNativeCollector} from '../src/collectors/antigravity-native.ts';
import {CodexUsageCollector} from '../src/collectors/perf/codex-perf.ts';
import {KiroLocalCollector} from '../src/collectors/kiro/collector.ts';
import {KiroCreditsQuotaCollector} from '../src/collectors/kiro/quota.ts';
import {ClaudeCodeLocalCollector} from '../src/collectors/claude-code/collector.ts';
import {CursorLocalCollector} from '../src/collectors/cursor/collector.ts';
import {OpenCodeLocalCollector} from '../src/collectors/opencode/collector.ts';
import {ClineLocalCollector} from '../src/collectors/cline/collector.ts';
import {MAX_CUSTOM_RANGE_DAYS, presetRange, validateCustomRange} from '../src/desktop/shared/ranges.ts';
import {openDatabase} from '../src/storage/db.ts';
import {checkedPath,readStreamSamples} from './hermes-stream-reader.mjs';
import {checkedSqliteSource,withSnapshotDirectory} from './live-worker-sqlite.mjs';
import {summarizeEvent} from './live-monitor.mjs';
import {LIVE_REPLY_BYTES,LIVE_SNAPSHOT_COMPACT_MODE,LIVE_SNAPSHOT_DECODED_BYTES,LIVE_SNAPSHOT_ENCODING} from './live-snapshot-wire.ts';

const REQUEST_BYTES = 64 * 1024;
// Keep small replies plain. Large performance histories repeat JSON keys and
// attribution on every row; gzip preserves them without expanding the pipe cap.
const SNAPSHOT_COMPRESS_BYTES = 1024 * 1024;
function admittedSqlite(file) {
  try { return checkedSqliteSource(file).abs; }
  catch { return undefined; }
}
const fail = () => { throw new Error('Live worker request refused'); };
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v, ...allowed) => object(v) && Object.keys(v).every(k => allowed.includes(k));
const absent = v => v == null;
const settingsStore = dataDir => createDesktopSettingsStore({dataDir, io:nodeFileIo, defaults:{offline:false}});
const refreshFile = dataDir => path.join(dataDir,'live-refresh.json');

async function settings(dataDir, input) {
  const store = settingsStore(dataDir);
  const loaded = await store.load();
  const cadence = loaded.usedDefaults ? {refreshIntervalMinutes:5} : {};
  if (absent(input)) return {...loaded.settings, ...cadence};
  if (!object(input)) fail();
  await store.update({...cadence, ...input});
  const readback = await settingsStore(dataDir).load();
  if (readback.usedDefaults) fail();
  return readback.settings;
}

const displayAccount = ({id,provider,alias,enabled,createdAt})=>({id,provider,alias,enabled,createdAt,credentialState:'unavailable'});

async function openAccounts(dataDir) {
  const store = createApiAccountStore({dataDir,io:nodeFileIo});
  await store.load();
  return store;
}

async function liveSettings(dataDir,input) {
  const result = await settings(dataDir,input);
  const accountStore = await openAccounts(dataDir);
  return {settings:result,accounts:accountStore.blocked?[]:accountStore.list().map(displayAccount)};
}

function range(from,to) {
  if (typeof from !== 'string' || typeof to !== 'string' || from.length !== 10 || to.length !== 10) fail();
  const validated = validateCustomRange(from,to);
  if (!validated.ok || validated.days > MAX_CUSTOM_RANGE_DAYS) fail();
  return validated.range;
}

async function withDb(dataDir, use) {
  const handle = openDatabase({file:path.join(dataDir,'usage.db')});
  try { return await use(handle.db); }
  finally { handle.close(); }
}

function sourceHome() {
  // No implicit home discovery. The native startup process supplies the roots.
  const home = process.env.USERPROFILE ?? process.env.HOME;
  if (!home || !path.isAbsolute(home)) fail();
  // No read grant on the home itself: each source leaf is admitted separately.
  return path.resolve(home);
}

function admitted(p, kind, size) {
  try { return checkedPath(p,kind,size).abs; }
  catch { return undefined; }
}

function optionalHistory(probe, makeCollector, absentPath, code, label) {
  try {
    const file = probe();
    return {file, collector:makeCollector(file)};
  } catch (error) {
    const collector = makeCollector(absentPath);
    if (error.code === 'ENOENT') return {file:absentPath, collector};
    // Report the refusal without passing an unadmitted path to a collector.
    return {file:absentPath, collector:{...collector, collect:async()=>collectResult('error',[],[
      diagnostic('error',code,`${label} was present but unsafe to read, or could not be checked. No records ingested.`),
    ])}};
  }
}

function hermesDiscovery(home) {
  const local = process.env.LOCALAPPDATA;
  return {home,env:path.isAbsolute(local ?? '') ? {LOCALAPPDATA:local} : {},
    // Let the history owner report refused or oversized profiles as partial;
    // its bounded snapshot adapter still refuses before reading file contents.
    fileExists:file=>Boolean(admitted(file,'file',Number.MAX_SAFE_INTEGER)),
    listDirectories:parent=>{
      const dir = admitted(parent,'directory');
      return dir ? readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isDirectory()).map(entry=>entry.name).sort() : [];
    },
  };
}

async function refresh(dataDir) {
  // Running the unbuilt source could otherwise hand a live path to the stock
  // SQLite constructor in the shared collector modules.
  if (typeof __AIUH_LIVE_SQLITE_POLICY__ === 'undefined' || !__AIUH_LIVE_SQLITE_POLICY__) fail();
  const home = sourceHome();
  // Explicit paths prevent the generic collection owner discovering any other
  // source. This release never enrolls ccusage, billing or API clients; the
  // only quota source is Kiro's local credit total.
  const none = path.join(dataDir,`.missing-${randomUUID()}`);
  // Node grants only the exact directory when it does not exist yet. Check
  // that root first so an absent directory isn't mistaken for a denied child.
  const t3Root = () => checkedPath(path.join(home,'.t3','userdata'),'directory').abs;
  const grok = optionalHistory(()=>checkedPath(path.join(t3Root(),'usage-scan-cache-v17.json'),'file',16 * 1024 * 1024).abs,
    file=>new T3CodeGrokUsageCollector(file),none,'t3_grok_cache_refused','T3 Code Grok cache');
  const t3 = optionalHistory(()=>checkedSqliteSource(path.join(t3Root(),'statev2.sqlite')).abs,
    file=>new T3CodeGeminiCollector(file),none,'t3code_db_refused','T3 Code state database');
  const ag = admitted(path.join(home,'.gemini','antigravity','conversations'),'directory') ?? none;
  const codex = admitted(path.join(home,'.codex','sessions'),'directory') ?? none;
  const codexArchive = admitted(path.join(home,'.codex','archived_sessions'),'directory');
  const discovery = hermesDiscovery(home);
  // Only the two folders the host resolves its grants from. Overrides such as
  // KIRO_HOME would point a collector outside those grants.
  const env = Object.fromEntries(['APPDATA','LOCALAPPDATA'].map(name=>[name,process.env[name]])
    .filter(([,value])=>path.isAbsolute(value ?? '')));
  const registry = new CollectorRegistry({history:[
    new HermesStateDbCollector({discovery}),t3.collector,grok.collector,
    new AntigravityNativeCollector(ag),new CodexUsageCollector(codex,codexArchive),
    new KiroLocalCollector({env}),new ClaudeCodeLocalCollector({env}),new CursorLocalCollector({env}),
    new OpenCodeLocalCollector({env}),new ClineLocalCollector({env}),
  ],quota:[new KiroCreditsQuotaCollector({env})]});
  const result = await withDb(dataDir,db=>runCollection({db,registry,context:{home,timeZone:detectLocalTimeZone()},
    performanceFixtures:{codexSessionsDir:codex,antigravityConversationsDir:ag,
      hermesDbPath:resolveHermesHomes(discovery).find(({stateDbPath})=>admittedSqlite(stateDbPath))?.stateDbPath ?? none,t3StateDbPath:t3.file}}));
  const stamp = {status:'ok',startedAt:result.startedAt,finishedAt:result.finishedAt};
  await writeFileAtomic(nodeFileIo,refreshFile(dataDir),JSON.stringify(stamp));
  return {...stamp,report:result.report};
}

async function snapshot(dataDir, request) {
  const {from,to,rolling24h,mode,generation,section,page} = request;
  if ((!absent(mode) && mode !== LIVE_SNAPSHOT_COMPACT_MODE) || ![generation,section,page].every(absent)) fail();
  if (!absent(rolling24h) && (rolling24h!==true || !absent(from) || !absent(to))) fail();
  const query = rolling24h===true ? {rolling24h:true} : range(from,to);
  const stamp = await nodeFileIo.readText(refreshFile(dataDir));
  const saved = stamp === undefined ? undefined : JSON.parse(stamp);
  const lastRefresh = saved?.status === 'ok' && [saved.startedAt,saved.finishedAt].every(s=>
    typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s)
    ? {status:'ok',startedAt:saved.startedAt,finishedAt:saved.finishedAt} : undefined;
  return withDb(dataDir,db=>loadDashboardSnapshot(db,query,{timeZone:detectLocalTimeZone(),lastRefresh}));
}

async function prices(dataDir, refresh) {
  const current = await settings(dataDir);
  const service = createModelPricingService({dataDir,io:nodeFileIo,offline:()=>current.offline});
  await service.load();
  const {entries,checkedAt,state} = refresh ? await service.refresh(true) : service.snapshot();
  return {entries:entries.map(({model,input,output,cacheRead,cacheWrite,verifiedAt})=>({
    model,input:{min:input.min,max:input.max},output:{min:output.min,max:output.max},
    cacheRead:{min:cacheRead.min,max:cacheRead.max},
    ...(cacheWrite?{cacheWrite:{min:cacheWrite.min,max:cacheWrite.max}}:{}),
    source:MODEL_PRICE_LABEL,verifiedAt,
  })),source:MODEL_PRICE_LABEL,...(checkedAt?{checkedAt}:{}),state};
}

async function exchangeRate(dataDir, refresh) {
  const current = await settings(dataDir);
  const service = createExchangeRateService({dataDir,io:nodeFileIo,offline:()=>current.offline});
  await service.load();
  const result = refresh ? await service.refresh(true) : service.snapshot();
  return {...result,source:EXCHANGE_RATE_SOURCE_LABEL};
}

async function ledger(dataDir, {action,input}) {
  if (action==='accounts-list' && absent(input)) return (await openAccounts(dataDir)).list().map(displayAccount);
  const addAccount = action==='account-create' && keys(input,'provider','alias');
  const enable = action==='account-set-enabled' && keys(input,'id','enabled');
  if (addAccount || enable) {
    const store = await openAccounts(dataDir);
    const saved = await (addAccount ? store.create(input) : store.setEnabled(input.id,input.enabled));
    const reopened = (await openAccounts(dataDir)).find(saved.id);
    if (!reopened || JSON.stringify(displayAccount(saved))!==JSON.stringify(displayAccount(reopened))) fail();
    return {status:'ok',account:displayAccount(reopened)};
  }
  const read = ['read','valuation'].includes(action) && absent(input);
  const create = action==='subscription-create' && object(input);
  const add = action==='subscription-add-reading' && object(input);
  const update = ['subscription-update','subscription-update-reading'].includes(action) && keys(input,'id','value') && object(input.value);
  const remove = ['subscription-delete','subscription-delete-reading'].includes(action) && keys(input,'id');
  if (!read && !create && !add && !update && !remove) fail();
  const open = async () => {
    const store = createUniversalSubscriptionLedger({dataDir,io:nodeFileIo});
    await store.load();
    return store;
  };
  const store = await open();
  if (read) return store.state();
  const profile = create || action==='subscription-update' || action==='subscription-delete';
  if (remove) {
    await (profile ? store.deleteProfile(input.id) : store.deleteReading(input.id));
    const {subscriptions,readings}=(await open()).state();
    if ((profile ? subscriptions : readings).some(item=>item.id===input.id)) fail();
    return {id:input.id,deleted:true};
  }
  const saved = create ? await store.createProfile(input) : add ? await store.addReading(input)
    : await (profile ? store.updateProfile(input.id,input.value) : store.updateReading(input.id,input.value));
  const {subscriptions,readings} = (await open()).state();
  const reopened = (profile ? subscriptions : readings).find(item=>item.id===saved.id);
  if (JSON.stringify(saved)!==JSON.stringify(reopened)) fail();
  return reopened;
}

async function monitor(dataDir) {
  const now = Date.now();
  const fresh = e => Date.parse(e.completedAt)>=now-120_000 && Date.parse(e.completedAt)<=now+1000;
  const rows = await withDb(dataDir, db=>{
    const recent = db.prepare(`SELECT model,completed_at,measurement_kind,generation_duration_ms,visible_output_tokens,
        ttft_ms,e2e_latency_ms,reasoning_duration_ms,context_used_tokens,context_window_tokens
        FROM performance_events WHERE source_id=? AND completed_at IS NOT NULL ORDER BY completed_at DESC,id DESC LIMIT 8`);
    return ['antigravity-perf','hermes-perf'].map(source=>recent.all(source).map(summarizeEvent)
      .filter(e=>e.completedAt!==null && e.kind!==null).map(e=>fresh(e)?e:{...e,tps:null}));
  });
  const [antigravity,hermes] = rows;
  const stream = readStreamSamples(path.join(dataDir,'hermes-stream-local'),{now}).filter(fresh);
  return {checkedAt:new Date(now).toISOString(),sources:[
    {id:'antigravity',label:'Antigravity',events:antigravity,state:antigravity.length?'observed':'unavailable',
      detail:antigravity.some(e=>e.tps!==null)?'Measured completed generation':'No current measured generation TPS'},
    {id:'hermes',label:'Hermes',events:hermes,stream,usage:null,state:stream.length||hermes.length?'observed':'unavailable',
      detail:stream.length?'Client-observed stream timing':'No current measured stream'},
  ]};
}

async function bootstrap(dataDir, request) {
  // One process for the first paint. These are the same read-only owners the
  // individual ops use; refresh and explicit writes stay on their own calls.
  // A launch that does not name dates reads only the local calendar day.
  const unspecified = absent(request.from) && absent(request.to) && absent(request.rolling24h);
  const ranged = unspecified ? {...request, ...presetRange('today', new Date(), detectLocalTimeZone())} : request;
  const [settings, pricing, fx, ledgerState, snap] = await Promise.all([
    liveSettings(dataDir),
    prices(dataDir, false),
    exchangeRate(dataDir, false),
    ledger(dataDir, {action:'read', input:undefined}),
    snapshot(dataDir, ranged),
  ]);
  return {settings, pricing, fx, ledger:ledgerState, snapshot:snap};
}

async function dispatch(dataDir, request) {
  switch (request?.op) {
    case 'settings': if (keys(request,'op','input')) return liveSettings(dataDir,request.input); break;
    case 'refresh': if (keys(request,'op')) return withSnapshotDirectory(dataDir,()=>refresh(dataDir)); break;
    case 'snapshot': if (keys(request,'op','from','to','rolling24h','mode','generation','section','page')) return snapshot(dataDir,request); break;
    case 'bootstrap': if (keys(request,'op','from','to','rolling24h','mode','generation','section','page')) return bootstrap(dataDir,request); break;
    case 'pricing': if (keys(request,'op')) return prices(dataDir,false); break;
    case 'refresh-pricing': if (keys(request,'op','input') && absent(request.input)) return prices(dataDir,true); break;
    case 'fx': if (keys(request,'op','refresh') && (absent(request.refresh) || typeof request.refresh==='boolean')) return exchangeRate(dataDir,request.refresh===true); break;
    case 'ledger': if (keys(request,'op','action','input')) return ledger(dataDir,request); break;
    case 'monitor': if (keys(request,'op')) return monitor(dataDir); break;
  }
  fail();
}

async function run(args) {
  const [dataDir] = args;
  if (args.length !== 1 || !path.isAbsolute(dataDir)) fail();
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > REQUEST_BYTES) fail();
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks,size));
  const request = JSON.parse(text);
  let result = JSON.stringify(await dispatch(path.resolve(dataDir), request));
  if (typeof result !== 'string' || result[0] !== '{' && result[0] !== '[') fail();
  // An already-running older executable can share this worker bundle. Only a
  // renderer that explicitly requests compact replies can receive an envelope.
  const compact = (request.op === 'snapshot' || request.op === 'bootstrap') && request.mode === LIVE_SNAPSHOT_COMPACT_MODE;
  if (compact) {
    const decodedBytes = Buffer.byteLength(result);
    if (decodedBytes > LIVE_SNAPSHOT_DECODED_BYTES) fail();
    if (decodedBytes >= SNAPSHOT_COMPRESS_BYTES) {
      const data = gzipSync(result).toString('base64');
      result = JSON.stringify({encoding:LIVE_SNAPSHOT_ENCODING, decodedBytes, data});
    }
  }
  if (Buffer.byteLength(result) > LIVE_REPLY_BYTES) fail();
  await new Promise((resolve,reject) => process.stdout.write(result, error => error ? reject(error) : resolve()));
}

run(process.argv.slice(2)).catch(() => {
  process.stderr.write('Live worker request failed\n');
  process.exitCode = 65;
});
