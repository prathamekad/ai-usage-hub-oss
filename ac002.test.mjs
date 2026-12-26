import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openDatabase} from './src/storage/db.ts';
import {ingestRecords,} from './src/storage/ingest.ts';
import {selectPreferredObservations,summarize,loadObservations} from './src/storage/query.ts';
import {normalizeHermesSessions} from './src/collectors/hermes/normalize.ts';
const session={sessionId:'synthetic',profileName:'fixture',model:'modelA',startedAtEpochSeconds:1796250000,endedAtEpochSeconds:1796250060,inputTokens:10,outputTokens:10,reasoningTokens:0,cacheReadTokens:0,cacheWriteTokens:0,estimatedCostUsd:null,actualCostUsd:null,costStatus:'unknown',missingColumns:[]};
const base=normalizeHermesSessions([session],{timeZone:'Asia/Kolkata',recordedAt:'2026-12-03T03:00:00Z'}).find(x=>x.grain==='daily');
const record=(sourceId,collectorPriority,periodKey,over={})=>({...base,sourceId,collectorPriority,periodKey,rawHash:sourceId+periodKey,...over});
const main=record('hermes-statedb',10,'2026-12-03');
const old=record('hermes-statedb-archive-fixture',18,'2026-12-01');
const copy=record('ccusage',20,'2026-12-03');
const tie=record('hermes-statedb-archive-fixture',10,'2026-12-03');
function withRows(records,fn){const m=openDatabase({file:':memory:',createDirectories:false});try{ingestRecords(m.db,records);fn(m.db);}finally{m.close();}}
test('AC-002 known-disjoint date remains visible on range expansion',()=>withRows([main,old],db=>{
 assert.equal(summarize(db,{from:'2026-12-01',to:'2026-12-01'}).byAgent[0].tokens.total.value,20);
 assert.equal(summarize(db,{from:'2026-12-01',to:'2026-12-03'}).byAgent[0].tokens.total.value,40);
}));
test('overlapping lower priority history is not added',()=>withRows([main,copy],db=>{
 const result=selectPreferredObservations(loadObservations(db));assert.equal(result.selected.length,1);assert.equal(result.skipped.length,1);assert.equal(result.selected[0].sourceId,'hermes-statedb');
}));
test('direct Hermes wins same-day equal-priority archive overlap',()=>withRows([main,tie],db=>{
 const result=selectPreferredObservations(loadObservations(db));assert.equal(result.selected.length,1);assert.equal(result.selected[0].sourceId,'hermes-statedb');assert.equal(result.skipped.length,1);
}));
test('equal-priority overlapping archives are quarantined without arbitrary authority',()=>withRows([record('hermes-statedb-archive-b',10,'2026-12-03'),record('hermes-statedb-archive-a',10,'2026-12-03')],db=>{
 const rows=loadObservations(db);const a=selectPreferredObservations(rows),b=selectPreferredObservations([...rows].reverse());
 assert.equal(a.selected.length,0);assert.equal(a.skipped.length,2);assert.deepEqual(a.coverageIssues,b.coverageIssues);assert.deepEqual(a.coverageIssues,[{agent:'hermes',date:'2026-12-03',reason:'ambiguous_equal_priority_sources',sourceIds:['hermes-statedb-archive-a','hermes-statedb-archive-b']}]);assert.deepEqual(summarize(db,{from:'2026-12-03',to:'2026-12-03'}).coverageIssues,a.coverageIssues);
}));
test('distinct T3 provider lanes remain additive',()=>withRows([record('t3code-antigravity',15,'2026-12-03',{agent:'t3code'}),record('t3code-grok-usage',15,'2026-12-03',{agent:'t3code'})],db=>{
 assert.equal(selectPreferredObservations(loadObservations(db)).selected.length,2);
}));