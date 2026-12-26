/**
 * Read-only T3Code Grok activity. Keeps exact completed-turn counts separate from
 * token totals when T3Code supplies usageStatus='unavailable'. No prompts,
 * conversation text, source code, API credentials or paths cross IPC.
 */
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export interface GrokModelActivity {
  readonly model:string;
  readonly completedTurns:number;
  readonly turnsWithoutTokenData:number;
  /** Only supplied when ALL turns for this model report both counters. */
  readonly reportedTotalTokens?:number;
  readonly lastCompletedAt?:string;
}
export interface T3CodeGrokActivity {
  readonly source:'t3code-local';
  readonly status:'ok'|'db_missing'|'unavailable';
  readonly completedTurns:number;
  readonly turnsWithoutTokenData:number;
  readonly models:readonly GrokModelActivity[];
  readonly checkedAt:string;
}
type GrokTurnRow={
  model:string|null;
  started:string|null;
  ended:string|null;
  usageStatus:string|null;
  inputTokens:number|null;
  outputTokens:number|null;
};
const safeToken=(x:unknown):x is number =>
  typeof x==='number' && Number.isSafeInteger(x) && x>=0;
const modelLabel=(x:unknown):string =>
  typeof x==='string'&&x.length<=100&&/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]*$/.test(x)
    ? x:'Unspecified';
const isoTime=(x:unknown):string|undefined=>{
  if(typeof x!=='string'||!Number.isFinite(Date.parse(x)))return undefined;
  return new Date(x).toISOString();
};
export const getT3CodeGrokActivity=(
  dbPath=join(homedir(),'.t3','userdata','statev2.sqlite'),
  clock:()=>Date=()=>new Date(),
):T3CodeGrokActivity=>{
  const base={source:'t3code-local' as const,checkedAt:clock().toISOString()};
  if(!existsSync(dbPath))return {...base,status:'db_missing',completedTurns:0,turnsWithoutTokenData:0,models:[]};
  let db:DatabaseSync|undefined;
  try{
    db=new DatabaseSync(dbPath,{readOnly:true});
    db.exec('PRAGMA query_only=ON');
    const rows=db.prepare(`
      SELECT json_extract(r.payload_json,'$.modelSelection.model') AS model,
        t.started_at AS started,t.completed_at AS ended,
        json_extract(t.payload_json,'$.turnTokenUsage.usageStatus') AS usageStatus,
        json_extract(t.payload_json,'$.turnTokenUsage.inputTokens') AS inputTokens,
        json_extract(t.payload_json,'$.turnTokenUsage.outputTokens') AS outputTokens
      FROM orchestration_v2_projection_provider_turns t
      JOIN orchestration_v2_projection_nodes n ON n.node_id=t.node_id
      JOIN orchestration_v2_projection_runs r ON r.run_id=n.run_id
      WHERE r.provider='grok' AND t.status='completed'
      LIMIT 25001
    `).all() as unknown as GrokTurnRow[];
    if(rows.length>25000)throw new Error('too many rows');
    const grouped=new Map<string,{count:number;missing:number;total:number;complete:boolean;last?:string}>();
    for(const row of rows){
      const model=modelLabel(row.model);
      const prev=grouped.get(model)??{count:0,missing:0,total:0,complete:true};
      const input=row.inputTokens,output=row.outputTokens;
      prev.count++;
      if(row.usageStatus==='complete'&&safeToken(input)&&safeToken(output)&&
        Number.isSafeInteger(input+output)&&Number.isSafeInteger(prev.total+input+output)){
        prev.total+=input+output;
      }else{prev.missing++;prev.complete=false;}
      const finished=isoTime(row.ended??row.started);
      if(finished && (!prev.last || Date.parse(finished)>Date.parse(prev.last)))prev.last=finished;
      grouped.set(model,prev);
    }
    if(grouped.size>100)throw new Error('too many model labels');
    const models=[...grouped].map(([model,m]):GrokModelActivity=>({
      model,completedTurns:m.count,turnsWithoutTokenData:m.missing,
      ...(m.complete?{reportedTotalTokens:m.total}:{}),
      ...(m.last?{lastCompletedAt:m.last}:{}),
    })).sort((a,b)=>b.completedTurns-a.completedTurns||a.model.localeCompare(b.model));
    return {...base,status:'ok',completedTurns:rows.length,
      turnsWithoutTokenData:models.reduce((sum,m)=>sum+m.turnsWithoutTokenData,0),models};
  }catch{
    return {...base,status:'unavailable',completedTurns:0,turnsWithoutTokenData:0,models:[]};
  }finally{db?.close();}
};
