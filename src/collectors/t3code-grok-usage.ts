/**
 * M5.x read-only import of T3Code's normalized Grok usage scan, not its
 * orchestration provider-turn projection. T3Code reports the latter's token
 * status as unavailable despite retaining measured Grok session usage here.
 *
 * Never read raw conversations or .grok dialogue files, never persist source
 * file paths/session names, and do not touch the provider's billing lane.
 */
import {existsSync,readFileSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {known,notProvided} from '../domain/availability.ts';
import {formatDateKey} from '../domain/grain.ts';
import {hashTelemetryFields} from '../domain/ids.ts';
import {tokenCounts} from '../domain/tokens.ts';
import type {TokenCounts} from '../domain/tokens.ts';
import type {UsageRecord} from '../domain/records.ts';
import {collectResult,diagnostic} from './types.ts';
import type {HistoryCollector,CollectorContext} from './types.ts';

const SOURCE='t3code-grok-usage';
const MAX_BYTES=16*1024*1024;
const MAX_RECORDS=100_000;
const shape=(v:unknown):v is Record<string,unknown>=>
  typeof v==='object'&&v!==null&&!Array.isArray(v);
const integer=(v:unknown):v is number=>typeof v==='number'&&
  Number.isSafeInteger(v)&&v>=0;
const validModel=(v:unknown):v is string=>typeof v==='string'&&v.length<=100&&
  /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]*$/.test(v);
type Entry={
  id:string;model:string;day:string;stamp:string;session:string;logicalSession:string;
  uncached:number;cached:number;created:number;output:number;reasoning:number;
};
const aggregate=(entries:readonly Entry[],day:string,model:string,kind:'daily'|'session',id:string):UsageRecord=>{
  const totals={uncached:0,cached:0,created:0,output:0,reasoning:0};
  for(const row of entries){
    for(const [key,value] of [
      ['uncached',row.uncached],['cached',row.cached],['created',row.created],
      ['output',row.output],['reasoning',row.reasoning],
    ] as const){
      if(!Number.isSafeInteger(totals[key]+value))throw new Error('invalid token sum');
      totals[key]+=value;
    }
  }
  const total=totals.uncached+totals.cached+totals.created+totals.output;
  if(!Number.isSafeInteger(total))
    throw new Error('invalid total');
  const tokens:TokenCounts=tokenCounts({
    input:known(totals.uncached),cacheRead:known(totals.cached),
    cacheWrite:known(totals.created),output:known(totals.output),
    reasoning:known(totals.reasoning),total:known(total),
  });
  const timestamp=entries.map(x=>x.stamp).sort().at(-1)!;
  const record:Omit<UsageRecord,'rawHash'>={
    sourceId:SOURCE,collectorId:SOURCE,collectorPriority:15,
    agent:'t3code',provider:known('xai'),channel:known('grok-build'),
    model:known(model),account:notProvided<string>(),
    grain:kind,periodKey:kind==='daily'?day:id,
    sessionId:kind==='session'?known(id):notProvided<string>(),
    project:null,tokens,actualCost:null,estimatedCost:null,
    provenance:'exact_local',confidence:'high',
    timestamps:{recordedAt:new Date().toISOString(),
      ...(kind==='session'?{endedAt:timestamp}:{})},
  };
  return {...record,rawHash:hashTelemetryFields({
    sourceId:SOURCE,grain:kind,id:record.periodKey,model,tokens,
  })};
};
export class T3CodeGrokUsageCollector implements HistoryCollector{
  readonly kind='history' as const;
  readonly id=SOURCE;
  readonly version='1.2.0';
  readonly description='Read-only T3Code v17 Grok Build measured tokens only; costs calculated separately from public API rates.';
  private readonly cacheFile?:string;
  constructor(cacheFile?:string){this.cacheFile=cacheFile;}
  async collect(context:CollectorContext){
    const file=this.cacheFile??join(context.home??homedir(),'.t3','userdata','usage-scan-cache-v17.json');
    if(!existsSync(file))return collectResult<UsageRecord>('unavailable',[],[
      diagnostic('info','t3_grok_cache_absent','T3Code usage scan cache not found; open T3Code Usage to refresh it.'),
    ]);
    try{
      const size=statSync(file).size;
      if(size<=0||size>MAX_BYTES)throw new Error('invalid cache size');
      const data:unknown=JSON.parse(readFileSync(file,'utf8'));
      if(!shape(data)||data.version!==17||!shape(data.files)||
        !Array.isArray(data.models)||!Array.isArray(data.sessions)||
        data.models.length>100_000||data.sessions.length>100_000)throw new Error('unsupported T3Code cache');
      const models=data.models as unknown[],sessions=data.sessions as unknown[];
      const recordByKey=new Map<string,Entry>();
      let seen=0;
      for(const [filePath,entry] of Object.entries(data.files).sort(([a],[b])=>a<b?-1:a>b?1:0)){
        if(!shape(entry)||entry.p!=='grok')continue;
        if(!Array.isArray(entry.r))throw new Error('bad Grok records');
        for(let i=0;i<entry.r.length;i++){
          if(++seen>MAX_RECORDS)throw new Error('too many records');
          const r:unknown=entry.r[i];
          if(!Array.isArray(r)||r.length<11)throw new Error('bad T3Code record');
          const [stamp,mi,si,u,c,w,o,reason,dedupe,,speed]=r;
          if(!integer(mi)||!integer(si)||!validModel(models[mi])||
            typeof sessions[si]!=='string'||!Number.isFinite(stamp)||
            typeof stamp!=='number'||stamp<Date.UTC(2020,0,1)||
            stamp>Date.now()+86_400_000||![u,c,w,o,reason].every(integer)||
            !integer(speed)||speed>2||
            (dedupe!==null&&typeof dedupe!=='string'))throw new Error('bad Grok usage fields');
          const tokenTotal=(u as number)+(c as number)+(w as number)+(o as number);
          if(!Number.isSafeInteger(tokenTotal))throw new Error('bad Grok token total');
          const model=models[mi] as string;
          const session=hashTelemetryFields({sourceId:SOURCE,session:sessions[si],file:filePath});
          const stampIso=new Date(stamp as number).toISOString();
          const day=formatDateKey(stamp as number,context.timeZone);
          // Never persist raw file keys or dedupe identifiers; hash only.
          const identifier=hashTelemetryFields({sourceId:SOURCE,dedupe:dedupe??null,
            ...(dedupe===null?{file:filePath,recordIndex:i}:{}),});
          const item:Entry={id:identifier,model,day,stamp:stampIso,session,logicalSession:hashTelemetryFields({sourceId:SOURCE,session:sessions[si]}),
            uncached:u as number,cached:c as number,created:w as number,
            output:o as number,reasoning:reason as number};
          const old=recordByKey.get(identifier);
          if(!old)recordByKey.set(identifier,item);
          else {
            // No authority to select a conflicting copy or manufacture a
            // component vector. Refuse the entire generation, preserving
            // last-good observations. Identical copies use sorted file order.
            if(old.model!==item.model||old.logicalSession!==item.logicalSession||
              old.day!==item.day||old.stamp!==item.stamp||
              old.uncached!==item.uncached||old.cached!==item.cached||
              old.created!==item.created||old.output!==item.output||
              old.reasoning!==item.reasoning){
              return collectResult<UsageRecord>('error',[],[
                diagnostic('error','t3_grok_duplicate_conflict',
                  'Conflicting duplicate Grok usage evidence; generation refused and previous observations retained.'),
              ]);
            }
          }
        }
      }
      const rows=[...recordByKey.values()];
      const byDay=new Map<string,Entry[]>();
      const bySession=new Map<string,Entry[]>();
      for(const item of rows){
        const dayKey=JSON.stringify([item.day,item.model]);
        const sessionKey=JSON.stringify([item.session,item.day,item.model]);
        const d=byDay.get(dayKey)??[];d.push(item);byDay.set(dayKey,d);
        const s=bySession.get(sessionKey)??[];s.push(item);bySession.set(sessionKey,s);
      }
      const output:UsageRecord[]=[];
      for(const [key,items] of bySession){
        const [,day,model]=JSON.parse(key) as [string,string,string];
        output.push(aggregate(items,day,model,'session',
          hashTelemetryFields({sourceId:SOURCE,key})));
      }
      for(const [key,items] of byDay){
        const [day,model]=JSON.parse(key) as [string,string];
        output.push(aggregate(items,day,model,'daily',day));
      }
      return collectResult<UsageRecord>(rows.length?'ok':'empty',output,[
        diagnostic('info','t3_grok_cache_read',
          `Read ${rows.length} unique Grok usage records across ${bySession.size} sessions and ${byDay.size} daily groups.`),
      ]);
    }catch{
      return collectResult<UsageRecord>('error',[],[
        diagnostic('error','t3_grok_cache_invalid','T3Code Grok cache unavailable or malformed; no records ingested.'),
      ]);
    }
  }
}
