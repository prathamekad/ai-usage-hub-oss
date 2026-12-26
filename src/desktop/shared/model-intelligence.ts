import type {ObservationSlice} from '../../storage/query.ts';
import type {StoredPerformanceEvent} from '../../storage/perf-store.ts';
import type {DashboardSnapshot} from '../../application/snapshot.ts';

const count=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
const label=(v:unknown):string|null=>typeof v==='string'&&v.trim()&&v.length<=160&&!/[\x00-\x1f\x7f]/.test(v)?v:null;
const effortVocabulary=new Set(['off','none','minimal','low','medium','high','xhigh','max']);
export const recordedEffort=(v:unknown):string|null=>typeof v==='string'&&effortVocabulary.has(v.toLowerCase())?v.toLowerCase():null;
const safeAdd=(a:number,b:number):number=>{const sum=a+b;if(!count(sum))throw Error('Counter outside safe integer range');return sum;};
const share=(n:number,d:number)=>d>0?n/d:null;
export interface ModelRank {provider:string|null;model:string;tokens:number;unknownTotalRows:number;shareOfMeasured:number|null}
export interface ModelIntelligence {
 basis:'selected_observation_totals'|'unavailable';
 models:readonly ModelRank[];measuredTokens:number|null;unattributedTokens:number|null;unknownTotalRows:number;
 modelCoverage:number|null;leaders:readonly ModelRank[];complete:boolean;coverageNote:string;
}
export function rankModels(slices:readonly ObservationSlice[],authoritativeSlices:boolean,coverageIssues:number):ModelIntelligence{
 const empty:ModelIntelligence={basis:'unavailable',models:[],measuredTokens:null,unattributedTokens:null,unknownTotalRows:0,modelCoverage:null,leaders:[],complete:false,coverageNote:'No selected observation evidence'};
 if(!authoritativeSlices||!slices.length)return empty;
 const groups=new Map<string,{provider:string|null;model:string;tokens:number;unknownTotalRows:number}>();
 let measured=0,unattributed=0,unknownRows=0,knownRows=0;
 try{
  for(const s of slices){
   const model=s.model.state==='known'?label(s.model.value):null;
   const provider=s.provider.state==='known'?label(s.provider.value):null;
   const amount=s.tokens.total.state==='known'&&count(s.tokens.total.value)?s.tokens.total.value:null;
   if(amount===null)unknownRows++;else{measured=safeAdd(measured,amount);knownRows++;}
   if(!model){if(amount!==null)unattributed=safeAdd(unattributed,amount);continue;}
   const k=JSON.stringify([provider,model]);
   const g=groups.get(k)??{provider,model,tokens:0,unknownTotalRows:0};
   if(amount===null)g.unknownTotalRows++;else g.tokens=safeAdd(g.tokens,amount);
   groups.set(k,g);
  }
 }catch{return {...empty,coverageNote:'Unsafe token total; ranking withheld'};}
 const models=[...groups.values()].map(g=>({...g,shareOfMeasured:share(g.tokens,measured)}))
 .sort((a,b)=>b.tokens-a.tokens||a.model.localeCompare(b.model)||String(a.provider).localeCompare(String(b.provider)));
 const top=models[0]?.tokens??0;
 const leaders=top>0?models.filter(m=>m.tokens===top):[];
 const complete=unknownRows===0&&unattributed===0&&coverageIssues===0&&models.every(m=>m.provider!==null);
 return {basis:'selected_observation_totals',models,measuredTokens:knownRows?measured:null,unattributedTokens:knownRows?unattributed:null,unknownTotalRows:unknownRows,
  modelCoverage:share(measured-unattributed,measured),leaders,complete,
  coverageNote:complete?'Complete within selected observed rows; not proof of all provider usage':'Partial measured-token ranking; missing totals, model/provider identity or source coverage may change the leader'};
}
export interface EffortCount {effort:string|null;count:number}
export interface ModelEffortCount extends EffortCount {provider:string|null;model:string|null}
export interface EffortLane {
 source:string;basis:'performance_event_settings'|'eligible_hermes_session_settings';
 total:number;known:number;unknown:number;coverage:number|null;conflicts:number;
 efforts:readonly EffortCount[];leaders:readonly EffortCount[];combinations:readonly ModelEffortCount[];
}
function lane(source:string,basis:EffortLane['basis'],rows:readonly (ModelEffortCount)[],conflicts=0):EffortLane{
 const efforts=new Map<string|null,number>(),pairs=new Map<string,ModelEffortCount>();let total=0,known=0;
 for(const r of rows){
  total=safeAdd(total,r.count);if(r.effort!==null)known=safeAdd(known,r.count);
  efforts.set(r.effort,safeAdd(efforts.get(r.effort)??0,r.count));
  const k=JSON.stringify([r.provider,r.model,r.effort]),old=pairs.get(k);
  pairs.set(k,{...r,count:safeAdd(old?.count??0,r.count)});
 }
 const distribution=[...efforts].map(([effort,count])=>({effort,count})).sort((a,b)=>b.count-a.count||String(a.effort).localeCompare(String(b.effort)));
 const attributed=distribution.filter(r=>r.effort!==null);
 const top=attributed[0]?.count??0;
 return {source,basis,total,known,unknown:total-known,coverage:share(known,total),conflicts,efforts:distribution,
  leaders:top>0?attributed.filter(r=>r.count===top):[],combinations:[...pairs.values()].sort((a,b)=>b.count-a.count||JSON.stringify(a).localeCompare(JSON.stringify(b)))};
}
export function performanceEffortLanes(events:readonly StoredPerformanceEvent[]):readonly EffortLane[]{
 // Distinct source event identities; conflicting copies become unattributed.
 // This is NOT API call count (Hermes has cumulative session call counters).
 const sources=new Map<string,Map<string,ModelEffortCount|null>>();
 for(const e of events){
  const source=label(e.sourceId),session=label(e.sessionKey),seq=label(e.eventSeq);
  if(!source||!session||!seq)continue;
  const key=JSON.stringify([session,seq]),m=sources.get(source)??new Map<string,ModelEffortCount|null>();
  const row={provider:label(e.provider),model:label(e.model),effort:recordedEffort(e.reasoningEffort),count:1};
  if(m.has(key)&&JSON.stringify(m.get(key))!==JSON.stringify(row))m.set(key,null);
  else if(!m.has(key))m.set(key,row);
  sources.set(source,m);
 }
 return [...sources].sort(([a],[b])=>a.localeCompare(b)).map(([source,rows])=>{
  const conflicts=[...rows.values()].filter(r=>r===null).length;
  return lane(source,'performance_event_settings',[...rows.values()].map(r=>r??{provider:null,model:null,effort:null,count:1}),conflicts);
 });
}
export function hermesSessionEffort(rows:DashboardSnapshot['reasoningConfig']):EffortLane|null{
 if(!rows?.length)return null;
 try{
  const seen=new Set<string>();
  const values=rows.map(r=>{
   const model=label(r.model),effort=recordedEffort(r.effort);
   if(!model||!count(r.sessions)||r.sessions===0)throw Error('Invalid cohort');
   const key=JSON.stringify([model,effort]);if(seen.has(key))throw Error('Duplicate cohort');seen.add(key);
   return {provider:null,model,effort,count:r.sessions};
  });
  return lane('Hermes session configuration','eligible_hermes_session_settings',values);
 }catch{return null;}
}