/**
 * Exact-rate historical valuation foundation. Backend-only; no network or
 * mutable current-price catalog. Rates are deliberately scoped to exact SKUs
 * and documented intervals. Unknown tier/TTL/time cannot be inferred.
 */
import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {TokenCounts} from '../domain/tokens.ts';

export interface HistoricalRate {
  readonly sku: {
    readonly provider:string; readonly product:string; readonly model:string;
    readonly tier:string; readonly region:string; readonly mode:string;
    readonly contextBand:string; readonly cacheTtl:string;
  };
  readonly effectiveFrom:string;
  readonly effectiveTo:string; // exclusive, UTC
  readonly recordedAt:string;
  readonly sourceKind:'official_reviewed'|'manual_attested';
  readonly sourceRef:string;
  readonly sourceDigest:string;
  readonly rates: {readonly input:string;readonly cacheRead:string;readonly cacheWrite:string;readonly output:string;readonly reasoning:string};
}
export type HistoricalFx = {
  readonly effectiveDate:string; readonly recordedAt:string;
  readonly inrPerUsd:string; readonly sourceRef:string; readonly sourceDigest:string;
};
export interface SkuAssignment {
  readonly sourceId:string; readonly model:string;
  readonly sku:HistoricalRate['sku'];
  readonly effectiveFrom:string; readonly effectiveTo:string; readonly recordedAt:string;
  readonly sourceKind:'manual_attested';
  readonly sourceRef:string; readonly sourceDigest:string;
}
export type TokenSemantic = 'exclusive_components' | 'reported_total_excludes_reasoning';
export interface SemanticPin {
  readonly sourceId:string;
  readonly semantic:TokenSemantic;
  readonly effectiveFrom:string; readonly effectiveTo:string; readonly recordedAt:string;
  readonly sourceKind:'official_reviewed';
  readonly sourceRef:string; readonly sourceDigest:string;
}
export interface TokenVector {
  readonly input:number; readonly cacheRead:number; readonly cacheWrite:number;
  readonly output:number; readonly reasoning:number; readonly total:number;
}
export interface HostValuationEvidence {
  readonly contract:'historical-valuation-evidence-v1';
  readonly observationId:string;
  readonly contentDigest:string;
  readonly sourceId:string;
  readonly model:string;
  readonly date:string;
  readonly tokens:TokenVector;
  readonly sku:HistoricalRate['sku'];
  readonly assignmentId:string;
  readonly effectiveFrom:string;
  readonly effectiveTo:string;
  readonly rateId:string;
  readonly rates:HistoricalRate['rates'];
  readonly semanticId:string | null;
  readonly semantic:TokenSemantic | null;
  readonly fxId:string | null;
  readonly fxDate:string | null;
  readonly inrPerUsd:string | null;
  readonly usdNumerator:string;
  readonly usdDenominator:'1000000000000';
  readonly inrNumerator:string | null;
  readonly inrDenominator:'1000000000000000000' | null;
  readonly evidenceDigest:string;
}
export interface HistoricalValuationLane {
  readonly contract:'historical-valuation-lane-v1';
  readonly asOf:string;
  readonly evidence:readonly HostValuationEvidence[];
  readonly withheld:readonly {readonly id:string; readonly reason:string}[];
  readonly coverage:{readonly eligible:number; readonly priced:number; readonly complete:boolean; readonly text:string};
  readonly usd:{readonly numerator:string; readonly denominator:'1000000000000'} | null;
  readonly inr:{readonly numerator:string; readonly denominator:'1000000000000000000'} | null;
}
export interface ValuationSlice {
  readonly sourceId:string;
  readonly model:string | null;
  readonly date:string;
  readonly tokens:TokenCounts;
}
const stamp=(s:string)=>Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s;
const date=(s:string)=>/^\d{4}-\d\d-\d\d$/.test(s)&&stamp(s+'T00:00:00.000Z');
const digest=(s:string)=>/^[a-f0-9]{64}$/.test(s);
const scalar=(s:string)=>typeof s==='string'&&s.length>0&&s.length<=256&&s.trim()===s;
const skuKeys=['provider','product','model','tier','region','mode','contextBand','cacheTtl'] as const;
const rateKeys=['input','cacheRead','cacheWrite','output','reasoning'] as const;
export function quoteHistoricalComponents(rates: HistoricalRate['rates'], tokens: TokenCounts): {usdNumerator: string; usdDenominator: string} | null {
  let units = 0n, total = 0n;
  for (const k of rateKeys) {
    const metric = tokens[k];
    if (metric.state !== 'known' && metric.state !== 'not_applicable') return null;
    const n = metric.state === 'known' ? metric.value : 0;
    if (!Number.isSafeInteger(n) || n < 0) return null;
    total += BigInt(n);
    let rate: bigint;
    try { rate = scaled(rates[k]); } catch { return null; }
    units += BigInt(n) * rate;
  }
  if (tokens.total.state !== 'known' || !Number.isSafeInteger(tokens.total.value) || BigInt(tokens.total.value) !== total) return null;
  return {usdNumerator: units.toString(), usdDenominator: '1000000000000'};
}
// Rates in USD per 1M tokens, or INR per USD; exact six-decimal units.
const scaled=(s:string):bigint=>{
  if(typeof s!=='string'||!/^(?:0|[1-9]\d{0,3})(?:\.\d{1,6})?$/.test(s))throw Error('invalid decimal rate');
  const [whole,frac='']=s.split('.');
  const n=BigInt(whole!)*1000000n+BigInt(frac.padEnd(6,'0'));
  if(n>1000000000n)throw Error('rate out of bounds');
  return n;
};
const canonical=(v:unknown):string=>{
  if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';
  if(v!==null&&typeof v==='object')return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical((v as Record<string,unknown>)[k])).join(',')+'}';
  return JSON.stringify(v);
};
const idOf=(payload:string)=>createHash('sha256').update(payload,'utf8').digest('hex');
const skuKey=(sku:HistoricalRate['sku'])=>canonical(skuKeys.map(k=>sku[k]));
const validSku=(sku:HistoricalRate['sku'])=>skuKeys.every(k=>scalar(sku[k])&&!['unknown','*','all'].includes(sku[k].toLowerCase()));
function normalizeRate(r:HistoricalRate):HistoricalRate{
  if(!validSku(r.sku)||!stamp(r.effectiveFrom)||!stamp(r.effectiveTo)||r.effectiveFrom>=r.effectiveTo||
    !stamp(r.recordedAt)||!['official_reviewed','manual_attested'].includes(r.sourceKind)||!scalar(r.sourceRef)||!digest(r.sourceDigest))throw Error('invalid rate evidence');
  for(const k of rateKeys)scaled(r.rates[k]);
  return {sku:Object.fromEntries(skuKeys.map(k=>[k,r.sku[k]])) as unknown as HistoricalRate['sku'],
    effectiveFrom:r.effectiveFrom,effectiveTo:r.effectiveTo,recordedAt:r.recordedAt,sourceKind:r.sourceKind,sourceRef:r.sourceRef,sourceDigest:r.sourceDigest,
    rates:Object.fromEntries(rateKeys.map(k=>[k,r.rates[k]])) as unknown as HistoricalRate['rates']};
}
function normalizeFx(f:HistoricalFx):HistoricalFx{
  if(!date(f.effectiveDate)||!stamp(f.recordedAt)||!scalar(f.sourceRef)||!digest(f.sourceDigest)||scaled(f.inrPerUsd)<=0n)throw Error('invalid FX evidence');
  return {effectiveDate:f.effectiveDate,recordedAt:f.recordedAt,inrPerUsd:f.inrPerUsd,sourceRef:f.sourceRef,sourceDigest:f.sourceDigest};
}
function normalizeSku(row:SkuAssignment):SkuAssignment{
  if(!scalar(row.sourceId)||!scalar(row.model)||!validSku(row.sku)||!stamp(row.effectiveFrom)||!stamp(row.effectiveTo)||row.effectiveFrom>=row.effectiveTo||
    !stamp(row.recordedAt)||row.sourceKind!=='manual_attested'||!scalar(row.sourceRef)||!digest(row.sourceDigest))throw Error('invalid SKU assignment');
  return {sourceId:row.sourceId,model:row.model,sku:Object.fromEntries(skuKeys.map(k=>[k,row.sku[k]])) as HistoricalRate['sku'],
    effectiveFrom:row.effectiveFrom,effectiveTo:row.effectiveTo,recordedAt:row.recordedAt,sourceKind:'manual_attested',sourceRef:row.sourceRef,sourceDigest:row.sourceDigest};
}
function normalizeSemantic(row:SemanticPin):SemanticPin{
  if(!scalar(row.sourceId)||(row.semantic!=='exclusive_components'&&row.semantic!=='reported_total_excludes_reasoning')||
    !stamp(row.effectiveFrom)||!stamp(row.effectiveTo)||row.effectiveFrom>=row.effectiveTo||!stamp(row.recordedAt)||
    row.sourceKind!=='official_reviewed'||!scalar(row.sourceRef)||!digest(row.sourceDigest))throw Error('invalid token semantic');
  return {sourceId:row.sourceId,semantic:row.semantic,effectiveFrom:row.effectiveFrom,effectiveTo:row.effectiveTo,recordedAt:row.recordedAt,
    sourceKind:'official_reviewed',sourceRef:row.sourceRef,sourceDigest:row.sourceDigest};
}
export function tokenVector(tokens:TokenCounts|null|undefined):TokenVector|null{
  if(!tokens)return null;
  const out={} as Record<string,number>;
  for(const key of ['input','cacheRead','cacheWrite','output','reasoning','total'] as const){
    const metric=tokens[key];
    if(!metric||metric.state!=='known'||!Number.isSafeInteger(metric.value)||metric.value<0)return null;
    out[key]=metric.value;
  }
  return out as unknown as TokenVector;
}
export function utcDayInterval(day:string):{from:string;to:string}|null{
  if(!date(day))return null;
  const from=day+'T00:00:00.000Z';
  const end=new Date(Date.parse(from));
  end.setUTCDate(end.getUTCDate()+1);
  return {from,to:end.toISOString()};
}
export function historicalObservationId(sourceId:string,day:string,model:string){
  return `usage:${sourceId}:${day}:${model}`;
}
export function observationContentDigest(identity:{sourceId:string;model:string;date:string;tokens:TokenVector}){
  return idOf(canonical({sourceId:identity.sourceId,model:identity.model,date:identity.date,tokens:identity.tokens}));
}
export function quoteBoundComponents(rates:HistoricalRate['rates'],tokens:TokenVector,semantic:TokenSemantic|null):{usdNumerator:string;usdDenominator:'1000000000000'}|null{
  const names=['input','cacheRead','cacheWrite','output','reasoning','total'] as const;
  if(names.some(key=>!Number.isSafeInteger(tokens[key])||tokens[key]<0))return null;
  const exclusive=rateKeys.reduce((sum,key)=>sum+BigInt(tokens[key]),0n);
  const reported=BigInt(tokens.input)+BigInt(tokens.cacheRead)+BigInt(tokens.cacheWrite)+BigInt(tokens.output);
  if(semantic==='reported_total_excludes_reasoning'){if(BigInt(tokens.total)!==reported)return null;}
  else if(exclusive!==BigInt(tokens.total))return null;
  let units=0n;
  try{for(const key of rateKeys)units+=BigInt(tokens[key])*scaled(rates[key]);}catch{return null;}
  return {usdNumerator:units.toString(),usdDenominator:'1000000000000'};
}
function sealDigest(body:Omit<HostValuationEvidence,'evidenceDigest'>){
  return idOf(canonical(body));
}
export function verifyHostValuationEvidence(observation:{
  readonly id:string; readonly sourceId:string; readonly model:string; readonly date:string;
  readonly tokens:TokenVector|null; readonly assignedSku?:HistoricalRate['sku']|null;
  readonly usageFrom?:string|null; readonly usageTo?:string|null;
}, evidence:Partial<HostValuationEvidence>|null|undefined):{ok:true}|{ok:false;reason:string}{
  if(!evidence||evidence.contract!=='historical-valuation-evidence-v1'||!observation.tokens)return {ok:false,reason:'quote_substitution'};
  if(evidence.observationId!==observation.id||evidence.sourceId!==observation.sourceId||evidence.model!==observation.model||evidence.date!==observation.date)return {ok:false,reason:'quote_substitution'};
  if(!evidence.tokens||canonical(evidence.tokens)!==canonical(observation.tokens))return {ok:false,reason:'quote_substitution'};
  if(evidence.contentDigest!==observationContentDigest({sourceId:observation.sourceId,model:observation.model,date:observation.date,tokens:observation.tokens}))return {ok:false,reason:'quote_substitution'};
  const interval=utcDayInterval(observation.date);
  if(!interval||evidence.effectiveFrom!==interval.from||evidence.effectiveTo!==interval.to)return {ok:false,reason:'wrong_dates'};
  if((observation.usageFrom&&observation.usageFrom!==evidence.effectiveFrom)||(observation.usageTo&&observation.usageTo!==evidence.effectiveTo))return {ok:false,reason:'wrong_dates'};
  if(!observation.assignedSku||!evidence.sku||skuKey(evidence.sku)!==skuKey(observation.assignedSku))return {ok:false,reason:'wrong_sku'};
  if(typeof evidence.rateId!=='string'||!digest(evidence.rateId)||typeof evidence.assignmentId!=='string'||!digest(evidence.assignmentId)||!evidence.rates)return {ok:false,reason:'historical_quote_unbound'};
  const quoted=quoteBoundComponents(evidence.rates,observation.tokens,evidence.semantic??null);
  if(!quoted||quoted.usdNumerator!==evidence.usdNumerator||evidence.usdDenominator!=='1000000000000')return {ok:false,reason:'fabricated_amount'};
  const claimsFx=evidence.fxId!=null||evidence.inrNumerator!=null||evidence.inrPerUsd!=null||evidence.fxDate!=null;
  if(claimsFx){
    if(!evidence.fxId||!digest(evidence.fxId)||evidence.fxDate!==observation.date||!evidence.inrPerUsd||evidence.inrDenominator!=='1000000000000000000')return {ok:false,reason:'mismatched_fx'};
    let inr:string;
    try{inr=(BigInt(quoted.usdNumerator)*scaled(evidence.inrPerUsd)).toString();}catch{return {ok:false,reason:'mismatched_fx'};}
    if(evidence.inrNumerator!==inr)return {ok:false,reason:'mismatched_fx'};
  }else if(evidence.inrDenominator!=null)return {ok:false,reason:'mismatched_fx'};
  const {evidenceDigest:claimed,...body}=evidence as HostValuationEvidence;
  if(claimed!==sealDigest(body))return {ok:false,reason:'historical_quote_unbound'};
  return {ok:true};
}
export function emptyHistoricalLane(asOf:string,text='Historical valuation registry is not present; no quote was injected.'):HistoricalValuationLane{
  return {contract:'historical-valuation-lane-v1',asOf,evidence:[],withheld:[],coverage:{eligible:0,priced:0,complete:false,text},usd:null,inr:null};
}
const ownRecord=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const exactKeys=(value:Record<string,unknown>,keys:readonly string[])=>Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
export function parseManualPin(input:unknown,recordedAt:string):{kind:'rate';value:HistoricalRate}|{kind:'fx';value:HistoricalFx}|{kind:'sku';value:SkuAssignment}|null{
  if(!stamp(recordedAt)||!ownRecord(input)||typeof input['kind']!=='string')return null;
  const sourceRef=input['sourceRef'];
  const sourceDigest=input['sourceDigest'];
  if(typeof sourceRef!=='string'||typeof sourceDigest!=='string'||sourceRef.includes('\\')||sourceRef.includes('..'))return null;
  if(input['kind']==='fx'){
    if(!exactKeys(input,['kind','effectiveDate','inrPerUsd','sourceRef','sourceDigest']))return null;
    if(typeof input['effectiveDate']!=='string'||typeof input['inrPerUsd']!=='string')return null;
    return {kind:'fx',value:normalizeFx({effectiveDate:input['effectiveDate'],recordedAt,inrPerUsd:input['inrPerUsd'],sourceRef,sourceDigest})};
  }
  const sku=input['sku'];
  if(!ownRecord(sku)||!exactKeys(sku,skuKeys)||!skuKeys.every(key=>typeof sku[key]==='string'))return null;
  const typedSku=sku as unknown as HistoricalRate['sku'];
  if(input['kind']==='sku'){
    if(!exactKeys(input,['kind','sourceId','model','sku','effectiveFrom','effectiveTo','sourceRef','sourceDigest']))return null;
    if(typeof input['sourceId']!=='string'||typeof input['model']!=='string'||typeof input['effectiveFrom']!=='string'||typeof input['effectiveTo']!=='string')return null;
    return {kind:'sku',value:normalizeSku({sourceId:input['sourceId'],model:input['model'],sku:typedSku,effectiveFrom:input['effectiveFrom'],effectiveTo:input['effectiveTo'],recordedAt,sourceKind:'manual_attested',sourceRef,sourceDigest})};
  }
  if(input['kind']!=='rate'||!exactKeys(input,['kind','sku','effectiveFrom','effectiveTo','rates','sourceRef','sourceDigest']))return null;
  const rates=input['rates'];
  if(!ownRecord(rates)||!exactKeys(rates,rateKeys)||!rateKeys.every(key=>typeof rates[key]==='string')||typeof input['effectiveFrom']!=='string'||typeof input['effectiveTo']!=='string')return null;
  return {kind:'rate',value:normalizeRate({sku:typedSku,effectiveFrom:input['effectiveFrom'],effectiveTo:input['effectiveTo'],recordedAt,sourceKind:'manual_attested',sourceRef,sourceDigest,rates:rates as HistoricalRate['rates']})};
}
export function readHistoricalValuation(db:DatabaseSync){
  const present=db.prepare("SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name='historical_valuation_v1'").get();
  return present?openHistoricalValuation(db):null;
}
export function openHistoricalValuation(db:DatabaseSync){
  db.exec("CREATE TABLE IF NOT EXISTS historical_valuation_v1 (id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('rate','fx','sku','semantics')),payload TEXT NOT NULL)");
  const insert=(kind:'rate'|'fx'|'sku'|'semantics',value:HistoricalRate|HistoricalFx|SkuAssignment|SemanticPin)=>{
    const payload=canonical(value),id=idOf(kind+':'+payload);
    db.prepare('INSERT OR IGNORE INTO historical_valuation_v1(id,kind,payload) VALUES(?,?,?)').run(id,kind,payload);
    const existing=db.prepare('SELECT kind,payload FROM historical_valuation_v1 WHERE id=?').get(id) as {kind?:string;payload?:string}|undefined;
    if(existing?.kind!==kind||existing.payload!==payload)throw Error('historical registry identity conflict');
    return id;
  };
  const load=<T>(kind:'rate'|'fx'|'sku'|'semantics',id:string):T=>{
    const row=db.prepare('SELECT kind,payload FROM historical_valuation_v1 WHERE id=?').get(id) as {kind?:string;payload?:string}|undefined;
    if(row?.kind!==kind||typeof row.payload!=='string'||idOf(kind+':'+row.payload)!==id)throw Error('unverified historical version');
    const value=JSON.parse(row.payload) as T;
    const normalized=kind==='rate'?normalizeRate(value as HistoricalRate):kind==='fx'?normalizeFx(value as HistoricalFx):kind==='sku'?normalizeSku(value as SkuAssignment):normalizeSemantic(value as SemanticPin);
    if(canonical(normalized)!==row.payload)throw Error('invalid historical version');
    return normalized as T;
  };
  const rows=(kind:'rate'|'fx'|'sku'|'semantics')=>db.prepare('SELECT id FROM historical_valuation_v1 WHERE kind=? ORDER BY id').all(kind).map(r=>String((r as {id:string}).id));
  const addRate=(r:HistoricalRate)=>insert('rate',normalizeRate(r));
  const addFx=(f:HistoricalFx)=>insert('fx',normalizeFx(f));
  const addSku=(row:SkuAssignment)=>insert('sku',normalizeSku(row));
  const addSemantic=(row:SemanticPin)=>insert('semantics',normalizeSemantic(row));
  const resolveRate=(sku:HistoricalRate['sku'],from:string,to:string,asOf:string):string|null=>{
    if(!validSku(sku)||!stamp(from)||!stamp(to)||!stamp(asOf)||from>=to)return null;
    const eligible=rows('rate').filter(id=>{
      const r=load<HistoricalRate>('rate',id);
      return skuKey(r.sku)===skuKey(sku)&&r.recordedAt<=asOf&&r.effectiveFrom<to&&r.effectiveTo>from;
    });
    // Overlapping distinct evidence versions require explicit adjudication.
    // Do not select the most recent mutable observation automatically.
    if(eligible.length!==1)return null;
    const selected=load<HistoricalRate>('rate',eligible[0]!);
    return selected.effectiveFrom<=from&&selected.effectiveTo>=to?eligible[0]!:null;
  };
  const resolveFx=(effectiveDate:string,asOf:string):string|null=>{
    if(!date(effectiveDate)||!stamp(asOf))return null;
    const eligible=rows('fx').filter(id=>{const f=load<HistoricalFx>('fx',id);return f.effectiveDate===effectiveDate&&f.recordedAt<=asOf;});
    return eligible.length===1?eligible[0]!:null;
  };
  const value=(rateId:string,sku:HistoricalRate['sku'],from:string,to:string,tokens:TokenCounts,fxId?:string,fxDate?:string)=>{
    const r=load<HistoricalRate>('rate',rateId);
    if(!stamp(from)||!stamp(to)||from>=to||from<r.effectiveFrom||to>r.effectiveTo||skuKey(sku)!==skuKey(r.sku))return null;
    const quoted=quoteHistoricalComponents(r.rates,tokens);
    if(!quoted)return null;
    let inrNumerator:string|undefined;
    if(fxId){const f=load<HistoricalFx>('fx',fxId);if(f.effectiveDate!==fxDate)return null;inrNumerator=(BigInt(quoted.usdNumerator)*scaled(f.inrPerUsd)).toString();}
    return {rateId,usdNumerator:quoted.usdNumerator,usdDenominator:quoted.usdDenominator,...(fxId?{fxId,inrNumerator:inrNumerator!,inrDenominator:'1000000000000000000'}:{})};
  };
  const list=()=>({
    rates:rows('rate').map(id=>({id,...load<HistoricalRate>('rate',id)})),
    fx:rows('fx').map(id=>({id,...load<HistoricalFx>('fx',id)})),
    sku:rows('sku').map(id=>({id,...load<SkuAssignment>('sku',id)})),
    semantics:rows('semantics').map(id=>({id,...load<SemanticPin>('semantics',id)})),
  });
  const project=(slices:readonly ValuationSlice[],asOf:string):HistoricalValuationLane=>{
    if(!stamp(asOf))return emptyHistoricalLane(asOf,'historical valuation withheld: invalid as-of');
    const evidence:HostValuationEvidence[]=[];
    const withheld:{id:string;reason:string}[]=[];
    for(const slice of slices){
      const id=slice.model?historicalObservationId(slice.sourceId,slice.date,slice.model):'invalid';
      const tokens=tokenVector(slice.tokens);
      const interval=utcDayInterval(slice.date);
      if(!slice.model||!tokens||!interval){withheld.push({id,reason:!slice.model?'model_unknown':'token_components_incomplete'});continue;}
      const assignments=rows('sku').map(assignmentId=>({assignmentId,row:load<SkuAssignment>('sku',assignmentId)})).filter(item=>
        item.row.sourceId===slice.sourceId&&item.row.model===slice.model&&item.row.recordedAt<=asOf&&item.row.effectiveFrom<=interval.from&&item.row.effectiveTo>=interval.to);
      if(assignments.length!==1){withheld.push({id,reason:assignments.length?'sku_not_unique':'sku_unresolved'});continue;}
      const assignment=assignments[0]!;
      let semanticId:string|null=null;
      let semantic:TokenSemantic|null=null;
      if(slice.sourceId==='t3code-grok-usage'){
        const pins=rows('semantics').map(pinId=>({pinId,row:load<SemanticPin>('semantics',pinId)})).filter(item=>
          item.row.sourceId===slice.sourceId&&item.row.recordedAt<=asOf&&item.row.effectiveFrom<=interval.from&&item.row.effectiveTo>=interval.to);
        if(pins.length!==1){withheld.push({id,reason:'grok_token_semantics_unverified'});continue;}
        semanticId=pins[0]!.pinId;
        semantic=pins[0]!.row.semantic;
      }
      const rateId=resolveRate(assignment.row.sku,interval.from,interval.to,asOf);
      if(!rateId){withheld.push({id,reason:'historical_rate_unpinned'});continue;}
      const rate=load<HistoricalRate>('rate',rateId);
      if(skuKey(rate.sku)!==skuKey(assignment.row.sku)){withheld.push({id,reason:'wrong_sku'});continue;}
      const bound=quoteBoundComponents(rate.rates,tokens,semantic);
      if(!bound){withheld.push({id,reason:'token_components_not_exclusive'});continue;}
      const fxId=resolveFx(slice.date,asOf);
      const fx=fxId?load<HistoricalFx>('fx',fxId):null;
      const inrNumerator=fx?(BigInt(bound.usdNumerator)*scaled(fx.inrPerUsd)).toString():null;
      const body:Omit<HostValuationEvidence,'evidenceDigest'>={
        contract:'historical-valuation-evidence-v1',observationId:id,
        contentDigest:observationContentDigest({sourceId:slice.sourceId,model:slice.model,date:slice.date,tokens}),
        sourceId:slice.sourceId,model:slice.model,date:slice.date,tokens,sku:rate.sku,assignmentId:assignment.assignmentId,
        effectiveFrom:interval.from,effectiveTo:interval.to,rateId,rates:rate.rates,semanticId,semantic,
        fxId:fxId??null,fxDate:fx?slice.date:null,inrPerUsd:fx?.inrPerUsd??null,
        usdNumerator:bound.usdNumerator,usdDenominator:'1000000000000',
        inrNumerator,inrDenominator:fx?'1000000000000000000':null,
      };
      evidence.push({...body,evidenceDigest:sealDigest(body)});
    }
    const priced=evidence.length;
    const eligible=slices.length;
    const usd=priced>0?{numerator:evidence.reduce((sum,row)=>sum+BigInt(row.usdNumerator),0n).toString(),denominator:'1000000000000' as const}:null;
    const inr=priced>0&&evidence.every(row=>row.inrNumerator!==null)?{numerator:evidence.reduce((sum,row)=>sum+BigInt(row.inrNumerator!),0n).toString(),denominator:'1000000000000000000' as const}:null;
    const complete=eligible>0&&priced===eligible&&inr!==null;
    const text=eligible===0?'No usage observations in range for historical valuation':
      `${priced} / ${eligible} observations historically priced`+(complete?'':'; incomplete')+(inr?'; pinned INR included':'; INR withheld without a unique FX pin');
    return {contract:'historical-valuation-lane-v1',asOf,evidence,withheld,coverage:{eligible,priced,complete,text},usd,inr};
  };
  return {addRate,addFx,addSku,addSemantic,resolveRate,resolveFx,value,list,project};
}