import {DatabaseSync,constants as sqlite} from 'node:sqlite';
import {checkedPath,readFixtureFile,readStreamSamples,validateStreamSample} from './hermes-stream-reader.mjs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const num=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0?x:null;
const pos=x=>num(x)>0?x:null;
const finitePositiveMs=x=>pos(x)!==null&&x<=600_000?Math.round(x*100)/100:null;
const safeModel=x=>typeof x==='string'&&/^[a-zA-Z0-9_.:/ -]{1,100}$/.test(x)?x:null;
const safeTimestamp=x=>typeof x==='string'&&x.length<=35&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(x)&&Number.isFinite(Date.parse(x))?x:null;
export function summarizeEvent(r){
 const duration=pos(r.generation_duration_ms),output=pos(r.visible_output_tokens);
 const streaming=r.measurement_kind==='streaming_generation';
 const ctx=num(r.context_used_tokens),cap=pos(r.context_window_tokens);
 return {model:safeModel(r.model),completedAt:safeTimestamp(r.completed_at),kind:streaming?'streaming_generation':r.measurement_kind==='turn_completion'?'turn_completion':null,
  tps:streaming&&duration!==null&&duration>=50&&output!==null?output*1000/duration:null,
  ttftMs:streaming?pos(r.ttft_ms):null,e2eMs:pos(r.e2e_latency_ms),reasoningMs:pos(r.reasoning_duration_ms),
  contextPct:ctx!==null&&cap!==null&&ctx<=cap?100*ctx/cap:null};
}
export function recentHermes(db,sessionId=null){
 // Bounded recent metadata, no message content. Pair only adjacent rows from
 // the same session. Mixed or unverified models remain unattributed.
 const recent=sessionId===null?db.prepare("SELECT id,session_id,role,timestamp FROM messages ORDER BY id DESC LIMIT 512").all():db.prepare("SELECT id,session_id,role,timestamp FROM messages WHERE session_id=? ORDER BY id DESC LIMIT 512").all(sessionId);
 recent.sort((a,b)=>a.id-b.id);
 const has=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_model_usage'").get();
 const model=has?db.prepare("SELECT DISTINCT model FROM session_model_usage WHERE session_id=? AND task='' LIMIT 2"):null;
 const prev=new Map(), models=new Map(), out=[];
 for(const r of recent){
  const p=prev.get(r.session_id);prev.set(r.session_id,r);
  if(r.role!=='assistant'||!p||!['user','tool'].includes(p.role)||!Number.isFinite(p.timestamp)||!Number.isFinite(r.timestamp))continue;
  const elapsed=finitePositiveMs((r.timestamp-p.timestamp)*1000);
  if(elapsed===null||r.timestamp<=0||r.timestamp>=253402300800)continue;
  if(!models.has(r.session_id)){
   const rows=model?.all(r.session_id)??[];
   models.set(r.session_id,rows.length===1?safeModel(rows[0].model):null);
  }
  out.push({model:models.get(r.session_id),completedAt:new Date(Math.round(r.timestamp*1000)).toISOString(),kind:'turn_completion',tps:null,ttftMs:null,e2eMs:elapsed,reasoningMs:null,contextPct:null});
 }
 return out.sort((a,b)=>b.completedAt.localeCompare(a.completedAt)).slice(0,8);
}
export function readHermesUsage(db){
 const has=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_model_usage'").get();
 if(!has)return null;
 // Only numeric usage metadata and model labels; do not select model_config,
 // fingerprints, messages, credentials, or session identifiers into the report.
 const row=db.prepare(`
 SELECT m.session_id,m.model,m.last_seen,m.api_call_count,m.input_tokens,m.cache_read_tokens,m.cache_write_tokens,
 s.model AS session_model,
 (SELECT COUNT(DISTINCT x.model) FROM session_model_usage x WHERE x.session_id=m.session_id AND x.task='') AS model_count,
 json_extract(CASE WHEN json_valid(s.model_config) THEN s.model_config ELSE '{}' END,'$._usage_anchor.prompt_tokens') AS prompt,
 json_extract(CASE WHEN json_valid(s.model_config) THEN s.model_config ELSE '{}' END,'$._usage_anchor.completion_tokens') AS completion
 FROM session_model_usage m JOIN sessions s ON s.id=m.session_id
 WHERE m.task='' AND m.api_call_count>0 AND m.last_seen>0 AND m.last_seen<253402300800
 ORDER BY m.last_seen DESC LIMIT 1`).get();
 if(!row)return null;
 const count=v=>Number.isSafeInteger(v)&&v>=0?v:null;
 const model=safeModel(row.model);
 const sameModel=model!==null&&row.model_count===1&&row.session_model===row.model;
 const prompt=sameModel?count(row.prompt):null;
 const completion=prompt!==null&&prompt>0?count(row.completion):null;
 const values=[row.input_tokens,row.cache_read_tokens,row.cache_write_tokens].map(count);
 const denominator=values.every(v=>v!==null)?values.reduce((a,b)=>a+b,0):0;
 const cacheReadPct=Number.isSafeInteger(denominator)&&denominator>0?100*values[1]/denominator:null;
 const events=sameModel?recentHermes(db,row.session_id).filter(e=>e.model===model):[];
 return {model,observedAt:new Date(row.last_seen*1000).toISOString(),promptTokens:prompt>0?prompt:null,completionTokens:completion,
  apiCalls:count(row.api_call_count),cacheReadPct,turnMs:events[0]?.e2eMs??null,turnAt:events[0]?.completedAt??null,events};
}

// Admit only standalone rollback-journal-mode snapshots. SQLite never sees an
// input pathname, so it cannot reopen it or consult/create source sidecars.
const maxSnapshotBytes=32*1024*1024;
function withSnapshot(root,name,tables,read){
 let bytes;
 try{bytes=readFixtureFile(path.join(root,name),maxSnapshotBytes);}
 catch(e){if(e?.code==='ENOENT')return;throw e;}
 if(bytes.length<100||bytes.toString('latin1',0,16)!=='SQLite format 3\0'||bytes[18]!==1||bytes[19]!==1)throw new Error('Invalid standalone snapshot');
 const db=new DatabaseSync(':memory:',{allowExtension:false,enableDoubleQuotedStringLiterals:false});
 try{
  db.deserialize(bytes);
  db.enableDefensive(true);
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA query_only=ON');
  for(const table of tables){
   const meta=db.prepare(`PRAGMA main.table_list('${table}')`).get();
   if(meta&&meta.type!=='table')throw new Error('Expected ordinary metadata table');
  }
  db.setAuthorizer((op,_a,b,database,context)=>{
   if(context!==null)return sqlite.SQLITE_DENY;
   if(op===sqlite.SQLITE_SELECT||(op===sqlite.SQLITE_READ&&database==='main')||
      (op===sqlite.SQLITE_FUNCTION&&['count','json_valid','json_extract'].includes(b)))return sqlite.SQLITE_OK;
   return sqlite.SQLITE_DENY;
  });
  read(db);
 }finally{db.close();}
}

function emptyReport(){
 const antigravity={id:'antigravity',label:'Antigravity',state:'unavailable',detail:'Completed generation telemetry · coverage may be partial',events:[]};
 const hermes={id:'hermes',label:'Hermes',state:'unavailable',detail:'Turn completion only · not streaming speed',events:[],usage:null,stream:[]};
 return {checkedAt:new Date().toISOString(),sources:[antigravity,hermes]};
}
export function collect(root){
 const report=emptyReport();
 const [antigravity,hermes]=report.sources;
 let dir;
 try{dir=checkedPath(root,'directory').abs;}catch{return report;}
 try{
  withSnapshot(dir,'antigravity-perf.sqlite',['performance_events'],db=>{
   const rows=db.prepare(`SELECT model,completed_at,measurement_kind,generation_duration_ms,visible_output_tokens,ttft_ms,e2e_latency_ms,reasoning_duration_ms,context_used_tokens,context_window_tokens
    FROM performance_events WHERE source_id='antigravity-perf' AND completed_at IS NOT NULL ORDER BY completed_at DESC,id DESC LIMIT 8`).all();
   antigravity.events=rows.map(summarizeEvent).filter(e=>e.completedAt!==null&&e.kind!==null);
   if(antigravity.events.length)antigravity.state='observed';
  });
 }catch{antigravity.state='error';antigravity.detail='Local telemetry read failed';}
 try{
  withSnapshot(dir,'state.db',['messages','sessions','session_model_usage'],db=>{
   hermes.events=recentHermes(db);
   hermes.usage=readHermesUsage(db);
   if(hermes.events.length||hermes.usage)hermes.state='observed';
  });
 }catch{hermes.state='partial';}
 hermes.stream=readStreamSamples(path.join(dir,'hermes-stream-local'));
 return report;
}

async function collectPinnedInput(input){
 const chunks=[];
 let size=0;
 for await(const chunk of input){
  size+=chunk.byteLength;
  if(size>8*1024*1024)throw new Error('Pinned fixture input exceeds limit');
  chunks.push(chunk);
 }
 const entries=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)));
 if(!Array.isArray(entries)||entries.length!==257)throw new Error('Invalid pinned fixture input count');
 const now=Date.now();
 const rows=entries.map(entry=>{
  if(typeof entry!=='string'||Buffer.byteLength(entry,'utf8')>4096)throw new Error('Invalid pinned fixture input');
  const row=validateStreamSample(JSON.parse(entry),now);
  if(!row)throw new Error('Invalid pinned telemetry sample');
  return row;
 });
 const report=emptyReport();
 report.sources[1].stream=rows.sort((a,b)=>b.completedAt.localeCompare(a.completedAt)).slice(0,8);
 return report;
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
 if(process.argv.length===3&&process.argv[2]==='--m0-pinned-stdin-v1'){
  try{process.stdout.write(JSON.stringify(await collectPinnedInput(process.stdin))+'\n');}
  catch{process.exitCode=2;}
 } else {
 const valid=process.argv.length===2;
 if(!valid)process.exitCode=2;
 let root;
 if(valid){try{root=process.cwd();}catch{}}
 process.stdout.write(JSON.stringify(collect(root))+'\n');
 }
}
