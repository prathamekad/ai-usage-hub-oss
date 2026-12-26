import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from './src/storage/db.ts';
import {ingestRecords} from './src/storage/ingest.ts';
import {runCollection} from './src/application/collect.ts';
import {CollectorRegistry} from './src/collectors/registry.ts';
import {collectResult} from './src/collectors/types.ts';
import {normalizeHermesSessions} from './src/collectors/hermes/normalize.ts';
const base=normalizeHermesSessions([{sessionId:'fixture',profileName:'fixture',model:'fixture-model',startedAtEpochSeconds:1796250000,endedAtEpochSeconds:1796250060,inputTokens:10,outputTokens:10,reasoningTokens:0,cacheReadTokens:0,cacheWriteTokens:0,estimatedCostUsd:null,actualCostUsd:null,costStatus:'unknown',missingColumns:[]}],{timeZone:'Asia/Kolkata',recordedAt:'2026-12-03T03:00:00Z'}).find(x=>x.grain==='daily');
const record=(n,total,hash)=>({...base,sourceId:'fixture-only',collectorId:'fixture-only',tokens:{...base.tokens,input:{state:'known',value:n},total:{state:'known',value:total}},rawHash:hash});
test('AC-003 rejected regression is counted separately from unchanged data',()=>{
 const m=openDatabase({file:':memory:',createDirectories:false});try{ingestRecords(m.db,[record(10,20,'a')]);
 const r=ingestRecords(m.db,[record(9,21,'b')],{preserveLargerTotals:true});
 assert.equal(r.rejectedRegressions,1);assert.equal(r.updated,0);assert.equal(r.unchanged,1);
 const next=ingestRecords(m.db,[record(10,20,'a')],{preserveLargerTotals:true});
 assert.equal(next.rejectedRegressions??0,0);
 }finally{m.close();}
});
test('AC-003 partial collection preserves prior observation and persists sanitized diagnostic',async()=>{
 const m=openDatabase({file:':memory:',createDirectories:false});try{ingestRecords(m.db,[record(10,20,'a')]);
 const collector={kind:'history',id:'fixture-only',description:'fixture',version:'1',collect:async()=>collectResult('partial',[record(9,21,'b')],[])};
 const result=await runCollection({db:m.db,registry:new CollectorRegistry({history:[collector]}),context:{offline:true}});
 const run=m.db.prepare("SELECT status, diagnostics FROM collect_runs WHERE source_id='fixture-only'").get();
 assert.equal(run.status,'partial');assert.ok(JSON.parse(run.diagnostics).some(d=>d.code==='usage_regression_preserved'));
 assert.ok(result.diagnostics[0].entries.some(d=>d.code==='usage_regression_preserved'));
 assert.equal(m.db.prepare('SELECT input_tokens FROM usage_observations').get().input_tokens,10);
 }finally{m.close();}
});