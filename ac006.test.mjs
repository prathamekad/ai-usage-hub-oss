import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import path from 'node:path';
import {T3CodeGrokUsageCollector} from './src/collectors/t3code-grok-usage.ts';
import {openDatabase} from './src/storage/db.ts';
import {ingestRecords,snapshotPruneOptions} from './src/storage/ingest.ts';
const stamp=Date.parse('2026-11-23T10:00:00Z');
const row=(over={})=>{const a=[stamp,0,0,10,0,0,10,2,'same',0,0];for(const [k,v] of Object.entries(over))a[Number(k)]=v;return a;};
const run=async(files)=>{const d=mkdtempSync(path.join(process.cwd(),'temp','ac006-'));try{
 const f=path.join(d,'cache.json');writeFileSync(f,JSON.stringify({version:17,models:['grok-fixture'],sessions:['session-a','session-b'],files:Object.fromEntries(files.map(([k,r])=>[k,{p:'grok',r}]))}));
 return await new T3CodeGrokUsageCollector(f).collect({timeZone:'Asia/Kolkata'});
}finally{rmSync(d,{recursive:true,force:true});}};
const view=r=>r.data.map(x=>[x.periodKey,x.rawHash,x.tokens.total.value]).sort((a,b)=>String(a).localeCompare(String(b)));
test('AC-006 conflicting vectors and dates fail closed in either file order',async()=>{
 const f=[['a',[row()]],['b',[row({0:stamp+86400000,3:0,6:24})]]];
 for(const order of [f,[...f].reverse()]){const r=await run(order);assert.equal(r.status,'error');assert.deepEqual(r.data,[]);assert.ok(r.diagnostics.some(d=>d.code==='t3_grok_duplicate_conflict'));}
});
test('same day conflicting vector also refused',async()=>{const r=await run([['a',[row()]],['b',[row({3:12})]]]);assert.equal(r.status,'error');assert.deepEqual(r.data,[]);});
test('identical duplicate evidence is deterministic across iteration order',async()=>{
 const f=[['a',[row()]],['b',[row()]]];const a=await run(f),b=await run([...f].reverse());
 assert.equal(a.status,'ok');assert.equal(a.data.length,2);assert.deepEqual(view(a),view(b));assert.equal(a.data.find(x=>x.grain==='daily').tokens.total.value,20);
});
test('different session identity with same marker is ambiguous',async()=>{const r=await run([['a',[row()]],['b',[row({2:1})]]]);assert.equal(r.status,'error');});
test('distinct markers retain disjoint measured usage',async()=>{const r=await run([['a',[row()]],['b',[row({8:'other',2:1})]]]);assert.equal(r.status,'ok');assert.equal(r.data.find(x=>x.grain==='daily').tokens.total.value,40);});
test('rejected collection does not erase last-good rows',async()=>{const m=openDatabase({file:':memory:',createDirectories:false});try{
 const valid=await run([['a',[row()]]]);ingestRecords(m.db,valid.data);const bad=await run([['a',[row()]],['b',[row({3:99})]]]);
 assert.equal(bad.status,'error');assert.equal(snapshotPruneOptions(bad.status,bad.data),undefined);ingestRecords(m.db,bad.data);assert.equal(m.db.prepare('SELECT count(*) n FROM usage_observations').get().n,2);
}finally{m.close();}});