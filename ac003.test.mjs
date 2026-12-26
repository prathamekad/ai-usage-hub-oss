import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openDatabase} from './src/storage/db.ts';
import {ingestRecords,snapshotPruneOptions} from './src/storage/ingest.ts';
import {normalizeHermesSessions} from './src/collectors/hermes/normalize.ts';
import {known,unknown} from './src/domain/availability.ts';
import {tokenCounts} from './src/domain/tokens.ts';
const session={sessionId:'synthetic',profileName:'fixture',model:'modelA',startedAtEpochSeconds:1796250000,endedAtEpochSeconds:1796250060,inputTokens:10,outputTokens:10,reasoningTokens:0,cacheReadTokens:0,cacheWriteTokens:0,estimatedCostUsd:null,actualCostUsd:null,costStatus:'unknown',missingColumns:[]};
const base=normalizeHermesSessions([session],{timeZone:'Asia/Kolkata',recordedAt:'2026-12-03T03:00:00Z'}).find(x=>x.grain==='daily');
const full=(i,o,t,hash,extras={})=>({...base,sourceId:'antigravity-native',agent:'antigravity',tokens:tokenCounts({input:known(i),output:known(o),total:known(t),...extras}),rawHash:hash});
const read=db=>({...db.prepare("SELECT input_tokens,output_tokens,total_tokens,input_state,output_state,total_state,raw_hash FROM usage_observations WHERE source_id='antigravity-native'").get()});
const partial={preserveLargerTotals:true};
function scenario(name,initial,next,expected,options=partial){
 test(name,()=>{const m=openDatabase({file:':memory:',createDirectories:false});try{
  ingestRecords(m.db,[initial]); const prior=read(m.db);
  const result=ingestRecords(m.db,[next],options); const actual=read(m.db);
  if(expected==='retain'){assert.deepEqual(actual,prior);assert.equal(result.updated,0);assert.equal(result.unchanged,1);}
  else {assert.equal(actual.raw_hash,next.rawHash);assert.equal(result.updated,1);}
  assert.equal(result.deleted,0); const replay=ingestRecords(m.db,[next],options);assert.equal(replay.updated,0);assert.equal(replay.unchanged,1);
 }finally{m.close();}});
}
scenario('AC-003 exact reproduction: increasing total must not reduce known input',full(10,10,20,'a'),full(9,12,21,'b'),'retain');
scenario('equal total must not swap measured components',full(10,10,20,'a'),full(9,11,20,'b'),'retain');
scenario('known component cannot become unknown during partial capture',full(10,10,20,'a'),full(11,10,21,'b',{input:unknown()}),'retain');
scenario('known total cannot become unknown during partial capture',full(10,10,20,'a'),full(11,10,21,'b',{total:unknown()}),'retain');
scenario('cache read regression is refused',full(10,10,25,'a',{cacheRead:known(5)}),full(12,10,26,'b',{cacheRead:known(4)}),'retain');
scenario('reasoning regression is refused',full(10,10,25,'a',{reasoning:known(5)}),full(12,10,26,'b',{reasoning:known(4)}),'retain');
scenario('cache write regression is refused',full(10,10,25,'a',{cacheWrite:known(5)}),full(12,10,26,'b',{cacheWrite:known(4)}),'retain');
scenario('monotonic complete vector may advance during partial capture',full(10,10,20,'a'),full(11,12,23,'b'),'update');
scenario('unknown can become measured without regressing existing values',full(10,10,20,'a',{reasoning:unknown()}),full(10,10,21,'b',{reasoning:known(1)}),'update');
scenario('complete snapshot retains existing correction semantics',full(10,10,20,'a'),full(9,12,21,'b'),'update',{});
test('partial capture cannot authorize pruning',()=>{assert.equal(snapshotPruneOptions('partial',[full(10,10,20,'a')]),undefined);});