import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import path from 'node:path';
import {openDatabase} from './src/storage/db.ts';
import {syncCodexPerformance} from './src/collectors/perf/codex-perf.ts';
import {loadPerformanceEvents} from './src/storage/perf-store.ts';
function fixture(name,usage,expected){
 test(name,()=>{const dir=mkdtempSync(path.join(process.cwd(),'temp','ac008-')); const db=openDatabase({file:':memory:',createDirectories:false});
 try{
  const at=(n)=>new Date(1795168800000+n).toISOString();
  const lines=[
   {timestamp:at(0),type:'session_meta',payload:{id:'fixture',model_provider:'openai'}},
   {timestamp:at(1000),type:'turn_context',payload:{turn_id:'t',model:'fixture-model',effort:'high'}},
   {timestamp:at(1000),type:'event_msg',payload:{type:'task_started',turn_id:'t'}},
   {timestamp:at(3000),type:'event_msg',payload:{type:'item_completed',turn_id:'t',started_at_ms:1795168802000,completed_at_ms:1795168803000,item:{type:'AgentMessage'}}},
   {timestamp:at(3100),type:'token_usage_record',payload:{turn_id:'t',usage:{input_tokens:100,...usage}}}];
  writeFileSync(path.join(dir,'rollout.jsonl'),lines.map(x=>JSON.stringify(x)).join('\n'),'utf8');
  const report=syncCodexPerformance(db.db,{sessionsDir:dir,home:dir,timeZone:'UTC'}); assert.equal(report.inserted,1);
  const [event]=loadPerformanceEvents(db.db); assert.deepEqual([event.visibleOutputTokens,event.reasoningTokens,event.generationDurationMs],expected);
  assert.equal(event.ttftMs,1000); assert.equal(event.e2eLatencyMs,2100);
  const again=syncCodexPerformance(db.db,{sessionsDir:dir,home:dir,timeZone:'UTC'});assert.equal(again.inserted,0);
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
 });
}
fixture('AC-008 missing reasoning is not known zero or visible TPS',{output_tokens:20},[null,null,null]);
fixture('explicit zero reasoning is a known zero',{output_tokens:20,reasoning_output_tokens:0},[20,0,1000]);
fixture('valid positive reasoning split',{output_tokens:20,reasoning_output_tokens:7},[13,7,1000]);
fixture('reasoning larger than inclusive output is contradictory',{output_tokens:20,reasoning_output_tokens:35},[null,null,null]);
fixture('negative reasoning is invalid',{output_tokens:20,reasoning_output_tokens:-1},[null,null,null]);
fixture('fractional reasoning is invalid',{output_tokens:20,reasoning_output_tokens:1.5},[null,null,null]);
fixture('missing inclusive output provides no verified split',{reasoning_output_tokens:7},[null,null,null]);
fixture('fully reasoning output has known zero visible tokens',{output_tokens:20,reasoning_output_tokens:20},[0,20,null]);