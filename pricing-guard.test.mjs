import {test} from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';import path from 'node:path';
import {createModelPricingService,MODEL_PRICE_CACHE_FILE} from './src/desktop/model-pricing-service.ts';
import {nodeFileIo} from './src/desktop/atomic-file.ts';
import {installManualModelRates,estimateApiEquivalentModelCost,installExternalModelRates} from './src/metrics/api-equivalent-cost.ts';
import {known,notProvided} from './src/domain/availability.ts';
import {tokenCounts} from './src/domain/tokens.ts';
const tokens=tokenCounts({input:known(1000000),cacheRead:known(0),cacheWrite:known(0),output:known(0),reasoning:known(0),total:known(1000000)});
const rate=(date,value)=>({model:'synthetic-rate',inputUsdPer1M:value,cacheReadUsdPer1M:0,outputUsdPer1M:0,effectiveDate:date});
test('FIN-008 future manual rate is not active in current-reference calculation',()=>{try{
 installManualModelRates([rate('2099-01-01',8),rate('2026-11-01',3)]);
 assert.equal(estimateApiEquivalentModelCost({label:'synthetic-rate',tokens},{referenceDate:'2026-12-05'}).estimatedUsd.value,3);
 installManualModelRates([rate('2099-01-01',8)]);
 assert.equal(estimateApiEquivalentModelCost({label:'synthetic-rate',tokens},{referenceDate:'2026-12-05'}).priced,false);
}finally{installManualModelRates([]);}});
test('FIN-008 invalid calendar date is rejected',()=>{try{installManualModelRates([rate('2026-02-30',8)]);assert.equal(estimateApiEquivalentModelCost({label:'synthetic-rate',tokens},{referenceDate:'2026-12-05'}).priced,false);}finally{installManualModelRates([]);}});
test('FIN-011 missing exclusive reasoning must not become zero',()=>{try{installManualModelRates([rate('2026-11-01',3)]);assert.equal(estimateApiEquivalentModelCost({label:'synthetic-rate',tokens:{...tokens,reasoning:notProvided()}},{tokensAlreadyExclusive:true}).priced,false);}finally{installManualModelRates([]);}});
test('FIN-011 contradictory exclusive sum must not be priced',()=>{try{installManualModelRates([rate('2026-11-01',3)]);assert.equal(estimateApiEquivalentModelCost({label:'synthetic-rate',tokens:{...tokens,total:known(1)}},{tokensAlreadyExclusive:true}).priced,false);}finally{installManualModelRates([]);}});
test('FIN-010 accepted large feed survives restart using same serialized size guard',async()=>{
 const d=await mkdtemp(path.join(process.cwd(),'temp','price-cache-'));try{
 const item={litellm_provider:'openai',mode:'chat',input_cost_per_token:3e-6,output_cost_per_token:12e-6,cache_read_input_token_cost:0.3e-6};
 const fixture=Object.fromEntries(Array.from({length:18000},(_,i)=>['fixture-long-model-name-'+String(i).padStart(5,'0'),item]));
 const opts={dataDir:d,io:nodeFileIo,offline:()=>false,now:()=>new Date('2026-12-05T10:00:00Z'),fetcher:async()=>new Response(JSON.stringify(fixture))};
 const a=createModelPricingService(opts);assert.equal((await a.refresh()).state,'updated');
 assert.ok((await readFile(path.join(d,MODEL_PRICE_CACHE_FILE))).length>3000000);
 const b=createModelPricingService({...opts,offline:()=>true,fetcher:async()=>{throw Error('network forbidden');}});await b.load();assert.equal(b.snapshot().entries.length,18000);
 }finally{await rm(d,{recursive:true,force:true});}
});