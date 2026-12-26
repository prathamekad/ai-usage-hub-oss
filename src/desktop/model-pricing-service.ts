/**
 * M5.3 — best-effort model rate updates without account access or API charges.
 * Fetches a single pinned, public HTTPS cost-map URL. Nothing about the user's
 * models, tokens, sessions, prompts or account is sent in the request.
 * The downloaded JSON is treated as untrusted data, not code.
 */
import path from 'node:path';
import {writeFileAtomic} from './atomic-file.ts';
import type {FileIo} from './atomic-file.ts';
import type {ExternalModelRate} from '../metrics/api-equivalent-cost.ts';

export const MODEL_PRICE_CACHE_FILE='community-model-prices-v1.json';
export const MODEL_PRICE_SOURCE='https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export const MODEL_PRICE_LABEL='LiteLLM community model cost map';
const MAX_BYTES=16*1024*1024;
const MAX_CACHE_BYTES=16*1024*1024;
const REFRESH_MS=24*60*60*1000;
const RETRY_MS=60*60*1000;
const validNum=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=0.001;
const rec=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const rate=(source:Record<string,unknown>,key:string,variants:readonly string[])=>{
  const value=source[key];if(!validNum(value))return undefined;
  const values=[value,...variants.map(k=>source[k]).filter(validNum)];
  const min=Math.min(...values)*1_000_000, max=Math.max(...values)*1_000_000;
  return {min,max};
};
const supported=new Set(['openai','anthropic','xai','deepseek','mistral','gemini','google','vertex_ai','z_ai','together_ai','groq']);
const modelName=(key:string,provider:string):string|undefined=>{
  const segments=key.split('/');
  const value=segments.length===2 && segments[0]===provider?segments[1]:segments.length===1?segments[0]:undefined;
  if(!value||! /^[a-z0-9][a-z0-9._:+-]{1,99}$/.test(value))return undefined;
  return value;
};
const equal=(a:ExternalModelRate,b:ExternalModelRate)=>
  JSON.stringify([a.input,a.cacheRead,a.cacheWrite,a.output])===
  JSON.stringify([b.input,b.cacheRead,b.cacheWrite,b.output]);

export const parseCommunityCostMap=(json:unknown,date:string):readonly ExternalModelRate[]=>{
  if(!rec(json)||!/^[12]\d{3}-\d\d-\d\d$/.test(date))throw new Error('model pricing update unavailable');
  const result=new Map<string,ExternalModelRate>();
  const ambiguous=new Set<string>();
  let seen=0;
  for(const [key,item] of Object.entries(json)){
    if(++seen>60_000)throw new Error('model pricing update unavailable');
    if(!rec(item)||typeof item['litellm_provider']!=='string'||
      !supported.has(item['litellm_provider']))continue;
    const model=modelName(key,item['litellm_provider']);if(!model)continue;
    // Plain text token rates only. Entries with non-token or non-standard cost
    // units are omitted; dollar amounts are never inferred from a provider name.
    if(item['mode']!==undefined && item['mode']!=='chat')continue;
    const input=rate(item,'input_cost_per_token',
      ['input_cost_per_token_above_200k_tokens','input_cost_per_token_above_272k_tokens']);
    const output=rate(item,'output_cost_per_token',
      ['output_cost_per_token_above_200k_tokens','output_cost_per_token_above_272k_tokens']);
    const cacheRead=rate(item,'cache_read_input_token_cost',
      ['cache_read_input_token_cost_above_200k_tokens','cache_read_input_token_cost_above_272k_tokens']);
    const cacheWrite=rate(item,'cache_creation_input_token_cost',
      ['cache_creation_input_token_cost_above_200k_tokens','cache_creation_input_token_cost_above_272k_tokens',
       'cache_creation_input_token_cost_above_1hr','cache_creation_input_token_cost_above_12hr']);
    if(!input||!output||!cacheRead)continue;
    const candidate:ExternalModelRate={
      model,input,output,cacheRead,...(cacheWrite?{cacheWrite}:{}),
      source:MODEL_PRICE_LABEL,verifiedAt:date,
    };
    if(ambiguous.has(model))continue;
    const old=result.get(model);
    if(old&&!equal(old,candidate)){result.delete(model);ambiguous.add(model);}
    else result.set(model,candidate);
  }
  if(result.size===0||result.size>20_000)throw new Error('model pricing update unavailable');
  return [...result.values()];
};

export interface ModelPricingSnapshot {
  readonly entries:readonly ExternalModelRate[];
  readonly source:string;
  readonly checkedAt?:string;
  readonly state:'cached'|'updated'|'unavailable'|'offline';
}
const parseCache=(text:string):{entries:readonly ExternalModelRate[];checkedAt:string}|undefined=>{
  if(Buffer.byteLength(text,'utf8')>MAX_CACHE_BYTES)return undefined;
  try{
    const data:unknown=JSON.parse(text);
    if(!rec(data)||data['version']!==1||typeof data['checkedAt']!=='string'||
      !Number.isFinite(Date.parse(data['checkedAt']))||
      !Array.isArray(data['entries'])||data['entries'].length>20_000)return undefined;
    // Reject mutated price snapshots. Rebuild exact known schema via validation.
    const entries:ExternalModelRate[]=[];
    for(const x of data['entries']){
      if(!rec(x)||typeof x['model']!=='string'||typeof x['verifiedAt']!=='string'||
        x['source']!==MODEL_PRICE_LABEL||!rec(x['input'])||!rec(x['output'])||!rec(x['cacheRead']))return undefined;
      const bounded=(r:Record<string,unknown>)=>
        validNum(r['min'] as number)&&validNum(r['max'] as number)&&
        (r['min'] as number)<=(r['max'] as number);
      // Cache units are USD per million; separate from feed's per-token units.
      const unit=(r:Record<string,unknown>)=>typeof r['min']==='number'&&
        typeof r['max']==='number'&&Number.isFinite(r['min'])&&Number.isFinite(r['max'])&&
        r['min']>=0&&r['max']>=r['min']&&r['max']<=1000;
      if(!unit(x['input'])||!unit(x['output'])||!unit(x['cacheRead'])||
        (x['cacheWrite']!==undefined&&(!rec(x['cacheWrite'])||!unit(x['cacheWrite'])))||
        !/^[a-z0-9][a-z0-9._:+-]{1,99}$/.test(x['model'])||
        !/^20\d\d-\d\d-\d\d$/.test(x['verifiedAt']))return undefined;
      entries.push(x as unknown as ExternalModelRate);
    }
    return {entries,checkedAt:data['checkedAt']};
  }catch{return undefined;}
};

export const createModelPricingService=(opts:{
  dataDir:string;io:FileIo;
  offline:()=>boolean;
  fetcher?:(url:string,init:RequestInit)=>Promise<Response>;
  now?:()=>Date;
})=>{
  const file=path.join(opts.dataDir,MODEL_PRICE_CACHE_FILE);
  let cache:{entries:readonly ExternalModelRate[];checkedAt:string}|undefined;
  let blocked=false, loaded=false,lastAttempt=0;
  let pending:Promise<ModelPricingSnapshot>|undefined;
  const now=()=>opts.now?.()??new Date();
  const status=(state:ModelPricingSnapshot['state']):ModelPricingSnapshot=>({
    entries:cache?.entries??[],source:MODEL_PRICE_LABEL,
    ...(cache===undefined?{}:{checkedAt:cache.checkedAt}),state,
  });
  return {
    async load(){
      if(loaded)return;
      loaded=true;
      let raw:string|undefined;
      try{raw=await opts.io.readText(file);}catch{blocked=true;return;}
      if(raw!==undefined){
        const parsed=parseCache(raw);
        if(parsed)cache=parsed;else blocked=true;
      }
    },
    snapshot:()=>status(opts.offline()?'offline':cache?'cached':'unavailable'),
    async refresh(force=false):Promise<ModelPricingSnapshot>{
      if(pending)return pending;
      pending=(async()=>{
        if(!loaded)await this.load();
        if(opts.offline())return status('offline');
        if(blocked)return status('unavailable');
        const instant=now(), time=instant.getTime();
        if(!force&&cache&&time-Date.parse(cache.checkedAt)<REFRESH_MS)return status('cached');
        if(time-lastAttempt<RETRY_MS)return status(cache?'cached':'unavailable');
        lastAttempt=time;
        try{
          const response=await (opts.fetcher??fetch)(MODEL_PRICE_SOURCE,{
            method:'GET',redirect:'error',cache:'no-store',
            signal:AbortSignal.timeout(12_000),
            headers:{Accept:'application/json'},
          });
          if(!response.ok||!response.body)throw new Error('bad response');
          const sizeHeader=response.headers.get('content-length');
          if(sizeHeader&&Number(sizeHeader)>MAX_BYTES)throw new Error('large payload');
          const reader=response.body.getReader();
          const parts:Uint8Array[]=[];let total=0;
          try{
            while(true){
              const next=await reader.read();if(next.done)break;
              total+=next.value.byteLength;
              if(total>MAX_BYTES)throw new Error('large payload');
              parts.push(next.value);
            }
          }finally{await reader.cancel().catch(()=>undefined);}
          const all=new Uint8Array(total);let offset=0;
          for(const part of parts){all.set(part,offset);offset+=part.length;}
          const payload:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(all));
          const date=instant.toISOString().slice(0,10);
          const entries=parseCommunityCostMap(payload,date);
          const updated={entries,checkedAt:instant.toISOString()};
          const serialized=JSON.stringify({version:1,...updated});
          if(!parseCache(serialized))throw new Error('non-reloadable pricing snapshot');
          if(opts.offline())return status('offline');
          await writeFileAtomic(opts.io,file,serialized);
          cache=updated;
          return status('updated');
        }catch{return status(cache?'cached':'unavailable');}
      })();
      try{return await pending;}finally{pending=undefined;}
    },
  };
};
