import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import ts from 'typescript';
import * as settingsOwner from '../src/desktop/settings.ts';
import * as rangesOwner from '../src/desktop/shared/ranges.ts';
import * as appRangeOwner from '../src/application/range.ts';
import * as generationOwner from '../src/desktop/shared/generation-reader.ts';
import * as fixtureOwner from '../src/desktop/shared/fixture-generation.ts';
import * as snapshotWire from './live-snapshot-wire.ts';
import {createUniversalSubscriptionLedger} from '../src/desktop/subscription-ledger.ts';
import {ROI_FEE,ROI_VALUE,roiPeriodLabel,subscriptionRoi} from '../src/desktop/shared/overview-subscription-kpis.ts';
import {resolveExchangeRate} from '../src/desktop/shared/currency.ts';

const entry = readFileSync(new URL('./renderer.tsx', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(entry, {fileName:'renderer.tsx', compilerOptions:{
  module:ts.ModuleKind.CommonJS, jsx:ts.JsxEmit.ReactJSX, target:ts.ScriptTarget.ES2022,
}});
const mode = 'live-local-v1';
const tz = 'Asia/Kolkata';
const when = '2026-12-08T12:00:00.000Z';
const clock = class extends Date {
  constructor(...args) { super(...(args.length ? args : [when])); }
  static now() { return Date.parse(when); }
};
const custom = {from:'2024-02-29',to:'2024-03-02'};
const app = () => null;
const baseSettings = {...settingsOwner.defaultDesktopSettings({offline:false}), refreshIntervalMinutes:5};
const turn = () => new Promise(setImmediate);
const snapshot = range => ({
  metadata:{generatedAt:when,range,defaultRangeApplied:false},
  localUsage:{observations:[],byAgent:[]}, providerUsage:[], providerState:{}, billing:[], collection:{runs:[]},
});
const snapshotRange = ({from,to}) => ({from,to});
const bootRange = () => rangesOwner.presetRange('today', new Date(when), tz);
const defaultBootstrap = () => ({
  settings:{settings:baseSettings,accounts:[]},
  pricing:{entries:[],source:'Synthetic catalog',state:'cached'},
  fx:{baseCurrency:'USD',quoteCurrency:'INR',rate:84.25,source:'Synthetic FX',effectiveDate:'2026-12-08',state:'cached'},
  ledger:{subscriptions:[],readings:[]},
  snapshot:snapshot(bootRange()),
});
const boot = async (respond, {marker=mode, identityMode=mode}={}) => {
  const calls = [], listeners = new Map(), docListeners = new Map(), timers = [], renders = [];
  const window = {__AIUH_MODE__:marker, __TAURI__:{core:{invoke:async (command,args) => {
    calls.push([command,args]);
    const reply = await respond(command,args);
    if (command === 'shell_snapshot' && args?.bootstrap === true) {
      if (reply && reply.settings && reply.snapshot && reply.pricing && reply.fx && reply.ledger) return reply;
      return defaultBootstrap();
    }
    if (reply !== undefined) return reply;
    if (command === 'release_identity') return {buildId:'synthetic-test-build',mode:identityMode,timeZone:tz};
    if (command === 'shell_settings' && !args) return baseSettings;
    throw Error(`Unexpected IPC ${command}`);
  }}}, addEventListener:(type,callback) => listeners.set(type,callback),setInterval:(callback,ms) => timers.push({callback,ms})};
  const root = {textContent:''};
  const document = {documentElement:{dataset:{}}, getElementById:() => root,visibilityState:'visible',
    addEventListener:(type,callback) => docListeners.set(type,callback)};
  const require = (id) => ({
    '../src/desktop/settings.ts':settingsOwner,
    '../src/desktop/shared/ranges.ts':rangesOwner,
    '../src/application/range.ts':appRangeOwner,
    '../src/desktop/shared/generation-reader.ts':generationOwner,
    '../src/desktop/shared/fixture-generation.ts':fixtureOwner,
    './live-snapshot-wire.ts':snapshotWire,
    '../src/desktop/renderer/App.tsx':{App:app},
    'react':{StrictMode:'StrictMode'},
    'react-dom/client':{createRoot:() => ({render:node => renders.push(node)})},
    'react/jsx-runtime':{jsx:(type,props) => ({type,props})},
  })[id] ?? {};
  new Function('require','exports','window','document','Date',outputText)(require,{},window,document,clock);
  await turn();
  return {bridge:window.aiUsageHub,calls,listeners,docListeners,timers,renders,root,document};
};

test('live boot mounts the original App without a fixture range or commit callback', async () => {
  const {bridge,renders,document} = await boot(() => undefined);
  assert.equal(renders.length,1);
  const child = renders[0].props.children;
  assert.equal(child.type,app);
  assert.equal(child.props.fixtureRange,undefined);
  assert.equal(child.props.onFixtureCommit,undefined);
  assert.equal(child.props.nativeLive,true);
  assert.equal(typeof child.props.liveSubscriptionMutations.updateSubscriptionProfile,'function');
  assert.equal(bridge.updateSubscriptionProfile,undefined);
  assert.equal(document.documentElement.dataset.fixtureHostInitialized,undefined);
  assert.equal(document.documentElement.dataset.nativeLive,'true');
  assert.match((await bridge.getAppInfo()).name,/live/i);
});

test('live bridge sends owner-generated preset and validated custom day ranges unchanged', async () => {
  const {bridge,calls} = await boot((cmd,args) => cmd === 'shell_snapshot' ? snapshot(snapshotRange(args)) : undefined);
  const presets = ['today','7d','30d','90d'].map(value => rangesOwner.presetRange(value,new Date(when),tz));
  const ranges = [...presets,custom];
  for (const range of ranges) assert.deepEqual((await bridge.getSnapshot(range)).metadata.range,range);
  assert.deepEqual((await bridge.getSnapshot()).metadata.range,presets[0]);
  for (const range of [{from:'2024-02-30',to:custom.to},{from:custom.to,to:custom.from},{from:'2020-01-01',to:custom.to},{from:custom.from}]) {
    await assert.rejects(bridge.getSnapshot(range),/date|1,000/i);
  }
  const bootCall = ['shell_snapshot',{...presets[0],mode:'compact',bootstrap:true}];
  const fetched = [presets[1],presets[2],presets[3],custom];
  assert.deepEqual(calls.filter(([cmd]) => cmd === 'shell_snapshot'),[bootCall,...fetched.map(range => ['shell_snapshot',{...range,mode:'compact'}])]);
});

test('legacy rolling24h requests today in the host zone and refuses a mixed range', async () => {
  const today = rangesOwner.presetRange('today', new Date(when), tz);
  const {bridge,calls}=await boot((cmd,args)=>cmd==='shell_snapshot' ? snapshot(snapshotRange(args)) : undefined);
  assert.deepEqual((await bridge.getSnapshot({rolling24h:true})).metadata.range, today);
  assert.equal((await bridge.getSnapshot({rolling24h:true})).metadata.rolling24h, undefined);
  assert.deepEqual(calls.at(-1),['shell_snapshot',{...today,mode:'compact'}]);
  await assert.rejects(bridge.getSnapshot({rolling24h:true,...today}),/range/i);
});

const packedSnapshot = dto => {
  const json=Buffer.from(JSON.stringify(dto));
  return {encoding:'gzip+base64',decodedBytes:json.length,data:gzipSync(json).toString('base64')};
};

test('live bridge decodes a packed calendar snapshot, including a legacy today request', async () => {
  const daily=snapshot(custom);
  const today=rangesOwner.presetRange('today', new Date(when), tz);
  const todaySnapshot=snapshot(today);
  const {bridge}=await boot((cmd,args)=>cmd==='shell_snapshot' ? packedSnapshot(snapshot(snapshotRange(args))) : undefined);
  assert.deepEqual(await bridge.getSnapshot(custom),daily);
  assert.deepEqual(await bridge.getSnapshot({rolling24h:true}),todaySnapshot);
});

test('live bridge refuses truncated, mislabeled or oversized packed snapshots', async () => {
  const packed=packedSnapshot(snapshot(custom));
  let reply;
  const {bridge}=await boot(cmd=>cmd==='shell_snapshot'?reply:undefined);
  for (reply of [{...packed,data:packed.data.slice(0,-12)}, {...packed,encoding:'other'},
    {...packed,decodedBytes:packed.decodedBytes-1}, {...packed,decodedBytes:packed.decodedBytes+1},
    {...packed,decodedBytes:129*1024*1024}]) {
    await assert.rejects(bridge.getSnapshot(custom),/Invalid live snapshot/);
  }
});

test('live bridge rejects snapshots for a different range', async () => {
  const {bridge} = await boot(cmd => cmd === 'shell_snapshot' ? snapshot({from:'2026-12-08',to:'2026-12-08'}) : undefined);
  await assert.rejects(bridge.getSnapshot(custom),/Invalid live snapshot/);
});

test('live startup refuses an identity mismatch without rendering or dispatching live commands', async () => {
  const {bridge,renders,calls,root} = await boot(() => undefined,{identityMode:'sealed-offline-fixture'});
  assert.equal(renders.length,0);
  assert.match(root.textContent,/Live.*unavailable/i);
  await assert.rejects(bridge.getSnapshot(custom),/Native live identity mismatch/);
  assert.equal(calls.some(([cmd]) => cmd === 'shell_snapshot'),false);
  await assert.rejects(bridge.refreshNow(),/Native live identity mismatch/);
  assert.equal(calls.some(([cmd]) => cmd === 'shell_refresh'),false);
});

test('live reads cached pricing and FX; only explicit refresh uses write-side IPC', async () => {
  const pricing = {entries:[],source:'Synthetic catalog',checkedAt:when,state:'cached'};
  const fx = {baseCurrency:'USD',quoteCurrency:'INR',rate:84.25,source:'Synthetic FX',effectiveDate:'2026-12-08',state:'cached'};
  const {bridge,calls} = await boot((cmd,args) => {
    if (cmd === 'shell_snapshot' && args?.bootstrap) return {settings:{settings:baseSettings,accounts:[]},pricing,fx,ledger:{subscriptions:[],readings:[]},snapshot:snapshot(bootRange())};
    if (cmd === 'shell_pricing') return pricing;
    if (cmd === 'shell_refresh_pricing') return {...pricing,state:'updated'};
    if (cmd === 'shell_fx') return args?.refresh ? {...fx,rate:85.25,state:'updated'} : fx;
  });
  assert.deepEqual(await bridge.getModelPricing(),pricing);
  assert.deepEqual(await bridge.getExchangeRate(),fx);
  assert.deepEqual(await bridge.refreshModelPricing(),{...pricing,state:'updated'});
  assert.deepEqual(await bridge.refreshExchangeRate(),{...fx,rate:85.25,state:'updated'});
  assert.deepEqual(calls.slice(2),[['shell_refresh_pricing',undefined],['shell_fx',{refresh:true}]]);
});

test('live profile and reading writes feed the existing ledger and ROI owners', async () => {
  const files = new Map();
  let seq = 0;
  const options = {dataDir:'in-memory-live',now:() => new Date(when),newId:() => `00000000-0000-4000-8000-${String(++seq).padStart(12,'0')}`,io:{
    readText:async p => files.get(p)?.toString('utf8'), writeBytes:async (p,data) => files.set(p,data), mkdir:async () => {},
    rename:async (a,b) => {files.set(b,files.get(a));files.delete(a);}, remove:async p => files.delete(p),
  }};
  const ledger = createUniversalSubscriptionLedger(options);
  await ledger.load();
  const {bridge,calls,renders} = await boot(async (cmd,args) => {
    if (cmd !== 'shell_ledger') return;
    if (args.action === 'subscription-create') return ledger.createProfile(args.input);
    if (args.action === 'subscription-add-reading') return ledger.addReading(args.input);
    if (args.action === 'subscription-update') return ledger.updateProfile(args.input.id,args.input.value);
    if (args.action === 'subscription-update-reading') return ledger.updateReading(args.input.id,args.input.value);
    if (args.action === 'subscription-delete-reading') {
      await ledger.deleteReading(args.input.id);
      return {id:args.input.id,deleted:true};
    }
    if (args.action === 'subscription-delete') {
      await ledger.deleteProfile(args.input.id);
      return {id:args.input.id,deleted:true};
    }
    assert.deepEqual(args,{action:'read',input:null});
    const reopened = createUniversalSubscriptionLedger(options);
    await reopened.load();
    return reopened.state();
  });
  const input = {provider:'Synthetic AI',plan:'Pro',accountLabel:'Local account'};
  const profile = await bridge.createSubscriptionProfile(input);
  const metric = {subscriptionId:profile.id,windowLabel:roiPeriodLabel(custom),measure:'used',unit:'INR'};
  const fee = {...metric,metricLabel:ROI_FEE,value:1000};
  const value = {...metric,metricLabel:ROI_VALUE,value:2300};
  await bridge.addSubscriptionReading(fee);
  await bridge.addSubscriptionReading(value);
  const {subscriptions,readings} = await bridge.getSubscriptionLedger();
  assert.deepEqual(subscriptions,[profile]);
  assert.deepEqual(readings.map(r => r.value),[2300,1000]);
  const roi = subscriptionRoi(subscriptions,readings,custom,resolveExchangeRate(baseSettings,null),false);
  assert.equal(roi.currency,'INR');
  assert.equal(roi.ratio,2.3);
  const read = {action:'read',input:null};
  assert.deepEqual(calls.slice(2).map(([cmd,args]) => {assert.equal(cmd,'shell_ledger');return args;}),[
    {action:'subscription-create',input},read,{action:'subscription-add-reading',input:fee},read,
    {action:'subscription-add-reading',input:value},read,read,
  ]);
  const mutations=renders[0].props.children.props.liveSubscriptionMutations;
  const editedProfile=await mutations.updateSubscriptionProfile(profile.id,{...input,plan:'Plus'});
  assert.equal(editedProfile.subscriptions?.[0]?.plan,'Plus','publish the verified ledger, not just the changed profile');
  assert.equal(editedProfile.readings.length,readings.length);
  const editedReading=await mutations.updateSubscriptionReading(readings[0].id,{...value,value:2500});
  assert.equal(editedReading.readings.find(row=>row.id===readings[0].id).value,2500);
  await assert.rejects(mutations.deleteSubscriptionProfile(profile.id),/readings first/i);
  for(const reading of readings){
    const updated=await mutations.deleteSubscriptionReading(reading.id);
    assert.equal(updated.readings.some(row=>row.id===reading.id),false);
  }
  assert.deepEqual(await mutations.deleteSubscriptionProfile(profile.id),{subscriptions:[],readings:[]});
  assert.deepEqual(await bridge.getSubscriptionLedger(),{subscriptions:[],readings:[]});
});

test('live subscription writes do not report success if readback omits the acknowledged row', async () => {
  const input = {provider:'Synthetic AI',plan:'Pro',accountLabel:'Local account'};
  const {bridge} = await boot((cmd,args) => {
    if (cmd !== 'shell_ledger') return;
    if (args.action === 'subscription-create') return {...input,id:'00000000-0000-4000-8000-000000000001',createdAt:when,source:'manual'};
    return {subscriptions:[],readings:[]};
  });
  await assert.rejects(bridge.createSubscriptionProfile(input),/readback did not match/);
});

test('live settings persist a typed patch and return the readback, including manual price and FX overrides', async () => {
  let saved = baseSettings;
  const {bridge,calls} = await boot((cmd,args) => {
    if (cmd !== 'shell_settings') return;
    if (args) saved = settingsOwner.parseDesktopSettingsPatch(args.input,saved);
    return saved;
  });
  const manual = {inputUsdPer1M:1,cacheReadUsdPer1M:0.5,outputUsdPer1M:2,effectiveDate:'2026-12-08'};
  const patch = {refreshIntervalMinutes:5,runInBackground:false,currency:'INR',manualExchangeRateInrPerUsd:85,manualModelPrices:{'synthetic-ai':manual}};
  const next = await bridge.updateSettings(patch);
  assert.deepEqual(next.manualModelPrices,{'synthetic-ai':manual});
  assert.equal(next.manualExchangeRateInrPerUsd,85);
  assert.equal(next.runInBackground,false);
  assert.deepEqual(await bridge.getSettings(),next);
  assert.deepEqual(calls.filter(([cmd,args]) => cmd === 'shell_settings' && args),[['shell_settings',{input:patch}]]);
  await assert.rejects(bridge.updateSettings({refreshIntervalMinutes:99}),/invalid settings patch/i);
  assert.equal(calls.filter(([cmd,args]) => cmd === 'shell_settings' && args).length,1);
});

test('live settings reject an acknowledged write when the following read stays stale', async () => {
  const {bridge} = await boot((cmd,args) => cmd === 'shell_settings'
    ? (args ? {...baseSettings,runInBackground:false} : baseSettings) : undefined);
  await assert.rejects(bridge.updateSettings({runInBackground:false}),/settings readback did not match/i);
  assert.equal((await bridge.getSettings()).runInBackground,true);
});

test('live accounts expose only metadata and verify changes without credential IPC', async () => {
  const row = {id:'00000000-0000-4000-8000-000000000001',provider:'openai',alias:'Synthetic org',enabled:true,createdAt:when};
  let saved;
  const {bridge,calls} = await boot((cmd,args) => {
    if (cmd==='shell_settings') return {settings:baseSettings,accounts:saved?[{...saved,privateData:'do-not-project'}]:[]};
    if (cmd==='shell_ledger' && args.action==='account-create') { saved=row; return {status:'ok',account:row}; }
    if (cmd==='shell_ledger' && args.action==='account-set-enabled') { saved={...row,enabled:args.input.enabled}; return {status:'ok',account:saved}; }
  });
  assert.deepEqual(await bridge.createApiAccount({provider:'openai',alias:'Synthetic org'}),row);
  assert.deepEqual(await bridge.listApiAccounts(),[{
    profile:row,credential:{accountId:row.id,configured:false,source:'missing'},latestRuns:[],syncInProgress:false,
  }]);
  assert.deepEqual(await bridge.setApiAccountEnabled(row.id,false),{...row,enabled:false});
  assert.equal((await bridge.listApiAccounts())[0].profile.enabled,false);
  await assert.rejects(bridge.openApiAccountCredentialWindow(row.id),/Unavailable/);
  await assert.rejects(bridge.syncApiAccount(row.id),/Unavailable/);
  assert.deepEqual(calls.filter(([cmd]) => cmd==='shell_ledger'),[
    ['shell_ledger',{action:'account-create',input:{provider:row.provider,alias:row.alias}}],
    ['shell_ledger',{action:'account-set-enabled',input:{id:row.id,enabled:false}}],
  ]);
  assert.deepEqual(await (await boot(() => undefined)).bridge.listApiAccounts(),[]);
});

test('live scheduled completion polls only while visible and reloads the selected custom range once', async () => {
  const today = rangesOwner.presetRange('today',new Date(when),tz);
  const completed = {status:'ok',startedAt:'2026-12-08T11:59:59.000Z',finishedAt:when};
  let lastRefresh = {status:'ok',startedAt:'not-a-timestamp',finishedAt:when};
  const {bridge,calls,docListeners,timers,document} = await boot((cmd,args) => cmd === 'shell_snapshot'
    ? {...snapshot(snapshotRange(args)),collection:{runs:[],lastRefresh}} : undefined);
  await bridge.getSnapshot(custom);
  const states = [], reloads = [];
  const unsubscribe = bridge.subscribeRefreshState(state => {
    states.push(state);
    if (state.status === 'ok') reloads.push(bridge.getSnapshot(custom));
  });
  assert.equal(timers.length,1);
  assert.ok(timers[0].ms >= 15_000 && timers[0].ms <= 30_000);
  document.visibilityState = 'hidden';
  await timers[0].callback();
  assert.deepEqual(calls.filter(([cmd]) => cmd === 'shell_snapshot'),[
    ['shell_snapshot',{...bootRange(),mode:'compact',bootstrap:true}],
    ['shell_snapshot',{...custom,mode:'compact'}],
  ]);
  document.visibilityState = 'visible';
  await docListeners.get('visibilitychange')();
  assert.deepEqual(states,[{status:'idle'}]);
  lastRefresh = completed;
  await timers[0].callback();
  await timers[0].callback();
  await turn();
  assert.deepEqual(states,[{status:'idle'},completed]);
  assert.deepEqual(await bridge.getRefreshState(),completed);
  assert.deepEqual((await Promise.all(reloads)).map(s => s.metadata.range),[custom]);
  assert.deepEqual(calls.filter(([cmd]) => cmd === 'shell_snapshot').map(([,request]) => request),
    [{...bootRange(),mode:'compact',bootstrap:true},...[custom,today,today,custom,today].map(range=>({...range,mode:'compact'}))]);
  assert.equal(calls.some(([cmd]) => cmd === 'shell_refresh'),false);
  unsubscribe();
});
