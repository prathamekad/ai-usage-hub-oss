import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync,backup} from 'node:sqlite';
import {openDatabase,appliedMigrations} from './src/storage/db.ts';
import {ingestRecords,upsertSource,recordCollectRun} from './src/storage/ingest.ts';
import {normalizeHermesSessions} from './src/collectors/hermes/normalize.ts';
import {ingestBillingRecords} from './src/storage/billing-ingest.ts';
import {billingRecord} from './test/helpers/dashboard.ts';
import {known,notProvided} from './src/domain/availability.ts';
import {makePreviewSnapshot} from './v3-native/preview-snapshot.mjs';
import {buildNeonViewModel,DEFAULT_GLOBAL_FILTERS} from './src/desktop/shared/neon-adapter.ts';
import {defaultDesktopSettings} from './src/desktop/settings.ts';
import {openHistoricalValuation} from './src/metrics/historical-valuation.ts';
const range={from:'2026-12-01',to:'2026-12-03'}, now=new Date('2026-12-04T00:00:00Z'),salt=Buffer.alloc(32,7);
const session=(id,start,end,input,output)=>({sessionId:id,profileName:'fixture',model:'fixture-model',startedAtEpochSeconds:Date.parse(start)/1000,endedAtEpochSeconds:Date.parse(end)/1000,inputTokens:input,outputTokens:output,reasoningTokens:0,cacheReadTokens:0,cacheWriteTokens:0,estimatedCostUsd:null,actualCostUsd:null,costStatus:'unknown',missingColumns:[]});
const norm=rows=>normalizeHermesSessions(rows,{timeZone:'Asia/Kolkata',recordedAt:now.toISOString()});
const vm=(snapshot,filters=DEFAULT_GLOBAL_FILTERS,rangeArg=range)=>buildNeonViewModel({
 snapshot,settings:defaultDesktopSettings({offline:true}),range:rangeArg,filters,
 refreshState:{status:'ok',startedAt:now.toISOString(),finishedAt:now.toISOString()},credentials:[],apiAccounts:[],
 subscriptionLedger:{subscriptions:[],readings:[]},legacySubscriptions:[],modelPricing:null,chatGptActivity:null,t3CodeGrok:null,appInfo:null,desktopCapabilitiesAvailable:true});
const snapshot=(db,r=range)=>JSON.parse(JSON.stringify(makePreviewSnapshot(db,r,now,salt)));
const withDb=(name,fn)=>test(name,()=>{const m=openDatabase({file:':memory:',createDirectories:false});try{fn(m.db);}finally{m.close();}});
withDb('native snapshot preserves cumulative cohort, range partitions and privacy through renderer adapter',db=>{
 ingestRecords(db,norm([session('synthetic-private-session','2026-12-01T18:29:00Z','2026-12-01T18:31:00Z',100,82),session('synthetic-private-closed','2026-12-02T10:00:00Z','2026-12-02T11:00:00Z',20,10)]));
 const s=snapshot(db),v=vm(s);
 assert.equal(v.hermesCalendar.cohortTotal.value,212);
 assert.equal(v.hermesCalendar.unallocated.value,182);
 assert.equal(v.hermesCalendar.boundedByDay[0].total.value,30);
 assert.ok(!JSON.stringify(s).includes('synthetic-private-session'));
 assert.ok(!JSON.stringify(s).includes('synthetic-private-closed'));
 const a={from:'2026-12-01',to:'2026-12-01'},b={from:'2026-12-02',to:'2026-12-02'};
 assert.equal(vm(snapshot(db,a),DEFAULT_GLOBAL_FILTERS,a).hermesCalendar.cohortTotal.value,182);
 assert.equal(vm(snapshot(db,b),DEFAULT_GLOBAL_FILTERS,b).hermesCalendar.cohortTotal.value,30);
 assert.equal(vm(s,{...DEFAULT_GLOBAL_FILTERS,agent:'codex'}).hermesCalendar,undefined);
});
withDb('native snapshot retains archive ambiguity without reporting a measured authoritative total',db=>{
 const base=norm([session('fixture','2026-12-03T10:00:00Z','2026-12-03T11:00:00Z',10,10)]).find(x=>x.grain==='daily');
 ingestRecords(db,['a','b'].map(x=>({...base,sourceId:'hermes-statedb-archive-'+x,collectorPriority:10,rawHash:x})));
 const s=snapshot(db),v=vm(s);
 assert.equal(s.localUsage.observations.length,0);
 assert.equal(v.sourceCoverageIssues.length,1);
 assert.equal(v.sourceCoverageIssues[0].reason,'ambiguous_equal_priority_sources');
});
withDb('native billing pipeline excludes partial periods and retains exact contained decimal',db=>{
 const row=(key,start,end,amount)=>billingRecord({naturalKey:key,recordKey:key,periodStart:known(start),periodEnd:known(end),amount:known(amount),rawHash:key});
 assert.throws(()=>ingestBillingRecords(db,[row('invalid','2026-12-01','2026-12-02','10.10')]),/Unsafe provider-state decimal/);
 assert.equal(db.prepare('SELECT count(*) AS n FROM billing_records').get().n,0);
 ingestBillingRecords(db,[row('contained','2026-12-01','2026-12-02','10.1'),row('partial','2026-11-30','2026-12-02','100')]);
 const s=snapshot(db),v=vm(s);
 assert.equal(v.costBilling.costReports.knownUsdTotal,10.1);
 assert.equal(v.costBilling.costReports.partialPeriodCount,1);
 assert.equal(v.costBilling.costReports.rows.length,2);
 assert.equal(vm(s,{...DEFAULT_GLOBAL_FILTERS,agent:'codex'}).costBilling.costReports.knownUsdTotal,null);
});
test('historical valuation on shadow copy preserves schema-8 source and replays across reopen',async()=>{
 const d=mkdtempSync(path.join(process.cwd(),'temp','historical-shadow-'));const f=path.join(d,'base.db'),shadow=path.join(d,'shadow.db');
 let h=openDatabase({file:f}),ro,copy;
 try{
  ingestRecords(h.db,norm([session('fixture','2026-12-01T10:00:00Z','2026-12-01T11:00:00Z',10,10)]));h.close();h=null;
  const bytes=readFileSync(f);
  ro=new DatabaseSync(f,{readOnly:true});assert.equal(ro.prepare('SELECT max(version) AS v FROM schema_migrations').get().v,8);
  await backup(ro,shadow);ro.close();ro=null;
  copy=new DatabaseSync(shadow);
  const r=openHistoricalValuation(copy);
  const sku={provider:'fixture',product:'api',model:'fixture-model',tier:'standard',region:'global',mode:'text',contextBand:'short',cacheTtl:'30m'};
  const rate={sku,effectiveFrom:'2026-12-01T00:00:00.000Z',effectiveTo:'2026-12-02T00:00:00.000Z',recordedAt:now.toISOString(),sourceKind:'manual_attested',sourceRef:'synthetic fixture',sourceDigest:'a'.repeat(64),rates:{input:'2',output:'4',reasoning:'4',cacheRead:'1',cacheWrite:'2'}};
  const id=r.addRate(rate);const ts={input:known(1000000),output:known(1000000),reasoning:known(0),cacheRead:known(0),cacheWrite:known(0),total:known(2000000)};
  const result=r.value(id,sku,rate.effectiveFrom,rate.effectiveTo,ts);
  assert.equal(result.usdNumerator,'6000000000000');
  assert.equal(appliedMigrations(copy).at(-1),8);
  assert.equal(snapshot(copy).localUsage.hermesCalendar.cohortTotal.value,20);
  copy.close();copy=new DatabaseSync(shadow);
  assert.deepEqual(openHistoricalValuation(copy).value(id,sku,rate.effectiveFrom,rate.effectiveTo,ts),result);
  assert.deepEqual(readFileSync(f),bytes);
 }finally{h?.close();ro?.close();copy?.close();rmSync(d,{recursive:true,force:true});}
});
withDb('native preview diagnostics retain actionable meaning without passing arbitrary diagnostic text',db=>{
 const secret='synthetic-private-diagnostic-marker';
 upsertSource(db,{id:'hermes-perf',kind:'local_history',detail:'fixture'});
 recordCollectRun(db,{sourceId:'hermes-perf',startedAt:now.toISOString(),finishedAt:now.toISOString(),status:'error',records:0,
 diagnostics:[{level:'error',code:'perf_source_incomplete',message:secret},{level:'warn',code:'usage_regression_preserved',message:secret}]});
 const s=snapshot(db),r=s.collection.runs[0];
 assert.ok(!JSON.stringify(s).includes(secret));
 assert.equal(r.diagnostics[0].message,'Performance source incomplete; prior observations may remain available.');
 assert.equal(r.diagnostics[1].message,'Regressive incoming token observations were withheld; prior records retained.');
 const a=vm(s).collectors.items.find(x=>x.catalog.id==='hermes-perf');
 assert.equal(a.status,'error');assert.equal(a.diagnostics[0].message,r.diagnostics[0].message);
});
withDb('native billing preview redacts invoice identifiers and record keys',db=>{
 const secret='synthetic-private-invoice-marker';
 ingestBillingRecords(db,[billingRecord({naturalKey:'fixture',recordKey:secret,invoiceId:known(secret),billingKind:'invoice'})]);
 const s=snapshot(db);
 assert.ok(!JSON.stringify(s).includes(secret));
 assert.equal(s.billing[0].invoiceId.state,'known');
 assert.match(s.billing[0].invoiceId.value,/^invoiceId-[a-f0-9]{12}$/);
 assert.match(s.billing[0].recordKey,/^recordKey-[a-f0-9]{12}$/);
});