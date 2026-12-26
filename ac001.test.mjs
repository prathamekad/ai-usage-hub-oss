import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openDatabase} from './src/storage/db.ts';
import {ingestRecords} from './src/storage/ingest.ts';
import {summarize} from './src/storage/query.ts';
import {normalizeHermesSessions} from './src/collectors/hermes/normalize.ts';
const tz='Asia/Kolkata';
const sec=s=>Date.parse(s)/1000;
const session=(id,start,end,input=100,output=82)=>({sessionId:id,profileName:'fixture',model:'fixture-model',startedAtEpochSeconds:sec(start),endedAtEpochSeconds:end===null?null:sec(end),inputTokens:input,outputTokens:output,reasoningTokens:0,cacheReadTokens:0,cacheWriteTokens:0,estimatedCostUsd:null,actualCostUsd:null,costStatus:'unknown',missingColumns:[]});
const cross=session('cross','2026-12-01T18:29:00Z','2026-12-01T18:31:00Z');
const closed=session('closed','2026-12-01T10:00:00Z','2026-12-01T12:00:00Z',20,10);
const active=session('active','2026-12-01T11:00:00Z',null,10,5);
const next=session('next','2026-12-02T10:00:00Z','2026-12-02T11:00:00Z',5,2);
function withRows(rows,fn){const m=openDatabase({file:':memory:',createDirectories:false});try{ingestRecords(m.db,normalizeHermesSessions(rows,{timeZone:tz,recordedAt:'2026-12-03T00:00:00Z'}));fn(m.db);}finally{m.close();}}
const view=(db,filter={})=>summarize(db,filter,()=> '2026-12-03T00:00:00Z',tz);
test('AC-001 cross-midnight 182 token session remains unallocated in start cohort',()=>withRows([cross],db=>{
 const a=view(db,{from:'2026-12-01',to:'2026-12-01'});assert.equal(a.hermesCalendar.cohortTotal.value,182);assert.equal(a.hermesCalendar.unallocated.value,182);assert.deepEqual(a.hermesCalendar.boundedByDay,[]);assert.equal(a.recentSessions.length,1);assert.equal(a.recentSessions[0].date,'2026-12-01');assert.equal(a.recentSessions[0].dateBasis,'session_start');
 const b=view(db,{from:'2026-12-02',to:'2026-12-02'});assert.equal(b.hermesCalendar.cohortTotal.value,0);assert.equal(b.recentSessions.length,0);
}));
test('same-day closed, cross-day and active counters conserve start-cohort total',()=>withRows([cross,closed,active,next],db=>{
 const a=view(db).hermesCalendar;assert.equal(a.cohortTotal.value,234);assert.equal(a.unallocated.value,197);assert.equal(a.boundedByDay.reduce((n,d)=>n+d.total.value,0),37);assert.equal(a.crossDayRows,1);assert.equal(a.openOrInvalidRows,1);assert.equal(a.timeZone,tz);
}));
test('range partitions preserve cumulative cohort total without fabricating daily allocation',()=>withRows([cross,closed,active,next],db=>{
 const a=view(db,{from:'2026-12-01',to:'2026-12-01'}).hermesCalendar;const b=view(db,{from:'2026-12-02',to:'2026-12-02'}).hermesCalendar;assert.equal(a.cohortTotal.value+b.cohortTotal.value,234);assert.equal(a.unallocated.value,197);assert.equal(b.unallocated.value,0);
}));
test('unknown token component cannot become measured zero in calendar lane',()=>withRows([{...closed,inputTokens:null}],db=>{
 const a=view(db).hermesCalendar;assert.equal(a.cohortTotal.state,'unknown');assert.equal(a.boundedByDay[0].total.state,'unknown');
}));
test('leap day crossing and invalid end are not allocated',()=>withRows([session('leap','2024-02-29T18:29:00Z','2024-02-29T18:31:00Z'),session('invalid','2026-12-01T10:00:00Z','2026-12-01T09:00:00Z')],db=>{
 const a=view(db).hermesCalendar;assert.equal(a.unallocated.value,364);assert.equal(a.crossDayRows,1);assert.equal(a.openOrInvalidRows,1);
}));
test('explicit unrelated agent filter does not show Hermes cohort',()=>withRows([closed],db=>{
 assert.equal(view(db,{agents:['codex']}).hermesCalendar,undefined);
}));