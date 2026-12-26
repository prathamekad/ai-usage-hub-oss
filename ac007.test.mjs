import {test} from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';import path from 'node:path';
import {openDatabase} from './src/storage/db.ts';import {syncCodexPerformance} from './src/collectors/perf/codex-perf.ts';import {loadPerformanceEvents} from './src/storage/perf-store.ts';
test('AC-007 missing context cannot inherit the previous or interleaved turn model/effort',()=>{
 const dir=mkdtempSync(path.join(process.cwd(),'temp','effort-fixture-'));const m=openDatabase({file:':memory:',createDirectories:false});
 try{
 const t=Date.parse('2026-12-05T01:00:00Z'),at=n=>new Date(t+n).toISOString(), lines=[];
 const push=(n,type,payload)=>lines.push({timestamp:at(n),type,payload});
 function turn(id,n,context){if(context)push(n,'turn_context',{turn_id:id,...context});push(n+100,'event_msg',{type:'task_started',turn_id:id});push(n+1200,'token_usage_record',{turn_id:id,usage:{input_tokens:100,output_tokens:20,reasoning_output_tokens:2}});}
 turn('a',0,{model:'fixture-A',effort:'high'});
 turn('b',2000,{model:'fixture-B'});
 turn('c',4000,null);
 turn('d',6000,{model:'fixture-D',effort:'invalid-fixture'});
 turn('e',8000,{model:'fixture-E',effort:'medium'});
 writeFileSync(path.join(dir,'rollout.jsonl'),lines.map(x=>JSON.stringify(x)).join('\n'));
 const s=syncCodexPerformance(m.db,{home:dir,sessionsDir:dir,timeZone:'UTC'});assert.equal(s.inserted,5);
 const rows=loadPerformanceEvents(m.db).sort((a,b)=>a.startedAt.localeCompare(b.startedAt));
 assert.deepEqual(rows.map(x=>[x.model,x.reasoningEffort]),[['fixture-A','high'],['fixture-B',null],[null,null],['fixture-D',null],['fixture-E','medium']]);
 }finally{m.close();rmSync(dir,{recursive:true,force:true});}
});