import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-sans/latin-700.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '@fontsource/ibm-plex-mono/latin-600.css';
import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {App} from '../src/desktop/renderer/App.tsx';
import '../src/desktop/renderer/styles/neon.css';
import '../src/desktop/renderer/command-center.css';
import './native-parity.css';
import type {AiUsageHubBridge,DesktopSettingsPatch,DesktopSettingsV1,RefreshState} from '../src/desktop/shared/protocol.ts';
import type {ApiAccountProfile} from '../src/desktop/api-accounts.ts';
import type {LiveSubscriptionMutations,SubscriptionLedgerState,SubscriptionProfile,SubscriptionProfileInput,SubscriptionReading,SubscriptionReadingInput} from '../src/desktop/shared/subscription-ledger-types.ts';
import {defaultDesktopSettings,parseDesktopSettingsFile,parseDesktopSettingsPatch} from '../src/desktop/settings.ts';
import {readCompleteGeneration,type GenerationHead,type GenerationPage} from '../src/desktop/shared/generation-reader.ts';
import type {DashboardSnapshot} from '../src/application/snapshot.ts';
import {admitFixtureSnapshot,fixtureSettingsPatch} from '../src/desktop/shared/fixture-generation.ts';
import {MAX_CUSTOM_RANGE_DAYS,presetRange,validateCustomRange,type DashboardRange} from '../src/desktop/shared/ranges.ts';
import {decodeLiveSnapshot,LIVE_SNAPSHOT_COMPACT_MODE} from './live-snapshot-wire.ts';
type Host={__TAURI__?:{core:{invoke:<T>(name:string,args?:Record<string,unknown>)=>Promise<T>}}};
function invoke<T>(name:string,args?:Record<string,unknown>):Promise<T>{
 const host=(window as unknown as Host).__TAURI__;
 return host?host.core.invoke<T>(name,args):Promise.reject(new Error('Native preview host unavailable'));
}
let settings=defaultDesktopSettings({offline:true});
let startupBundle:null|{
 range:DashboardRange;
 settings:DesktopSettingsV1;
 accounts:unknown;
 pricing:unknown;
 fx:unknown;
 ledger:SubscriptionLedgerState;
 snapshot:DashboardSnapshot;
}=null;
const dropStartup=()=>{startupBundle=null;};
let state:RefreshState={status:'idle'};
const listeners=new Set<(s:RefreshState)=>void>();
const publish=(s:RefreshState)=>{state=s;for(const listener of listeners)listener(s);};
let pending:Promise<RefreshState>|null=null;
const refreshSnapshot=():Promise<RefreshState>=>{
 if(pending)return pending;
 const startedAt=new Date().toISOString();
 publish({status:'running',startedAt});
 pending=(async()=>{
  try{
   dropStartup();
   await (live?invokeLive<void>('shell_refresh'):invoke<void>('shell_refresh'));
   const next:RefreshState={status:'ok',startedAt,finishedAt:new Date().toISOString()};
   publish(next);return next;
  }catch(e){
   const message=String(e instanceof Error?e.message:e);
   publish({status:'error',startedAt,finishedAt:new Date().toISOString(),errorMessage:message});
   throw Error(message);
  }finally{pending=null;}
 })();
 return pending;
};
const unsupported=async():Promise<never>=>{throw new Error(live?'Unavailable in native live mode.':'Unavailable in the offline M0 fixture release.');};
type NativeMode=Window & {__AIUH_MODE__?:string};
const synthetic=()=>(window as NativeMode).__AIUH_MODE__==='native-pinned-fixture-v1';
const LIVE_MODE='live-local-v1';
const live=(window as NativeMode).__AIUH_MODE__===LIVE_MODE;
type LedgerAccount=Pick<ApiAccountProfile,'id'|'provider'|'alias'|'enabled'>&{credentialState:'unavailable'};
const accountStatus=async():Promise<readonly LedgerAccount[]>=>{
 const rows=await invoke<LedgerAccount[]>('shell_ledger',{action:'accounts-list',input:null});
 if(!Array.isArray(rows)||rows.some(row=>row?.credentialState!=='unavailable'))throw Error('Invalid synthetic account status');
 return rows;
};
const toProfile=({id,provider,alias,enabled}:LedgerAccount):ApiAccountProfile=>({id,provider,alias,enabled,createdAt:''});
const metadataStatus=(profile:ApiAccountProfile)=>({
 profile,
 credential:{accountId:profile.id,configured:false,source:'missing' as const},
 latestRuns:[] as readonly {sourceId:string;status:string;records:number;finishedAt:string|null}[],
 syncInProgress:false,
});
let hostSettings=async(current:DesktopSettingsV1):Promise<DesktopSettingsV1>=>{
 const raw=await invoke<{refreshIntervalMinutes?:number;runInBackground?:boolean}>('shell_settings');
 return {...current,...(typeof raw.refreshIntervalMinutes==='number'?{refreshIntervalMinutes:raw.refreshIntervalMinutes as DesktopSettingsV1['refreshIntervalMinutes']}:{}),...(typeof raw.runInBackground==='boolean'?{runInBackground:raw.runInBackground}:{})};
};
type NativeIdentity={buildId:string;mode?:string;range?:DashboardRange;timeZone?:string;dataDir?:string;databasePath?:string;schemaVersion?:number};
const identity=()=>invoke<NativeIdentity>('release_identity');
const liveIdentity=live?identity().then(info=>{
 if(info.mode!==LIVE_MODE)throw Error('Native live identity mismatch');
 return info;
}):undefined;
const invokeLive=async<T,>(name:string,args?:Record<string,unknown>):Promise<T>=>{
 if(!liveIdentity)throw Error('Live commands unavailable');
 await liveIdentity;
 return invoke<T>(name,args);
};
const isRecord=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);
const readLiveSettings=async()=>{
 if(startupBundle)return {settings:startupBundle.settings,accounts:startupBundle.accounts};
 const raw=await invokeLive<unknown>('shell_settings');
 const envelope=isRecord(raw)&&'settings' in raw?raw:undefined;
 const parsed=parseDesktopSettingsFile(envelope?envelope.settings:raw,{offline:false});
 if(parsed.usedDefaults)throw Error('Invalid live settings');
 return {settings:parsed.settings,accounts:envelope?.accounts};
};
const settingsEqual=(a:unknown,b:unknown):boolean=>a===b||(isRecord(a)&&isRecord(b)&&
 Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(key=>Object.hasOwn(b,key)&&settingsEqual(a[key],b[key])));
let liveSettingsWrites:Promise<unknown>=Promise.resolve();
const updateLiveSettings=(patch:DesktopSettingsPatch):Promise<DesktopSettingsV1>=>{
 const write=liveSettingsWrites.then(async()=>{
  dropStartup();
  const before=(await readLiveSettings()).settings;
  const expected=parseDesktopSettingsPatch(patch,before);
  await invokeLive('shell_settings',{input:patch});
  const readback=(await readLiveSettings()).settings;
  if((Object.keys(patch) as (keyof DesktopSettingsPatch)[]).some(key=>!settingsEqual(readback[key],expected[key])))
   throw Error('Live settings readback did not match');
  return readback;
 });
 liveSettingsWrites=write.catch(()=>{});
 return write;
};
const liveAccounts=async()=>{
 const {accounts}=await readLiveSettings();
 if(accounts===undefined)return [];
 if(!Array.isArray(accounts))throw Error('Invalid live account metadata');
 return accounts.map((row:unknown)=>{
  if(!isRecord(row))throw Error('Invalid live account metadata');
  const {id,provider,alias,enabled,createdAt,scopeId}=row;
  if(typeof id!=='string'||!id||typeof alias!=='string'||!alias||typeof enabled!=='boolean'||
   (provider!=='openai'&&provider!=='anthropic'&&provider!=='xai'&&provider!=='b-ai'))throw Error('Invalid live account metadata');
  return metadataStatus({id,provider,alias,enabled,createdAt:typeof createdAt==='string'?createdAt:'',
   ...(typeof scopeId==='string'?{scopeId}:{})});
 });
};
const liveLedger=async():Promise<SubscriptionLedgerState>=>{
 if(startupBundle)return startupBundle.ledger;
 const ledger=await invokeLive<SubscriptionLedgerState>('shell_ledger',{action:'read',input:null});
 if(!Array.isArray(ledger?.subscriptions)||!Array.isArray(ledger?.readings))throw Error('Invalid live subscription ledger');
 return ledger;
};
const verifyLedgerWrite=<T extends {id:string},>(ack:T,rows:readonly T[]):T=>{
 const row=typeof ack?.id==='string'&&ack.id&&rows.find(item=>item?.id===ack.id);
 if(!row||Object.entries(ack).some(([key,value])=>row[key as keyof T]!==value))
  throw Error('Live subscription readback did not match');
 return row;
};
// Keep mutation and verified publication in order, including after a rejected write.
let ledgerMutationTail=Promise.resolve();
const ledgerMutation=<Args extends unknown[],>(fn:(...args:Args)=>Promise<SubscriptionLedgerState>)=>(...args:Args)=>{
 const done=ledgerMutationTail.then(()=>fn(...args));
 ledgerMutationTail=done.then(()=>{},()=>{});
 return done;
};
const liveSubscriptionMutations: LiveSubscriptionMutations={
 updateSubscriptionProfile:ledgerMutation(async(id:string,value:SubscriptionProfileInput)=>{
  dropStartup();
  const ack=await invokeLive<SubscriptionProfile>('shell_ledger',{action:'subscription-update',input:{id,value}});
  if(ack?.id!==id)throw Error('Invalid live subscription update');
  const saved=await liveLedger();
  verifyLedgerWrite(ack,saved.subscriptions);
  return saved;
 }),
 deleteSubscriptionProfile:ledgerMutation(async(id:string)=>{
  dropStartup();
  if((await liveLedger()).readings.some(row=>row.subscriptionId===id))throw Error('Delete the subscription readings first');
  const ack=await invokeLive<{id:string;deleted:true}>('shell_ledger',{action:'subscription-delete',input:{id}});
  const saved=await liveLedger();
  if(ack?.deleted!==true||ack?.id!==id||saved.subscriptions.some(row=>row.id===id)||saved.readings.some(row=>row.subscriptionId===id))
   throw Error('Live subscription deletion readback did not match');
  return saved;
 }),
 updateSubscriptionReading:ledgerMutation(async(id:string,value:SubscriptionReadingInput)=>{
  dropStartup();
  const ack=await invokeLive<SubscriptionReading>('shell_ledger',{action:'subscription-update-reading',input:{id,value}});
  if(ack?.id!==id)throw Error('Invalid live reading update');
  const saved=await liveLedger();
  verifyLedgerWrite(ack,saved.readings);
  return saved;
 }),
 deleteSubscriptionReading:ledgerMutation(async(id:string)=>{
  dropStartup();
  const ack=await invokeLive<{id:string;deleted:true}>('shell_ledger',{action:'subscription-delete-reading',input:{id}});
  const saved=await liveLedger();
  if(ack?.deleted!==true||ack.id!==id||saved.readings.some(row=>row.id===id))
   throw Error('Live reading deletion readback did not match');
  return saved;
 }),
};
const readLiveSnapshotWire=async(args:Record<string,unknown>)=>{
 const reply=await invokeLive<unknown>('shell_snapshot',{...args,mode:LIVE_SNAPSHOT_COMPACT_MODE});
 try{return await decodeLiveSnapshot(reply);}catch{throw Error('Invalid live snapshot');}
};
const readLiveSnapshot=async(range:DashboardRange):Promise<DashboardSnapshot>=>{
 const raw=await readLiveSnapshotWire({...range});
 try{return admitFixtureSnapshot(raw,range);}catch{throw Error('Invalid live snapshot');}
};
const startLiveRefreshReadback=(timeZone?:string)=>{
 let polling=false;
 const poll=async()=>{
  if(polling||pending||listeners.size===0||document.visibilityState!=='visible')return;
  polling=true;
  try{
   // A one-day read checks only the host's completion stamp. The shared App
   // reloads its current requested range on publication, leaving custom input alone.
   const {collection:{lastRefresh}}=await readLiveSnapshot(presetRange('today',new Date(),timeZone));
   if(pending||document.visibilityState!=='visible'||!lastRefresh)return;
   const {status,startedAt,finishedAt}=lastRefresh;
   if((status!=='ok'&&status!=='error')||typeof startedAt!=='string'||typeof finishedAt!=='string')return;
   const start=Date.parse(startedAt),finish=Date.parse(finishedAt);
   if(!Number.isFinite(start)||!Number.isFinite(finish)||start>finish||finish<=Date.parse(state.finishedAt??''))return;
   dropStartup();
   publish({status,startedAt,finishedAt,...(status==='error'?{errorMessage:'Scheduled refresh failed.'}:{})});
  }catch{/* A failed poll is not a new refresh outcome. Keep the last state. */}
  finally{polling=false;}
 };
 window.setInterval(poll,15_000);
 document.addEventListener('visibilitychange',poll);
};
const acceptedHeads=new WeakMap<DashboardSnapshot,GenerationHead>();
let witnessed=0;
const witnessCommit=(snapshot:DashboardSnapshot)=>{
 const head=acceptedHeads.get(snapshot);
 if(!head||head.generation<=witnessed)return;
 witnessed=head.generation;
 // Diagnostic only: host init, accepted transport and committed React tree
 // are distinct stages. Neither DOM nor invoke is proof of native pixels.
 document.documentElement.dataset.fixtureRenderedGeneration=String(head.generation);
 void invoke('shell_ledger',{action:'renderer-commit',input:{generation:head.generation,range:head.range}}).catch(()=>{});
};
const bridge:AiUsageHubBridge={
 getSnapshot:async(query)=>{
  if(query?.agents?.length)throw Error('Agent-filtered snapshot not exported');
  if(liveIdentity){
   const {timeZone}=await liveIdentity;
   if(query?.rolling24h===true){
    if(query.from!==undefined||query.to!==undefined)throw Error('Rolling range conflicts with custom dates');
    return readLiveSnapshot(presetRange('today',new Date(),timeZone));
   }
   const dates=query?.from===undefined&&query?.to===undefined?presetRange('today',new Date(),timeZone):query;
   const result=validateCustomRange(dates?.from??'',dates?.to??'');
   if(!result.ok)throw Error(result.message);
   if(result.days>MAX_CUSTOM_RANGE_DAYS)throw Error('Select at most 1,000 days.');
   if(startupBundle&&startupBundle.range.from===result.range.from&&startupBundle.range.to===result.range.to)return startupBundle.snapshot;
   return readLiveSnapshot(result.range);
  }
  const {range}=await identity();
  if(!range)throw Error('Fixture range unavailable');
  const dates={from:query?.from??range.from,to:query?.to??range.to};
  const read=await readCompleteGeneration({
   head:()=>invoke<GenerationHead>('shell_snapshot',{...dates,mode:'head'}),
   readPage:(generation,section,page)=>invoke<GenerationPage>('shell_snapshot',{...dates,mode:'page',generation,section,page}),
  });
  if(!read)throw Error('Fixture generation unavailable');
  const snapshot=admitFixtureSnapshot(read.snapshot,dates);
  if(synthetic()){
   acceptedHeads.set(snapshot,read.head);
   document.documentElement.dataset.fixtureAcceptedGeneration=String(read.head.generation);
  }
  return snapshot;
 },
 getRefreshState:async()=>state,
 refreshNow:refreshSnapshot,
 subscribeRefreshState:listener=>{listeners.add(listener);listener(state);return()=>{listeners.delete(listener);};},
 getAppInfo:async()=>{
  if(liveIdentity){
   const info=await liveIdentity;
   return {name:'AI Usage Hub (Live)',version:info.buildId,rangeLabel:'Selected date range',timeZone:info.timeZone,
    dataDir:info.dataDir??'Live profile',databasePath:info.databasePath??'Live profile SQLite',schemaVersion:info.schemaVersion??8};
  }
  return {name:'AI Usage Hub (M0 synthetic fixtures)',version:(await identity()).buildId,rangeLabel:'Sealed fixture range',timeZone:'Asia/Kolkata',dataDir:'Synthetic home',databasePath:'Sealed fixture data',schemaVersion:8};
 },
 getSettings:async()=>live?(await readLiveSettings()).settings:synthetic()?await hostSettings(settings):settings,
 updateSettings:async(patch)=>{
  if(live)return updateLiveSettings(patch);
  const native=synthetic();
  const next=fixtureSettingsPatch(patch,settings,native);
  if(native&&(patch.refreshIntervalMinutes!==undefined||patch.runInBackground!==undefined)){
   const minutes=next.refreshIntervalMinutes;
   const background=next.runInBackground;
   const reply=await invoke<{settings:{refreshIntervalMinutes:number;runInBackground:boolean}}>('shell_ledger',{action:'settings-set',input:{minutes,background}});
   if(reply.settings?.refreshIntervalMinutes!==minutes||reply.settings?.runInBackground!==background)
    throw Error('Native fixture settings readback did not match');
  }
  settings=next;return settings;
 },
 getCredentialStatuses:async()=>[],
 openCredentialWindow:unsupported,clearCredential:unsupported,openDataFolder:unsupported,
 getSubscriptionSnapshots:unsupported,addSubscriptionSnapshot:unsupported,
 getSubscriptionLedger:()=>live?liveLedger():synthetic()
  ?invoke('shell_ledger',{action:'valuation',input:null})
  :invoke('shell_ledger',{action:'read',input:null}),
 createSubscriptionProfile:async(input)=>{
  if(!live)return unsupported();
  dropStartup();
  const ack=await invokeLive<SubscriptionProfile>('shell_ledger',{action:'subscription-create',input});
  return verifyLedgerWrite(ack,(await liveLedger()).subscriptions);
 },
 addSubscriptionReading:async(input)=>{
  if(!live)return unsupported();
  dropStartup();
  const ack=await invokeLive<SubscriptionReading>('shell_ledger',{action:'subscription-add-reading',input});
  return verifyLedgerWrite(ack,(await liveLedger()).readings);
 },
 getConnectorCatalog:unsupported,getChatGptActivity:unsupported,importChatGptExport:unsupported,

 listApiAccounts:async()=>live?liveAccounts():synthetic()?(await accountStatus()).map(row=>metadataStatus(toProfile(row))):[],
 createApiAccount:async(input)=>{
  if(live){
   dropStartup();
   const {provider,alias}=input;
   const ack=await invokeLive<{status:string;account?:{id:string}}>('shell_ledger',{action:'account-create',input:{provider,alias}});
   const found=(await liveAccounts()).find(({profile})=>profile.id===ack?.account?.id&&profile.provider===provider&&profile.alias===alias.trim());
   if(ack?.status!=='ok'||!found)throw Error('Live account readback did not match');
   return found.profile;
  }
  if(!synthetic())return unsupported();
  const {provider,alias}=input;
  await invoke('shell_ledger',{action:'account-create',input:{provider,alias}});
  const rows=await accountStatus();
  const found=rows.find((row)=>row.provider===provider&&row.alias===alias);
  if(!found)throw Error('Synthetic account was not published');
  return toProfile(found);
 },
 setApiAccountEnabled:async(id,enabled)=>{
  if(live){
   dropStartup();
   const ack=await invokeLive<{status:string;account?:{id:string}}>('shell_ledger',{action:'account-set-enabled',input:{id,enabled}});
   const found=(await liveAccounts()).find(({profile})=>profile.id===id&&profile.enabled===enabled);
   if(ack?.status!=='ok'||ack.account?.id!==id||!found)throw Error('Live account state readback did not match');
   return found.profile;
  }
  if(!synthetic())return unsupported();
  await invoke('shell_ledger',{action:'account-set-enabled',input:{id,enabled}});
  const rows=await accountStatus();
  const found=rows.find((row)=>row.id===id);
  if(!found||found.enabled!==enabled)throw Error('Synthetic account state is unchanged');
  return toProfile(found);
 },
 openApiAccountCredentialWindow:unsupported,
 clearApiAccountCredential:unsupported,
 syncApiAccount:unsupported,
 getModelPricing:()=>live&&startupBundle?Promise.resolve(startupBundle.pricing as Awaited<ReturnType<AiUsageHubBridge['getModelPricing']>>):live?invokeLive('shell_pricing'):invoke('shell_pricing'),
 refreshModelPricing:()=>{dropStartup();return live?invokeLive('shell_refresh_pricing'):unsupported();},
 getExchangeRate:()=>live&&startupBundle?Promise.resolve(startupBundle.fx as Awaited<ReturnType<AiUsageHubBridge['getExchangeRate']>>):live?invokeLive('shell_fx'):invoke('shell_fx'),
 refreshExchangeRate:()=>{dropStartup();return live?invokeLive('shell_fx',{refresh:true}):unsupported();},
 getT3CodeGrokActivity:unsupported,
 listHistoricalPins:async()=>{throw Error('No synthetic historical pin registry');},
 addHistoricalPin:unsupported,
};
document.documentElement.dataset.nativePreview='true';
window.aiUsageHub=bridge;
window.addEventListener('hub:open-live-monitor',()=>{void (live?invokeLive('open_live_monitor').catch(()=>{}):invoke('open_live_monitor'));});
const loadLiveBoot=async()=>{
 const info=await liveIdentity;
 if(!info)throw Error('Live commands unavailable');
 const range=presetRange('today',new Date(),info.timeZone);
 const reply=await invoke<unknown>('shell_snapshot',{...range,mode:LIVE_SNAPSHOT_COMPACT_MODE,bootstrap:true});
 const decoded=await decodeLiveSnapshot(reply);
 const settingsRecord=decoded.settings;
 if(!isRecord(settingsRecord)||!isRecord(decoded.snapshot)||!isRecord(decoded.pricing)||!isRecord(decoded.fx)||!isRecord(decoded.ledger))throw Error('Invalid live startup');
 const parsed=parseDesktopSettingsFile('settings' in settingsRecord?settingsRecord.settings:settingsRecord,{offline:false});
 if(parsed.usedDefaults)throw Error('Invalid live settings');
 const ledger=decoded.ledger as {subscriptions?:unknown;readings?:unknown};
 if(!Array.isArray(ledger.subscriptions)||!Array.isArray(ledger.readings))throw Error('Invalid live subscription ledger');
 startupBundle={range,settings:parsed.settings,accounts:settingsRecord.accounts,pricing:decoded.pricing,fx:decoded.fx,ledger:ledger as SubscriptionLedgerState,snapshot:admitFixtureSnapshot(decoded.snapshot,range)};
 return parsed.settings;
};
void Promise.all([live?loadLiveBoot():invoke<DesktopSettingsV1>('shell_settings'),liveIdentity??identity()]).then(([loaded,{range,mode,timeZone}])=>{
 if(!live&&(!range||mode===LIVE_MODE))throw Error('Fixture identity mismatch');
 settings=synthetic()?{...defaultDesktopSettings({offline:true}),...(typeof loaded.refreshIntervalMinutes==='number'?{refreshIntervalMinutes:loaded.refreshIntervalMinutes as DesktopSettingsV1['refreshIntervalMinutes']}:{}),...(typeof loaded.runInBackground==='boolean'?{runInBackground:loaded.runInBackground}:{}),...(loaded.theme==='light'||loaded.theme==='dark'||loaded.theme==='system'||loaded.theme==='auto'?{theme:loaded.theme}:{})}:loaded;
 const root=document.getElementById('root');
 if(!root)throw Error('Missing root');
 if(live){document.documentElement.dataset.nativeLive='true';startLiveRefreshReadback(timeZone);}
 if(synthetic())document.documentElement.dataset.fixtureHostInitialized='true';
 createRoot(root).render(<StrictMode><App nativeLive={live} {...(live?{liveSubscriptionMutations}:{})} fixtureRange={live?undefined:range} onFixtureCommit={synthetic()?witnessCommit:undefined}/></StrictMode>);
}).catch(()=>{ const root=document.getElementById('root'); if(root)root.textContent=live?'Live initialization unavailable':'Sealed fixture initialization unavailable'; });
