import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AntigravityNativeCollector,decodeGeneration} from '../src/collectors/antigravity-native.ts';
import {estimateApiEquivalentModelCost,installExternalModelRates} from '../src/metrics/api-equivalent-cost.ts';
import {openDatabase} from '../src/storage/db.ts';
import {ingestRecords} from '../src/storage/ingest.ts';
import {loadDashboardSnapshot} from '../src/application/dashboard.ts';
import {hashTelemetryFields} from '../src/domain/ids.ts';
import {projectIdentity} from '../src/attribution/project.ts';
import {syncAntigravityPerformance} from '../src/collectors/perf/antigravity-perf.ts';
import {watermarkKey} from '../src/collectors/perf/common.ts';
import {computePerformanceHash,ingestPerformanceEvents,loadPerformanceEvents,setPerfWatermark} from '../src/storage/perf-store.ts';
import type {PerformanceEventInput} from '../src/storage/perf-store.ts';
const v=(n:number)=>{const b:number[]=[];let x=BigInt(n);while(x>127n){b.push(Number(x&127n)|128);x>>=7n;}b.push(Number(x));return Buffer.from(b);};
const n=(f:number,x:number)=>Buffer.concat([v(f*8),v(x)]);
const b=(f:number,x:Uint8Array|string)=>{const a=Buffer.from(x);return Buffer.concat([v(f*8+2),v(a.length),a]);};
const stats=(i=100)=>Buffer.concat([n(1,1532),n(2,i),n(3,20),n(5,500),n(9,8),n(10,12)]);
const timestamp=Date.parse('2026-11-25T03:30:00Z')/1000;
const meta=(i=100)=>Buffer.concat([b(1,n(1,timestamp)),b(9,stats(i)),b(4,'private ignored text')]);
const gen=(idx:number, i=100,model='gemini-4-neon')=>Buffer.concat([
  b(1,Buffer.concat([b(4,stats(i)),b(19,model),b(99,'private ignored text')])),
  b(2,v(idx)),b(4,'same-run-id')
]);
test('measured Antigravity usage for the legacy 24H flag is that local calendar day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiuh-agy-rolling-'));
  const handle = openDatabase({file: ':memory:'});
  const at = (iso: string) => n(1, Date.parse(iso) / 1000);
  try {
    const source = new DatabaseSync(join(dir,'44444444-4444-4444-8444-444444444444.db'));
    try {
      source.exec('create table gen_metadata(idx integer primary key,data blob);create table steps(idx integer primary key,metadata blob)');
      const addStep = source.prepare('insert into steps values(?,?)');
      const addGen = source.prepare('insert into gen_metadata values(?,?)');
      source.exec('create table trajectory_metadata_blob(data blob)');
      source.prepare('insert into trajectory_metadata_blob values(?)').run(b(1,b(1,'file:///C:/fixture/workspace')));
      // The step with counters is not the earliest nor the last to finish.
      addStep.run(1, Buffer.concat([b(1, at('2026-11-25T03:00:00Z')), b(7, at('2026-11-25T03:02:00Z')), b(9, stats())]));
      addStep.run(2, Buffer.concat([b(1, at('2026-11-25T02:59:00Z')), b(7, at('2026-11-25T03:04:00Z'))]));
      addGen.run(0, Buffer.concat([b(1, Buffer.concat([b(4, stats()), b(19,'gemini-4-neon')])), b(2, Buffer.concat([v(1), v(2)])), b(4,'same-run-id')]));
      addStep.run(3, Buffer.concat([b(1, at('2026-11-25T03:10:00Z')), b(7, at('2026-11-25T03:12:00Z')), b(9, stats(200))]));
      addGen.run(1, gen(3, 200));
      addStep.run(4, meta(50)); // No recorded completion: calendar usage only.
      addGen.run(2, gen(4, 50, 'gemini-4-carbon'));
    } finally { source.close(); }
    const result = await new AntigravityNativeCollector(dir).collect({timeZone:'UTC'});
    assert.equal(result.status, 'ok');
    // Seed the previous session record to test equal-token backfill, not just a fresh import.
    ingestRecords(handle.db, result.data.map(row => row.grain === 'daily' ? row : ({...row,
      project: null, timestamps: {recordedAt: row.timestamps.recordedAt, endedAt: '2026-11-25T03:30:00.000Z'},
      rawHash: hashTelemetryFields({sourceId: row.sourceId, grain: row.grain, key: row.periodKey, day:'2026-11-25', model: row.model.state === 'known' ? row.model.value : null, tokens: row.tokens}),
    })));
    const options = {timeZone:'UTC', now: () => new Date('2026-11-25T04:00:00Z')};
    const day = {from:'2026-11-25', to:'2026-11-25'} as const;
    const today = loadDashboardSnapshot(handle.db, {rolling24h:true}, options);
    assert.equal(today.metadata.rolling24h, undefined);
    assert.deepEqual(today.metadata.range, day);
    assert.deepEqual(today.localUsage.byAgent, loadDashboardSnapshot(handle.db, day, options).localUsage.byAgent);

    assert.equal(ingestRecords(handle.db, result.data).updated, 2, 'equal-token replay backfills the original session keys');
    const bounded = result.data.find(row => row.grain === 'session' && row.model.state === 'known' && row.model.value === 'gemini-4-neon');
    assert.equal(bounded?.project?.projectId, projectIdentity({workingDirectory:'C:/fixture/workspace'})?.projectId);
    assert.equal(bounded?.timestamps.startedAt, '2026-11-25T02:59:00.000Z');
    assert.equal(bounded?.timestamps.endedAt, '2026-11-25T03:12:00.000Z');
    assert.equal(syncAntigravityPerformance(handle.db, {conversationsDir:dir,timeZone:'UTC'}).inserted, 2);
    const calendar = loadDashboardSnapshot(handle.db, day, options);
    assert.deepEqual(calendar.localUsage.byAgent[0]?.tokens.total, {state:'known',value:1910});
    assert.deepEqual(loadDashboardSnapshot(handle.db, {rolling24h:true}, options).localUsage.byAgent, calendar.localUsage.byAgent, 'the legacy flag is this local day, not a second session total');
    assert.equal(calendar.localUsage.performanceEvents?.length, 2, 'performance observations are reported separately');
    assert.deepEqual(loadDashboardSnapshot(handle.db, {rolling24h:true}, {...options, now: () => new Date('2026-11-26T03:00:00Z')}).localUsage.byAgent, [], 'the next local day does not keep yesterday');
  } finally { handle.close(); rmSync(dir, {recursive:true,force:true}); }
});

test('native generation mapping normalizes output, separates cached input, validates exact matching step',()=>{
  const x=decodeGeneration(gen(9),idx=>idx===9?meta():undefined);
  assert.equal(x.model,'gemini-4-neon');
  assert.deepEqual(x.counts,{modelEnum:1532,input:100,cacheRead:500,cacheWrite:0,output:12,reasoning:8,total:620});
  assert.equal(x.stamp,'2026-11-25T03:30:00.000Z');
  assert.throws(()=>decodeGeneration(gen(9),()=>meta(101)),/matching/);
  assert.throws(()=>decodeGeneration(Buffer.from([10,127]),()=>meta()));
  assert.notEqual(x.id,decodeGeneration(gen(10),()=>meta()).id);
});
test('native generation preserves a measured open start and rounds closed bounds outwards to milliseconds', () => {
  assert.deepEqual(decodeGeneration(gen(9), () => meta()).bounds, {startedAt:'2026-11-25T03:30:00.000Z'});
  const step = Buffer.concat([
    b(1,Buffer.concat([n(1,timestamp),n(2,999999)])),
    b(7,Buffer.concat([n(1,timestamp+1),n(2,1)])),
    b(9,stats()),
  ]);
  const result = decodeGeneration(gen(9), () => step);
  assert.equal(result.id, decodeGeneration(gen(9), () => meta()).id, 'sub-ms rounding cannot change the legacy measurement identity');
  assert.deepEqual(result.bounds, {startedAt:'2026-11-25T03:30:00.000Z',endedAt:'2026-11-25T03:30:01.001Z'});
  const reversed = Buffer.concat([b(1,n(1,timestamp)),b(7,n(1,timestamp-1)),b(9,stats())]);
  assert.deepEqual(decodeGeneration(gen(9), () => reversed).bounds, {startedAt:'2026-11-25T03:30:00.000Z'});
});
test('Antigravity performance attributes only explicit model tiers and a unique recorded workspace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiuh-agy-perf-attribution-'));
  const handle = openDatabase({file: ':memory:'});
  const workspace = 'file:///C:/synthetic-private-parent/fixture%20workspace';
  const seed = (id: string, workspaces: string[], models: string[]) => {
    const source = new DatabaseSync(join(dir, id + '.db'));
    try {
      source.exec('create table gen_metadata(idx integer primary key,data blob);create table steps(idx integer primary key,metadata blob);create table trajectory_metadata_blob(id text primary key,data blob)');
      source.prepare('insert into trajectory_metadata_blob values(?,?)').run(id, Buffer.concat([
        ...workspaces.map(uri => b(1,b(1,uri))), b(2,'file:///C:/file-in-unrelated-metadata'),
      ]));
      for (const [idx, model] of models.entries()) {
        source.prepare('insert into steps values(?,?)').run(idx, Buffer.concat([meta(),b(7,n(1,timestamp+3))]));
        source.prepare('insert into gen_metadata values(?,?)').run(idx, Buffer.concat([
          b(1,Buffer.concat([b(4,stats()),b(11,n(1,1)),b(12,n(1,2)),b(19,model)])), b(2,v(idx)),b(4,'same-run-id'),
        ]));
      }
    } finally { source.close(); }
  };
  try {
    seed('55555555-5555-4555-8555-555555555555', [workspace], ['gemini-4-hydrogen-tiered-high','gemini-4-hydrogen-tiered-xhigh','gemini-4-hydrogen','gemini-4-hydrogen-high']);
    seed('66666666-6666-4666-8666-666666666666', [workspace,'file:///C:/other-workspace'], ['gemini-4-carbon']);
    seed('77777777-7777-4777-8777-777777777777', ['file://remote-host/C:/not-local'], ['gemini-4-neon']);
    const options = {conversationsDir: dir, home: 'C:/synthetic-home', timeZone:'UTC'};
    const legacySource = join(dir,'55555555-5555-4555-8555-555555555555.db');
    const {mtimeMs,size:sizeBytes} = statSync(legacySource);
    setPerfWatermark(handle.db,{cursorKey:watermarkKey('antigravity-perf',legacySource),mtimeMs,sizeBytes,lastSeq:'3'});
    assert.equal(syncAntigravityPerformance(handle.db, options).inserted, 6);
    const events = loadPerformanceEvents(handle.db);
    const byModel = new Map(events.map(row => [row.model, row]));
    for (const [suffix, effort, evidenceClass] of [['-tiered-high','high','model_usage'],['-tiered-xhigh','xhigh','model_usage'],['',null,null],['-high',null,null]]) {
      const row = byModel.get('gemini-4-hydrogen' + suffix);
      assert.equal(row?.reasoningEffort, effort);
      assert.equal(row?.attribution?.evidenceClass, evidenceClass);
      assert.equal(row?.projectId, projectIdentity({workingDirectory:'C:/synthetic-private-parent/fixture workspace',home:options.home})?.projectId);
    }
    assert.equal(byModel.get('gemini-4-carbon')?.projectId, null, 'multiple workspace roots are ambiguous');
    assert.equal(byModel.get('gemini-4-neon')?.projectId, null, 'remote URIs do not identify a local project');
    assert.equal(JSON.stringify(events).includes('synthetic-private-parent'), false);
    assert.equal(syncAntigravityPerformance(handle.db, options).filesSkipped, 3);
  } finally { handle.close(); rmSync(dir, {recursive:true,force:true}); }
});

test('Antigravity replays v2 files to enrich legacy performance rows and resolves only matching prior conflicts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiuh-agy-legacy-perf-'));
  const legacy = openDatabase({file: ':memory:'});
  const reference = openDatabase({file: ':memory:'});
  const file = join(dir, '88888888-8888-4888-8888-888888888888.db');
  const models = ['gemini-4-hydrogen-tiered-high','gemini-4-hydrogen-tiered-xhigh','gemini-4-hydrogen',
    'gemini-4-neon','gemini-4-hydrogen-tiered-high','gemini-4-hydrogen-tiered-xhigh'];
  try {
    const source = new DatabaseSync(file);
    try {
      source.exec('create table gen_metadata(idx integer primary key,data blob);create table steps(idx integer primary key,metadata blob);create table trajectory_metadata_blob(id text primary key,data blob)');
      source.prepare('insert into trajectory_metadata_blob values(?,?)').run('trajectory', b(1,b(1,'file:///C:/synthetic-private-parent/fixture%20workspace')));
      for (const [idx, model] of models.entries()) {
        source.prepare('insert into steps values(?,?)').run(idx, Buffer.concat([meta(),b(7,n(1,timestamp+3))]));
        source.prepare('insert into gen_metadata values(?,?)').run(idx, gen(idx, 100, model));
      }
    } finally { source.close(); }
    const options = {conversationsDir: dir, home:'C:/synthetic-home',timeZone:'UTC'};
    const expectedProject = projectIdentity({workingDirectory:'C:/synthetic-private-parent/fixture workspace',home:options.home})!.projectId;
    assert.equal(syncAntigravityPerformance(reference.db, options).inserted, models.length);
    const incoming = loadPerformanceEvents(reference.db).sort((a,d) => a.eventSeq.localeCompare(d.eventSeq));
    const old: PerformanceEventInput[] = incoming.map(event=>({...event, projectId:null, reasoningEffort:null, attribution:{...event.attribution!, evidenceClass:null}}));
    old[1] = {...old[1]!, reasoningEffort:'high'}; // A known value is not replaced by xhigh.
    old[3] = {...old[3]!, inputTokens: 101}; // Real measurement change must remain a conflict.
    const otherProject = projectIdentity({workingDirectory:'C:/synthetic-existing-project',home:options.home})!.projectId;
    old[4] = {...old[4]!, projectId:otherProject}; // Neither dimension can be updated over a disagreement.
    old[5] = {...old[5]!, projectId:expectedProject}; // Effort-only upgrade preserves a known matching project.
    assert.equal(ingestPerformanceEvents(legacy.db, old).inserted, models.length);
    const ids = loadPerformanceEvents(legacy.db).map(event => event.id).sort();
    const {mtimeMs,size:sizeBytes} = statSync(file);
    setPerfWatermark(legacy.db,{cursorKey:watermarkKey('antigravity-perf-v2',file),mtimeMs,sizeBytes,lastSeq:'5'});

    // Recreate v2's conflict rows, including a replay that could see the tier but not the workspace.
    const oldConflict = legacy.db.prepare('INSERT INTO performance_conflicts (natural_key,incoming_hash,conflict_facts) VALUES (?,?,?)');
    const unrelated = {...incoming[0]!, e2eLatencyMs:13_000};
    for (const prior of [incoming[0]!, {...incoming[0]!, projectId:null}, {...incoming[0]!, reasoningEffort:null, attribution:{...incoming[0]!.attribution!,evidenceClass:null}}, unrelated, incoming[1]!, incoming[3]!, incoming[5]!]) {
      oldConflict.run(prior.naturalKey, computePerformanceHash(prior), JSON.stringify({reasoningEffort:prior.reasoningEffort, attribution:prior.attribution}));
    }

    const replay = syncAntigravityPerformance(legacy.db, options);
    assert.equal(replay.filesScanned, 1);
    assert.equal(replay.updated, 3, 'enrich matching tiers and workspace-only rows in place despite the v2 watermark');
    assert.equal(replay.inserted, 0);
    assert.equal(replay.conflicts, 3);
    const stored = loadPerformanceEvents(legacy.db).sort((a,d) => a.eventSeq.localeCompare(d.eventSeq));
    assert.deepEqual(stored.map(event => event.id).sort(), ids);
    assert.deepEqual(stored.map(row => [row.reasoningEffort,row.projectId,row.attribution?.evidenceClass,row.inputTokens]), [
      ['high',expectedProject,'model_usage',100], ['high',null,null,100], [null,expectedProject,null,100],
      [null,null,null,101], [null,otherProject,null,100], ['xhigh',expectedProject,'model_usage',100],
    ]);
    assert.equal(stored[0]!.rawHash, computePerformanceHash(incoming[0]!));
    assert.equal(stored[2]!.rawHash, computePerformanceHash(incoming[2]!));
    const conflicts = legacy.db.prepare('SELECT incoming_hash FROM performance_conflicts ORDER BY incoming_hash').all().map(row=>row.incoming_hash);
    assert.deepEqual(conflicts, [unrelated,incoming[1]!,incoming[3]!,incoming[4]!].map(computePerformanceHash).sort());
    assert.equal(syncAntigravityPerformance(legacy.db, options).filesSkipped, 1);
    const repeat = syncAntigravityPerformance(legacy.db, {...options,forceRescan:true});
    assert.deepEqual([repeat.inserted,repeat.updated,repeat.unchanged,repeat.conflicts],[0,0,3,3]);

    const unmeasured = {...stored[2]!, reasoningEffort:'high', attribution:{...stored[2]!.attribution!,evidenceClass:'model_usage' as const}};
    const rawWorkspace = {...stored[3]!, projectId:'C:/raw-unhashed-project'};
    assert.deepEqual(ingestPerformanceEvents(legacy.db,[unmeasured,rawWorkspace]),{inserted:0,updated:0,unchanged:0,conflicts:2});
    const afterRefusal = loadPerformanceEvents(legacy.db);
    assert.equal(afterRefusal.find(row=>row.eventSeq==='gen:2')?.reasoningEffort,null);
    assert.equal(afterRefusal.find(row=>row.eventSeq==='gen:3')?.projectId,null);
  } finally { reference.close(); legacy.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('native SQLite daily and session rows are stable, independently priced, and fail closed on bad generation',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'aiuh-agy-'));
  try{
    const file=join(dir,'11111111-1111-4111-8111-111111111111.db'),d=new DatabaseSync(file);
    d.exec('create table gen_metadata(idx integer primary key,data blob);create table steps(idx integer primary key,metadata blob)');
    d.prepare('insert into steps values(?,?)').run(9,meta());
    d.prepare('insert into steps values(?,?)').run(10,meta(200));
    d.prepare('insert into gen_metadata values(?,?)').run(0,gen(9));
    d.prepare('insert into gen_metadata values(?,?)').run(1,gen(10,200));
    // Duplicate mapping of the same generation cannot inflate totals.
    d.prepare('insert into gen_metadata values(?,?)').run(2,gen(9));
    d.close();
    const collector=new AntigravityNativeCollector(dir),ctx={timeZone:'Asia/Kolkata'};
    const r=await collector.collect(ctx);
    assert.equal(r.status,'ok');assert.equal(r.data.length,2);
    const daily=r.data.find(x=>x.grain==='daily')!;
    assert.equal(daily.periodKey,'2026-11-25');assert.deepEqual(daily.tokens.total,{state:'known',value:1340});
    assert.equal(daily.actualCost,null);assert.equal(daily.estimatedCost,null);
    assert.equal(JSON.stringify(r).includes('private ignored text'),false);
    assert.deepEqual((await collector.collect(ctx)).data.map(x=>x.rawHash),r.data.map(x=>x.rawHash));
    installExternalModelRates([{model:'gemini-4-neon',input:{min:3,max:3},cacheRead:{min:0.15,max:0.15},output:{min:15,max:15},source:'LiteLLM community model cost map',verifiedAt:'2026-11-25'}]);
    try{const price=estimateApiEquivalentModelCost({label:'gemini-4-neon',tokens:daily.tokens});assert.equal(price.priced,true);if(price.estimatedUsd.state==='known')assert.ok(Math.abs(price.estimatedUsd.value-0.00165)<1e-10);}
    finally{installExternalModelRates([]);}
    const d2=new DatabaseSync(file);d2.prepare('insert into gen_metadata values(?,?)').run(3,Buffer.from([10,127]));d2.close();
    const partial=await collector.collect(ctx);
    assert.equal(partial.status,'partial');
    assert.equal(partial.data.length,2);
    assert.ok(partial.diagnostics.some(x=>x.code==='agy_unverified_generation'));
    assert.ok(partial.diagnostics.some(x=>x.code==='agy_native_coverage'));
  }finally{rmSync(dir,{recursive:true,force:true});}
});

const transportError=()=>Buffer.concat([b(4,'aborted-run-id'),b(5,'request aborted')]);
async function collectWith(rows:Uint8Array[]){
  const dir=mkdtempSync(join(tmpdir(),'aiuh-agy-transport-'));
  try{
    const d=new DatabaseSync(join(dir,'55555555-5555-4555-8555-555555555555.db'));
    try{
      d.exec('create table gen_metadata(idx integer primary key,data blob);create table steps(idx integer primary key,metadata blob)');
      d.prepare('insert into steps values(?,?)').run(9,meta());
      d.prepare('insert into gen_metadata values(?,?)').run(0,gen(9));
      rows.forEach((row,i)=>d.prepare('insert into gen_metadata values(?,?)').run(i+1,row));
    }finally{d.close();}
    return await new AntigravityNativeCollector(dir).collect({timeZone:'UTC'});
  }finally{rmSync(dir,{recursive:true,force:true});}
}

test('quarantine made only of transport_error_no_usage rows stays ok with an info count', async () => {
  const result=await collectWith([transportError(),transportError()]);
  assert.equal(result.status,'ok');
  assert.deepEqual(result.data.find(x=>x.grain==='daily')?.tokens.total,{state:'known',value:620});
  const info=result.diagnostics.find(x=>x.code==='agy_transport_error_no_usage');
  assert.equal(info?.level,'info');
  assert.match(info?.message??'',/transport_error_no_usage=2/);
  assert.equal(result.diagnostics.some(x=>x.level==='warn'),false);
});

test('any other quarantine reason, alone or mixed with transport errors, stays partial with a warning', async () => {
  for(const rows of [[Buffer.from([10,127])],[transportError(),Buffer.from([10,127])],[transportError(),gen(77)]]){
    const result=await collectWith(rows);
    assert.equal(result.status,'partial');
    const warn=result.diagnostics.find(x=>x.code==='agy_unverified_generation');
    assert.equal(warn?.level,'warn');
    assert.equal(result.diagnostics.some(x=>x.code==='agy_transport_error_no_usage'),false);
    if(rows.length===2)assert.match(warn?.message??'',/transport_error_no_usage=1/);
  }
});

test('partial reconciliation preserves larger historical totals, supports WAL-only rows, and recovers when finalized', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiuh-agy-partial-'));
  try {
    const file = join(dir, '22222222-2222-4222-8222-222222222222.db');
    const d = new DatabaseSync(file);
    d.exec('PRAGMA journal_mode=WAL; create table gen_metadata(idx integer primary key,data blob);create table steps(idx integer primary key,metadata blob)');
    d.prepare('insert into steps values(?,?)').run(9, meta(100));
    d.prepare('insert into steps values(?,?)').run(10, meta(200));
    d.prepare('insert into gen_metadata values(?,?)').run(0, gen(9, 100));
    d.prepare('insert into gen_metadata values(?,?)').run(1, gen(10, 200));
    d.close();

    const handle = openDatabase({ file: ':memory:', createDirectories: false });
    const db = handle.db;
    const collector = new AntigravityNativeCollector(dir);
    const ctx = { timeZone: 'Asia/Kolkata' };
    const first = await collector.collect(ctx);
    assert.equal(first.status, 'ok');
    ingestRecords(db, first.data, { preserveLargerTotals: false });

    // Simulate an incomplete generation (missing matching step 11) + a smaller partial subset on same day
    const d2 = new DatabaseSync(file);
    d2.prepare('insert into gen_metadata values(?,?)').run(2, gen(11, 300));
    // Also add an unrelated valid generation on another model in WAL without checkpointing
    d2.prepare('insert into steps values(?,?)').run(12, meta(50));
    d2.prepare('insert into gen_metadata values(?,?)').run(3, gen(12, 50, 'gemini-4-hydrogen'));
    d2.close();

    const partial = await collector.collect(ctx);
    assert.equal(partial.status, 'partial');
    const hydrogen = partial.data.find((x) => x.grain === 'daily' && x.model.state === 'known' && x.model.value === 'gemini-4-hydrogen');
    assert.ok(hydrogen, 'unrelated valid WAL-only generation must be collected despite quarantined row');
    const summary = ingestRecords(db, partial.data, { preserveLargerTotals: true });
    assert.ok(summary.inserted >= 2);

    // Now finalize step 11; collector must recover to ok and update totals
    const d3 = new DatabaseSync(file);
    d3.prepare('insert into steps values(?,?)').run(11, meta(300));
    d3.close();
    const recovered = await collector.collect(ctx);
    assert.equal(recovered.status, 'ok');
    const neonDaily = recovered.data.find((x) => x.grain === 'daily' && x.model.state === 'known' && x.model.value === 'gemini-4-neon')!;
    assert.deepEqual(neonDaily.tokens.total, { state: 'known', value: 1340 + 820 });
    handle.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('all-malformed Antigravity DB fails as error and partial ingest never shrinks existing totals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiuh-agy-err-'));
  try {
    const file = join(dir, '33333333-3333-4333-8333-333333333333.db');
    const d = new DatabaseSync(file);
    d.exec('create table gen_metadata(idx integer primary key,data blob);create table steps(idx integer primary key,metadata blob)');
    d.prepare('insert into gen_metadata values(?,?)').run(0, Buffer.from([10, 127]));
    d.close();
    const collector = new AntigravityNativeCollector(dir);
    const errRes = await collector.collect({ timeZone: 'Asia/Kolkata' });
    assert.equal(errRes.status, 'error');
    assert.deepEqual(errRes.data, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreadable Antigravity database does not suppress verified sibling usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiuh-agy-mixed-'));
  try {
    const broken = join(dir,'11111111-1111-4111-8111-111111111111.db');
    writeFileSync(broken, 'incomplete database');
    const d = new DatabaseSync(join(dir,'22222222-2222-4222-8222-222222222222.db'));
    try {
      d.exec('create table gen_metadata(idx integer primary key,data blob);create table steps(idx integer primary key,metadata blob)');
      d.prepare('insert into steps values(?,?)').run(9,meta());
      d.prepare('insert into gen_metadata values(?,?)').run(0,gen(9));
    } finally { d.close(); }
    const result = await new AntigravityNativeCollector(dir).collect({timeZone:'Asia/Kolkata'});
    assert.equal(result.status,'partial');
    assert.deepEqual(result.data.find(x=>x.grain==='daily')?.tokens.total,{state:'known',value:620});
    assert.ok(result.diagnostics.some(x=>x.code==='agy_native_input_unavailable'));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
