import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {nodeFileIo} from '../src/desktop/atomic-file.ts';
import {known} from '../src/domain/availability.ts';
import {tokenCounts} from '../src/domain/tokens.ts';
import {
  estimateApiEquivalentModelCost,installExternalModelRates,
} from '../src/metrics/api-equivalent-cost.ts';
import {
  createModelPricingService,parseCommunityCostMap,MODEL_PRICE_SOURCE,MODEL_PRICE_CACHE_FILE,
} from '../src/desktop/model-pricing-service.ts';
const counts=tokenCounts({
  input:known(1_000_000),cacheRead:known(1_000_000),cacheWrite:known(0),
  output:known(1_000_000),reasoning:known(0),total:known(3_000_000),
});
const response=(json:unknown)=>new Response(JSON.stringify(json),{
  status:200,headers:{'Content-Type':'application/json'},
});
const fixture={
  'sample-2026-new-model':{
    litellm_provider:'openai',mode:'chat',
    input_cost_per_token:3e-6,output_cost_per_token:12e-6,
    cache_read_input_token_cost:0.3e-6,
  },
  'openai/sample-2026-new-model':{
    litellm_provider:'openai',mode:'chat',
    input_cost_per_token:3e-6,output_cost_per_token:12e-6,
    cache_read_input_token_cost:0.3e-6,
  },
  'gpt-6.2-sol':{
    litellm_provider:'openai',mode:'chat',
    input_cost_per_token:100e-6,output_cost_per_token:300e-6,
    cache_read_input_token_cost:99e-6,
  },
};
test('GPT-6.2 official short/long Standard prices are present before network refresh',()=>{
  installExternalModelRates([]);
  const sol=estimateApiEquivalentModelCost({label:'gpt-6.2-sol',tokens:counts});
  const astra=estimateApiEquivalentModelCost({label:'gpt-6.2-astra',tokens:counts});
  assert.equal(sol.priced,true);assert.equal(astra.priced,true);
  assert.equal(sol.pricingDate,'2026-11-18');
  assert.equal(astra.pricingDate,'2026-11-18');
  assert.equal(sol.minimumUsd.state,'known');
  assert.equal(astra.maximumUsd.state,'known');
  if(sol.minimumUsd.state==='known')assert.equal(sol.minimumUsd.value,12.1);
  if(sol.maximumUsd.state==='known')assert.equal(sol.maximumUsd.value,19.2);
  if(astra.minimumUsd.state==='known')assert.equal(astra.minimumUsd.value,48.4);
  if(astra.maximumUsd.state==='known')assert.equal(astra.maximumUsd.value,76.8);
});
test('exact community prices update new models but never override official pinned rates',()=>{
  const prices=parseCommunityCostMap(fixture,'2026-11-18');
  assert.equal(prices.length,2);
  installExternalModelRates(prices);
  const newModel=estimateApiEquivalentModelCost({label:'sample-2026-new-model',tokens:counts});
  assert.equal(newModel.priced,true);
  assert.equal(newModel.source,'LiteLLM community model cost map');
  if(newModel.estimatedUsd.state==='known')assert.equal(newModel.estimatedUsd.value,15.3);
  const official=estimateApiEquivalentModelCost({label:'gpt-6.2-sol',tokens:counts});
  assert.match(official.source??'',/OpenAI GPT-6.2 Sol/);
  const unknown=estimateApiEquivalentModelCost({label:'sample-2026-new-model-latest',tokens:counts});
  assert.equal(unknown.priced,false);
  installExternalModelRates([]);
});
test('feed parser rejects missing cache rates, wrong units and ambiguous duplicate model costs',()=>{
  assert.throws(()=>parseCommunityCostMap([], '2026-11-18'),/unavailable/);
  const data={
    'openai/my-model':{...fixture['sample-2026-new-model'],input_cost_per_token:2e-6},
    'my-model':{...fixture['sample-2026-new-model'],input_cost_per_token:3e-6},
    'model-no-cache':{litellm_provider:'openai',input_cost_per_token:1e-6,output_cost_per_token:3e-6},
    'model-fake':{...fixture['sample-2026-new-model'],litellm_provider:'untrusted'},
    'other':fixture['sample-2026-new-model'],
  };
  const rows=parseCommunityCostMap(data,'2026-11-18');
  assert.deepEqual(rows.map(x=>x.model),['other']);
});
test('local refresh caches vetted prices, honors offline and 24h cadence, and never sends model IDs',async()=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'aiuh-prices-'));
  let requests=0;
  const now=()=>new Date('2026-11-18T09:00:00.000Z');
  const service=createModelPricingService({
    dataDir,io:nodeFileIo,offline:()=>false,now,
    fetcher:async (url,init)=>{
      requests++;assert.equal(url,MODEL_PRICE_SOURCE);assert.equal(init.method,'GET');
      assert.equal(init.redirect,'error');
      assert.equal(JSON.stringify(init).includes('sample-2026'),false);
      return response(fixture);
    },
  });
  try{
    await service.load();
    const first=await service.refresh();
    assert.equal(first.state,'updated');assert.equal(first.entries.length,2);
    assert.equal((await service.refresh()).state,'cached');
    assert.equal(requests,1);
    const raw=await readFile(path.join(dataDir,MODEL_PRICE_CACHE_FILE),'utf8');
    assert.equal(raw.includes('test-secret'),false);
    const offline=createModelPricingService({dataDir,io:nodeFileIo,offline:()=>true,now,
      fetcher:async()=>{throw new Error('should not fetch');}});
    await offline.load();
    assert.equal((await offline.refresh(true)).state,'offline');
    assert.equal(offline.snapshot().entries.length,2);
  }finally{await rm(dataDir,{recursive:true,force:true});}
});
test('malformed cache remains untouched; failures retain previous verified prices',async()=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'aiuh-price-fails-'));
  let time=new Date('2026-11-18T09:00:00.000Z');
  try{
    const store=createModelPricingService({dataDir,io:nodeFileIo,offline:()=>false,
      now:()=>time,fetcher:async()=>response(fixture)});
    await store.refresh();const cached=store.snapshot();
    time=new Date('2026-11-20T09:00:00.000Z');
    const failure=createModelPricingService({dataDir,io:nodeFileIo,offline:()=>false,
      now:()=>time,fetcher:async()=>{throw new Error('network failure');}});
    await failure.load();
    const result=await failure.refresh();
    assert.equal(result.state,'cached');
    assert.deepEqual(result.entries,cached.entries);
    await writeFile(path.join(dataDir,MODEL_PRICE_CACHE_FILE),'{bad');
    const failClosed=createModelPricingService({dataDir,io:nodeFileIo,offline:()=>false,
      now:()=>time,fetcher:async()=>{throw new Error('should not refetch');}});
    await failClosed.load();
    assert.equal((await failClosed.refresh(true)).state,'unavailable');
    assert.equal(await readFile(path.join(dataDir,MODEL_PRICE_CACHE_FILE),'utf8'),'{bad');
  }finally{await rm(dataDir,{recursive:true,force:true});}
});
