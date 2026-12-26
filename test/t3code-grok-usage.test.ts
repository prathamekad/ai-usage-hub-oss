import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {T3CodeGrokUsageCollector} from '../src/collectors/t3code-grok-usage.ts';

const base={
  version:17,
  models:['grok-4.6-build','grok-4.7-build','gemini-4-neon'],
  sessions:['private-grok-session-A','private-grok-session-B','other-session'],
  files:{
    'private/grok/A/updates.jsonl':{
      p:'grok',r:[
        [Date.parse('2026-11-23T10:00:00Z'),0,0,100,800,0,50,12,'dedupe-1',0.12,0],
        [Date.parse('2026-11-23T11:00:00Z'),0,0,40,200,0,10,2,'dedupe-2',0.03,0],
      ],
    },
    'private/grok/B/updates.jsonl':{
      p:'grok',r:[
        [Date.parse('2026-11-23T11:20:00Z'),1,1,300,500,0,100,10,'dedupe-3',0.25,0],
      ],
    },
    'private/antigravity/usage.jsonl':{
      p:'antigravity',r:[[Date.parse('2026-11-23T11:20:00Z'),2,2,1000,200,0,10,0,'dedupe-4',0.50,0]],
    },
  },
};
const run=async(data:unknown)=>{
  const dir=mkdtempSync(join(tmpdir(),'aiuh-grok-usage-'));
  try{
    const file=join(dir,'usage-scan-cache-v17.json');
    writeFileSync(file,JSON.stringify(data));
    return await new T3CodeGrokUsageCollector(file).collect({timeZone:'Asia/Kolkata'});
  }finally{rmSync(dir,{recursive:true,force:true});}
};
test('imports Grok Build token cache with correct dimensions and prevents session/day double count',async()=>{
  const result=await run(base);
  assert.equal(result.status,'ok');
  assert.equal(result.data.length,4);
  const sessions=result.data.filter(x=>x.grain==='session');
  const daily=result.data.filter(x=>x.grain==='daily');
  assert.equal(sessions.length,2);assert.equal(daily.length,2);
  const fourSix=daily.find(x=>x.model.state==='known'&&x.model.value==='grok-4.6-build')!;
  assert.equal(fourSix.provider.state==='known'&&fourSix.provider.value,'xai');
  assert.equal(fourSix.tokens.input.state==='known'&&fourSix.tokens.input.value,140);
  assert.equal(fourSix.tokens.cacheRead.state==='known'&&fourSix.tokens.cacheRead.value,1000);
  assert.equal(fourSix.tokens.output.state==='known'&&fourSix.tokens.output.value,60);
  assert.equal(fourSix.tokens.total.state==='known'&&fourSix.tokens.total.value,1200);
  assert.equal(fourSix.tokens.reasoning.state==='known'&&fourSix.tokens.reasoning.value,14);
  assert.equal(fourSix.estimatedCost,null);
  assert.equal(fourSix.actualCost,null);
  assert.equal(fourSix.periodKey,'2026-11-23');
  assert.equal(result.data.some(x=>x.model.state==='known'&&x.model.value==='gemini-4-neon'),false);
  const serialized=JSON.stringify(result);
  assert.equal(serialized.includes('private-grok-session'),false);
  assert.equal(serialized.includes('private/grok'),false);
  assert.equal(serialized.includes('dedupe-'),false);
  const again=await run(base);
  assert.deepEqual(result.data.map(x=>x.rawHash),again.data.map(x=>x.rawHash));
});
test('conflicting billed prompt copies refuse the generation rather than synthesize a smaller vector',async()=>{
  const copy=structuredClone(base);
  copy.files['private/grok/B/updates.jsonl'].r.push(
    [Date.parse('2026-11-23T11:20:00Z'),1,1,400,900,0,200,11,'dedupe-3',0.45,0]);
  const r=await run(copy);
  assert.equal(r.status,'error');
  assert.deepEqual(r.data,[]);
  assert.ok(r.diagnostics.some(d=>d.code==='t3_grok_duplicate_conflict'));
});
test('identical billed prompt copies are not summed twice',async()=>{
  const copy=structuredClone(base);
  copy.files['private/grok/B/updates.jsonl'].r.push(
    [...copy.files['private/grok/B/updates.jsonl'].r[0]!]);
  const r=await run(copy);
  assert.equal(r.status,'ok');
  const row=r.data.find(x=>x.grain==='daily'&&x.model.state==='known'&&x.model.value==='grok-4.7-build')!;
  assert.equal(row.tokens.total.state==='known'&&row.tokens.total.value,900);
  assert.equal(row.estimatedCost,null);
});
test('incompatible or corrupt caches fail closed without emitting partial usage',async()=>{
  for(const data of [
    {...base,version:18},
    {...base,files:{...base.files,'broken':{p:'grok',r:[['bogus',0,0,1,2,0,3,0,null,null,0]]}}},
  ]){
    const r=await run(data);assert.equal(r.status,'error');assert.deepEqual(r.data,[]);
  }
});
test('source-reported prices are ignored; only the measured token evidence determines the imported row',async()=>{
  const copy=structuredClone(base) as unknown as {files:Record<string,{p:string;r:unknown[][]}>};
  copy.files['private/grok/B/updates.jsonl']!.r[0]![9]=null;
  const r=await run(copy);
  const row=r.data.find(x=>x.grain==='daily'&&x.model.state==='known'&&x.model.value==='grok-4.7-build')!;
  assert.equal(row.estimatedCost,null);
  const withSourcePrice=await run(base);
  const equivalent=withSourcePrice.data.find(x=>x.grain==='daily'&&x.model.state==='known'&&x.model.value==='grok-4.7-build')!;
  assert.equal(equivalent.estimatedCost,null);
  assert.equal(row.rawHash,equivalent.rawHash);
});
