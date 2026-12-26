/** Native Antigravity SQLite generation telemetry. Local-only, no credentials or network.
 * Internal protobuf mapping corroborated by pew docs/51-antigravity-support.md
 * and codeburn docs/providers/antigravity.md; strict shape and matching step checks.
 */
import {existsSync,readdirSync,lstatSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {projectIdentity} from '../attribution/project.ts';
import {known,notProvided} from '../domain/availability.ts';
import {formatDateKey} from '../domain/grain.ts';
import {hashTelemetryFields} from '../domain/ids.ts';
import {tokenCounts} from '../domain/tokens.ts';
import type {RecordTimestamps,UsageRecord} from '../domain/records.ts';
import {collectResult,diagnostic} from './types.ts';
import type {HistoryCollector,CollectorContext} from './types.ts';

const SOURCE='antigravity-native';
const TRANSPORT_ERROR_NO_USAGE='transport_error_no_usage';
type Field={tag:number;value:bigint|Uint8Array};
function varint(b:Uint8Array,p:{i:number}):bigint{
  let value=0n;
  for(let n=0;n<10;n++){
    if(p.i>=b.length)throw Error('truncated varint');
    const v=b[p.i++]!;
    if(n===9&&v>1)throw Error('invalid varint');
    value|=BigInt(v&127)<<BigInt(7*n);
    if(v<128)return value;
  }
  throw Error('invalid varint');
}
function fields(b:Uint8Array):Field[]{
  const p={i:0},out:Field[]=[];
  while(p.i<b.length){
    if(out.length>10000)throw Error('field limit');
    const t=varint(b,p),tag=Number(t>>3n),wire=Number(t&7n);
    if(tag<1||tag>536870911)throw Error('invalid field');
    if(wire===0)out.push({tag,value:varint(b,p)});
    else if(wire===2){
      const len=Number(varint(b,p));
      if(!Number.isSafeInteger(len)||len<0||len>b.length-p.i)throw Error('invalid length');
      out.push({tag,value:b.subarray(p.i,p.i+len)});p.i+=len;
    }else if(wire===1||wire===5){p.i+=wire===1?8:4;if(p.i>b.length)throw Error('truncated fixed');}
    else throw Error('unsupported wire type');
  }
  return out;
}
function one(f:Field[],tag:number):bigint|Uint8Array|undefined{
  const v=f.filter(x=>x.tag===tag);if(v.length>1)throw Error('duplicate scalar');return v[0]?.value;
}
function bytes(f:Field[],tag:number):Uint8Array{
  const v=one(f,tag);if(!(v instanceof Uint8Array))throw Error('missing message');return v;
}
/** The trajectory metadata repeats workspace entries at tag 1, with the local folder URI at entry tag 1. */
export function readAntigravityWorkspace(db:DatabaseSync,home:string){
  try{
    if(!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='trajectory_metadata_blob'").get())return null;
    const rows=db.prepare('SELECT CASE WHEN length(data) BETWEEN 1 AND 1048576 THEN data END AS data FROM trajectory_metadata_blob LIMIT 2').all();
    const data=rows[0]?.data;
    if(rows.length!==1||!(data instanceof Uint8Array))return null;
    const roots=fields(data).filter(entry=>entry.tag===1);
    let project:ReturnType<typeof projectIdentity>=null;
    for(const {value} of roots){
      if(!(value instanceof Uint8Array))return null;
      const uri=new TextDecoder('utf8',{fatal:true}).decode(bytes(fields(value),1));
      // Don't resolve the path on disk, follow a remote authority, or inspect any other text fields.
      if(!/^file:\/\/\/[^/?#][^?#]*$/i.test(uri)||/%(?:2f|5c)/i.test(uri))return null;
      const pathname=decodeURIComponent(uri.slice('file://'.length));
      if(/[\u0000-\u001f\u007f\\]/.test(pathname)||pathname.split('/').some(part=>part==='.'||part==='..'))return null;
      const local=/^\/[a-z]:\//i.test(pathname)?pathname.slice(1):pathname;
      const candidate=projectIdentity({workingDirectory:local,home});
      if(!candidate||project&&project.projectId!==candidate.projectId)return null;
      project=candidate;
    }
    return project;
  }catch{return null;}
}
function count(f:Field[],tag:number,required=false):number{
  const v=one(f,tag);if(v===undefined&&!required)return 0;
  if(typeof v!=='bigint'||v>BigInt(Number.MAX_SAFE_INTEGER))throw Error('invalid counter');
  return Number(v);
}
function label(f:Field[],tag:number):string{
  const b=bytes(f,tag);if(b.length<1||b.length>128)throw Error('invalid label');
  const s=new TextDecoder('utf8',{fatal:true}).decode(b);
  if(!/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]*$/.test(s))throw Error('invalid label');return s;
}
function indices(f:Field[]):number[]{
  const result:number[]=[];
  for(const {value} of f.filter(x=>x.tag===2)){
    const add=(x:bigint)=>{if(x>10000000n||result.length>=10000)throw Error('invalid step index');result.push(Number(x));};
    if(typeof value==='bigint')add(value);else{const p={i:0};while(p.i<value.length)add(varint(value,p));}
  }
  if(!result.length||new Set(result).size!==result.length)throw Error('invalid step mapping');
  return result;
}
type Counts={input:number;cacheRead:number;cacheWrite:number;output:number;reasoning:number;total:number;modelEnum:number};
function usage(f:Field[]):Counts{
  const modelEnum=count(f,1,true),input=count(f,2),cacheWrite=count(f,4),cacheRead=count(f,5),
    fullOutput=count(f,3),reasoning=count(f,9),output=count(f,10);
  if(!modelEnum||fullOutput!==output+reasoning)throw Error('unsupported output accounting');
  const total=input+cacheRead+cacheWrite+fullOutput;
  if(!Number.isSafeInteger(total)||total<=0)throw Error('invalid usage');
  return {input,cacheRead,cacheWrite,output,reasoning,total,modelEnum};
}
function stamp(f:Field[],tag:number):bigint{
  const t=fields(bytes(f,tag)),s=count(t,1,true),n=count(t,2);
  if(s<1577836800||s*1000>Date.now()+86400000||n>=1000000000)throw Error('invalid timestamp');
  return BigInt(s)*1000000000n+BigInt(n);
}
// Round outwards at storage precision so a sub-millisecond boundary never admits crossing usage.
const instant=(ns:bigint,ceil=false)=>new Date(Number((ns+(ceil?999999n:0n))/1000000n)).toISOString();
type Bounds=Omit<RecordTimestamps,'recordedAt'>;
function same(a:Counts,b:Counts):boolean{return Object.keys(a).every(k=>a[k as keyof Counts]===b[k as keyof Counts]);}
function classifyFailure(data:Uint8Array|undefined,err:unknown):string{
  if(data){
    try{
      const top=fields(data);
      const hasError=top.some(x=>x.tag===5);
      const hasStep=top.some(x=>x.tag===2);
      if(hasError&&!hasStep)return TRANSPORT_ERROR_NO_USAGE;
    }catch{/* fall through */}
  }
  const msg=err instanceof Error?err.message:'';
  if(msg.includes('no matching measured step'))return 'no_matching_step';
  if(msg.includes('unsupported output accounting'))return 'unsupported_output_accounting';
  if(msg.includes('invalid timestamp'))return 'invalid_timestamp';
  if(msg.includes('invalid label'))return 'invalid_label';
  if(msg.includes('invalid usage'))return 'invalid_usage';
  if(msg.includes('invalid step'))return 'invalid_step_mapping';
  if(msg.includes('missing message'))return 'missing_message';
  return 'decode_error';
}
export function decodeGeneration(data:Uint8Array,step:(idx:number)=>Uint8Array|undefined){
  const top=fields(data),g=fields(bytes(top,1)),model=label(g,19),id=label(top,4),counts=usage(fields(bytes(g,4)));
  const times:{idx:number;stamp:string}[]=[];
  let started:bigint|undefined,ended:bigint|undefined,hasAllStarts=true,hasAllEnds=true;
  for(const idx of indices(top)){
    const meta=step(idx);if(!meta){hasAllStarts=false;hasAllEnds=false;continue;}
    const s=fields(meta),u=one(s,9);
    const matched=u instanceof Uint8Array&&same(counts,usage(fields(u)));
    let start:bigint;
    try{start=stamp(s,1);}catch(err){if(matched)throw err;hasAllStarts=false;hasAllEnds=false;continue;}
    if(matched)times.push({idx,stamp:instant(start)});
    if(started===undefined||start<started)started=start;
    try{
      const end=stamp(s,7);
      if(end<start)hasAllEnds=false;
      if(ended===undefined||end>ended)ended=end;
    }catch{hasAllEnds=false;}
  }
  if(!times.length)throw Error('no matching measured step');
  const match=times.sort((a,b)=>a.stamp.localeCompare(b.stamp)||a.idx-b.idx)[0]!;
  // Field 4 is shared across generations in this desktop version; combine it with the mapped step.
  const bounds:Bounds={
    ...(hasAllStarts&&started!==undefined?{startedAt:instant(started)}:{}),
    ...(hasAllEnds&&ended!==undefined?{endedAt:instant(ended,true)}:{}),
  };
  return {id:hashTelemetryFields({id,step:match.idx,stamp:match.stamp}),model,counts,stamp:match.stamp,bounds};
}
type Generation=ReturnType<typeof decodeGeneration>;
function openGenerationInput(file:string){
  if(!lstatSync(file).isFile())throw Error('nonregular file');
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN');
    const meta=db.prepare('select metadata from steps where idx=?');
    const list=db.prepare('select idx,length(data) as size from gen_metadata order by idx limit 50001').all();
    const fetch=db.prepare('select data from gen_metadata where idx=?');
    return {db,meta,list,fetch};
  }catch(err){db.close();throw err;}
}
function record(rows:Generation[],day:string,model:string,grain:'session'|'daily',key:string,project:UsageRecord['project']=null):UsageRecord{
  const sums={input:0,cacheRead:0,cacheWrite:0,output:0,reasoning:0,total:0};
  for(const r of rows)for(const k of Object.keys(sums) as (keyof typeof sums)[]){
    sums[k]+=r.counts[k];if(!Number.isSafeInteger(sums[k]))throw Error('token overflow');
  }
  const tokens=tokenCounts({input:known(sums.input),cacheRead:known(sums.cacheRead),cacheWrite:known(sums.cacheWrite),
    output:known(sums.output),reasoning:known(sums.reasoning),total:known(sums.total)});
  const starts=rows.flatMap(r=>r.bounds.startedAt?[r.bounds.startedAt]:[]);
  const ends=rows.flatMap(r=>r.bounds.endedAt?[r.bounds.endedAt]:[]);
  const bounds:Bounds=grain==='session'?{
    ...(starts.length===rows.length?{startedAt:starts.sort()[0]!}:{}),
    ...(ends.length===rows.length?{endedAt:ends.sort().at(-1)!}:{}),
  }:{};
  return {sourceId:SOURCE,collectorId:SOURCE,collectorPriority:15,agent:'antigravity',
    provider:known('google'),channel:known('antigravity-desktop'),model:known(model),account:notProvided<string>(),
    grain,periodKey:key,sessionId:grain==='session'?known(key):notProvided<string>(),project,
    tokens,actualCost:null,estimatedCost:null,provenance:'exact_local',confidence:'high',
    timestamps:{recordedAt:new Date().toISOString(),...bounds},
    rawHash:hashTelemetryFields({sourceId:SOURCE,grain,key,day,model,tokens,...(grain==='session'?{bounds,project}:{})})};
}
export class AntigravityNativeCollector implements HistoryCollector{
  readonly kind='history' as const;readonly id=SOURCE;readonly version='1.0.0';
  readonly description='Native Antigravity Desktop measured generation tokens, read-only SQLite.';
  private readonly directory?:string;
  constructor(directory?:string){this.directory=directory;}
  async collect(context:CollectorContext){
    const dir=this.directory??join(context.home??homedir(),'.gemini','antigravity','conversations');
    if(!existsSync(dir))return collectResult<UsageRecord>('unavailable',[],[diagnostic('info','agy_absent','Native Antigravity conversation directory not found.')]);
    try{
      const names=readdirSync(dir,{withFileTypes:true}).filter(f=>f.isFile()&&/^[0-9a-f-]{36}\.db$/i.test(f.name));
      if(names.length>500)throw Error('database limit');
      const byDay=new Map<string,Generation[]>(),bySession=new Map<string,Generation[]>();
      const workspaces=new Map<string,UsageRecord['project']>();
      const seen=new Map<string,Generation>();
      const quarantined:{dbId:string;idx:number;reason:string}[]=[];
      let read=0,latestStamp='',unavailable=0;
      for(const name of names){
        let input:ReturnType<typeof openGenerationInput>;
        try{input=openGenerationInput(join(dir,name.name));}
        catch{unavailable++;continue;}
        const {db,meta,list,fetch}=input;
        try{
          if(list.length>50000)throw Error('generation limit');
          workspaces.set(name.name,readAntigravityWorkspace(db,context.home??homedir()));
          for(const r of list){
            if(++read>100000)throw Error('global generation limit');
            if(typeof r.size!=='number'||r.size>16*1024*1024||r.size<1){
              quarantined.push({dbId:hashTelemetryFields({db:name.name}).slice(0,12),idx:Number(r.idx),reason:'invalid_blob_size'});
              continue;
            }
            let gen:Generation;
            let rawBlob:Uint8Array|undefined;
            try{
              const b=fetch.get(r.idx as number)?.data;
              if(!(b instanceof Uint8Array))throw Error('invalid blob');
              rawBlob=b;
              gen=decodeGeneration(b,idx=>{const x=meta.get(idx)?.metadata;return x instanceof Uint8Array?x:undefined;});
            }catch(err){
              quarantined.push({dbId:hashTelemetryFields({db:name.name}).slice(0,12),idx:Number(r.idx),reason:classifyFailure(rawBlob,err)});
              continue;
            }
            const previous=seen.get(gen.id);
            if(previous){if(previous.model!==gen.model||!same(previous.counts,gen.counts)||previous.stamp!==gen.stamp)throw Error('conflicting generation');continue;}
            seen.set(gen.id,gen);
            if(!latestStamp||gen.stamp>latestStamp)latestStamp=gen.stamp;
            const day=formatDateKey(Date.parse(gen.stamp),context.timeZone);
            const d=JSON.stringify([day,gen.model]);
            const s=JSON.stringify([name.name,day,gen.model]);
            const daily=byDay.get(d)??[];daily.push(gen);byDay.set(d,daily);
            const session=bySession.get(s)??[];session.push(gen);bySession.set(s,session);
          }
        }finally{db.close();}
      }
      const unavailableDiagnostics=unavailable===0?[]:[diagnostic('warn','agy_native_input_unavailable',`${unavailable}/${names.length} databases could not be read; previous totals retained where available.`)];
      // Aborted or failed requests carry no usage, so quarantining only those leaves no measured tokens missing.
      const onlyTransportErrors=unavailable===0&&quarantined.length>0&&quarantined.every(q=>q.reason===TRANSPORT_ERROR_NO_USAGE);
      if(seen.size===0&&!onlyTransportErrors&&(unavailable>0||quarantined.length>0)){
        return collectResult<UsageRecord>('error',[],[...unavailableDiagnostics,...(quarantined.length>0?[diagnostic('warn','agy_unverified_generation',`${quarantined.length} generation records could not be verified; previous totals retained.`)]:[])]);
      }
      const records:UsageRecord[]=[];
      for(const [k,v] of byDay){const [day,model]=JSON.parse(k) as [string,string];records.push(record(v,day,model,'daily',day));}
      for(const [k,v] of bySession){const [file,day,model]=JSON.parse(k) as [string,string,string];records.push(record(v,day,model,'session',hashTelemetryFields({sourceId:SOURCE,key:k}),workspaces.get(file)??null));}
      const totalChecked=seen.size+quarantined.length;
      const coveragePct=totalChecked>0?Math.round((seen.size/totalChecked)*1000)/10:100;
      const coverageDiag=diagnostic('info','agy_native_coverage',`Verified ${seen.size}/${totalChecked} generations (${coveragePct}%) across ${names.length-unavailable}/${names.length} native databases${latestStamp?`; latest observed ${latestStamp}`:''}.`);
      if(onlyTransportErrors){
        return collectResult<UsageRecord>(records.length?'ok':'empty',records,[
          diagnostic('info','agy_transport_error_no_usage',`${quarantined.length} aborted or failed request record(s) carried no usage (${TRANSPORT_ERROR_NO_USAGE}=${quarantined.length}); ${seen.size} valid generations reconciled, no measured usage missing.`),
          coverageDiag,
        ]);
      }
      if(quarantined.length>0){
        const reasons=new Map<string,number>();
        const affectedDbs=new Set<string>();
        for(const q of quarantined){reasons.set(q.reason,(reasons.get(q.reason)??0)+1);affectedDbs.add(q.dbId);}
        const reasonSummary=[...reasons.entries()].map(([k,v])=>`${k}=${v}`).join(', ');
        return collectResult<UsageRecord>('partial',records,[...unavailableDiagnostics,
          diagnostic('warn','agy_unverified_generation',`${quarantined.length} generation record(s) quarantined across ${affectedDbs.size}/${names.length} DBs (${reasonSummary}); ${seen.size} valid generations reconciled.`),
          coverageDiag,
        ]);
      }
      if(unavailable>0)return collectResult<UsageRecord>('partial',records,[...unavailableDiagnostics,coverageDiag]);
      return collectResult<UsageRecord>(records.length?'ok':'empty',records,[
        diagnostic('info','agy_native_read',`Verified ${seen.size} generations across ${names.length} native databases.`),
        coverageDiag,
      ]);
    }catch{return collectResult<UsageRecord>('error',[],[diagnostic('warn','agy_native_failed','Native Antigravity metadata unavailable or unsupported; previous totals retained.')]);}
  }
}
