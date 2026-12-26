import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import path from 'node:path';
import {openDatabase} from './src/storage/db.ts';
import {runPerformanceSync} from './src/collectors/perf/sync.ts';
import {runCollection} from './src/application/collect.ts';
import {CollectorRegistry} from './src/collectors/registry.ts';
async function fixture(fn){const home=mkdtempSync(path.join(process.cwd(),'temp','perf-health-'));const m=openDatabase({file:':memory:',createDirectories:false});try{return await fn(home,m.db);}finally{m.close();rmSync(home,{recursive:true,force:true});}}
test('AC-010 invalid Hermes metadata is a failed source, not a successful zero',()=>fixture((home,db)=>{
 const f=path.join(home,'corrupt.sqlite');writeFileSync(f,'invalid sqlite fixture');
 const s=runPerformanceSync(db,{context:{home},hermesDbPath:f});
 assert.equal(s.outcomes.length,4);const a=s.outcomes.find(x=>x.sourceId==='hermes-perf');
 assert.equal(a.status,'error');assert.equal(a.failedInputs,1);assert.equal(s.outcomes.find(x=>x.sourceId==='codex-perf').status,'unavailable');
 assert.equal(s.totalInserted,0);
}));
test('AC-010 malformed T3Code DB is visible and path is not leaked',()=>fixture((home,db)=>{
 const f=path.join(home,'private-synthetic-marker.sqlite');writeFileSync(f,'not sqlite');
 const s=runPerformanceSync(db,{context:{home},t3StateDbPath:f});
 const a=s.outcomes.find(x=>x.sourceId==='t3code-perf');assert.equal(a.status,'error');assert.equal(a.failedInputs,1);assert.ok(!JSON.stringify(s).includes('private-synthetic-marker'));
}));
test('AC-010 malformed Antigravity DB is visible while remaining sources continue',()=>fixture((home,db)=>{
 const dir=path.join(home,'fixture-agy');mkdirSync(dir);writeFileSync(path.join(dir,'bad.db'),'bad');
 const s=runPerformanceSync(db,{context:{home},antigravityConversationsDir:dir});
 assert.equal(s.outcomes.find(x=>x.sourceId==='antigravity-perf').status,'error');assert.equal(s.outcomes.length,4);
}));
test('AC-010 root collection persists a sanitized failure diagnostic',()=>fixture(async(home,db)=>{
 const d=path.join(home,'.t3','userdata');mkdirSync(d,{recursive:true});writeFileSync(path.join(d,'statev2.sqlite'),'bad fixture');
 const s=await runCollection({db,registry:new CollectorRegistry(),context:{home,offline:true}});
 assert.ok(s.report.some(r=>r.collector==='t3code-perf'&&r.status==='error'));
 const r=db.prepare("SELECT status, diagnostics FROM collect_runs WHERE source_id='t3code-perf'").get();
 assert.equal(r.status,'error');assert.ok(JSON.parse(r.diagnostics).some(d=>d.code==='perf_source_incomplete'));
 assert.ok(!r.diagnostics.includes(home));
}));