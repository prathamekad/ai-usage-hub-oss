// Bounded single-request entrypoint for the proposed independently pinned bundle.
import {randomUUID} from 'node:crypto';

export const REQUEST_BYTES = 4096;
export const REPLY_BYTES = 272 * 1024;
const REFUSED = Object.freeze({status:'refused'});
const generation = (v, min = 1) => Number.isSafeInteger(v) && v >= min;
const exact = (value, keys) => value !== null && typeof value === 'object' &&
  Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length &&
  keys.every(k => Object.hasOwn(value, k));
const sameRange = (a,b) => a?.from === b?.from && a?.to === b?.to;
const id = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const section = v => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}(?:[.][A-Za-z][A-Za-z0-9_]{0,63})?$/.test(v) &&
  !v.split('.').some(k=>k==='constructor'||k==='prototype');
const settings = (m,b) => [5,15,30,60].includes(m) && typeof b === 'boolean';
const profile = ({id,provider,alias,enabled}) => ({id,provider,alias,enabled,credentialState:'unavailable'});

// Internal typed calls only. `range` is host-owned and is not granted by the
// request. The worker may not authorize roots, credentials or executables.
export async function dispatch(pipeline, range, r) {
  const keys = (...k) => exact(r,['op',...k]);
  const scoped = (...k) => keys('from','to',...k) && sameRange(r,range);
  try {
    switch (r?.op) {
      case 'snapshot-head': {
        if (!scoped()) return REFUSED;
        const head = pipeline.generationHead();
        if (!head) return {status:'empty'};
        return sameRange(head.range,range) ? {status:'ok',head} : REFUSED;
      }
      case 'snapshot-page': {
        if (!scoped('generation','section','page') || !generation(r.generation) ||
            !section(r.section) || !generation(r.page,0) || r.page >= 4096) return REFUSED;
        const head = pipeline.generationHead();
        if (head?.generation !== r.generation || !sameRange(head.range,range) ||
            !head.sections.some(s=>s.name===r.section && r.page < s.pageCount)) return REFUSED;
        const page = pipeline.readPage(r.generation,r.section,r.page);
        return page.generation===r.generation && page.section===r.section && page.page===r.page ? {status:'ok',page} : REFUSED;
      }
      case 'refresh': {
        if (!scoped('trigger','expected') || !generation(r.expected,0) || r.expected>=Number.MAX_SAFE_INTEGER ||
            !['manual','timer'].includes(r.trigger)) return REFUSED;
        const previous=pipeline.generationHead();
        if ((previous?.generation??0)!==r.expected || (previous && !sameRange(previous.range,range))) return REFUSED;
        // A fault in the write or its readback is not a negative acknowledgment.
        // A fresh process/readback must resolve it; never retry the write here.
        try {
          const intent=randomUUID();
          if (!pipeline.beginIntent(r.expected,range,intent)) return {status:'indeterminate'};
          const done=await pipeline.request(r.trigger,r.expected,intent);
          if (done.status==='published') {
            const resolved=pipeline.resolveIntent(r.expected,range,intent);
            return resolved.generation===done.generation&&resolved.status==='published' ? resolved : {status:'indeterminate'};
          }
          if (['disabled','cancelled'].includes(done.status)) {
            const resolved=pipeline.resolveIntent(r.expected,range,intent);
            if(resolved.status==='not-published')return {status:done.status};
          }
          return {status:'indeterminate'};
        } catch { return {status:'indeterminate'}; }
      }
      case 'refresh-recover':
        if(!scoped('expected')||!generation(r.expected,0)||r.expected>=Number.MAX_SAFE_INTEGER)return REFUSED;
        try{return pipeline.resolveIntent(r.expected,range);}catch{return {status:'indeterminate'};}
      case 'settings-get':
        return keys() ? {status:'ok',settings:pipeline.settings()} : REFUSED;
      case 'settings-set': {
        if (!keys('minutes','background') || !settings(r.minutes,r.background)) return REFUSED;
        return {status:'ok',settings:pipeline.setSettings({refreshIntervalMinutes:r.minutes,runInBackground:r.background})};
      }
      case 'accounts-list':
        if (!keys()) return REFUSED;
        await pipeline.accounts.load();
        return {status:'ok',accounts:pipeline.accounts.list().map(profile)};
      case 'account-create':
        if (!keys('provider','alias') || typeof r.alias!=='string' || r.alias.length>56) return REFUSED;
        await pipeline.accounts.load();
        return {status:'ok',account:profile(await pipeline.accounts.create({provider:r.provider,alias:r.alias}))};
      case 'account-set-enabled':
        if (!keys('id','enabled') || !id(r.id) || typeof r.enabled!=='boolean') return REFUSED;
        await pipeline.accounts.load();
        return {status:'ok',account:profile(await pipeline.accounts.setEnabled(r.id,r.enabled))};
      case 'valuation':
        return scoped() ? {status:'ok',view:await pipeline.subscriptionView()} : REFUSED;
      default: return REFUSED;
    }
  } catch { return REFUSED; }
}

// Bound raw input before retaining/parsing and reject truncated/non-UTF8 frames.
// EOF is the sole frame delimiter; the native supervisor closes stdin after
// its one request. This module does not accept input paths on that channel.
export async function readRequest(stream) {
  const chunks=[]; let n=0;
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk) || (n+=chunk.length)>REQUEST_BYTES) throw Error('Request refused');
    chunks.push(chunk);
  }
  const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,n));
  return JSON.parse(text);
}

export function encodeReply(reply) {
  const text=JSON.stringify(reply);
  if (typeof text!=='string'||Buffer.byteLength(text)>REPLY_BYTES) throw Error('Response refused');
  return text;
}

// This standalone entrypoint is staged only with the identically pinned ESM
// runtime closure. Neither paths nor the admitted range come from stdin.
// The running process is not the authority for its own launch or profile.
async function run(args) {
  if(args.length!==4||args[0]!=='--aiuh-pinned-worker-v1')throw Error('Worker invocation refused');
  const [,home,from,to]=args;
  const day=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
  if(!day(from)||!day(to)||from>to||(Date.parse(to)-Date.parse(from))/86_400_000>=1000)throw Error('Worker range refused');
  const request=await readRequest(process.stdin);
  const {createPipeline}=await import('./synthetic-pipeline.mjs');
  const range={from,to};
  const reply=encodeReply(await dispatch(createPipeline(home,{range,pinnedFixtureSeed:true}),range,request));
  // Do not call process.exit() before the response drains from the pipe.
  await new Promise((resolve,reject)=>process.stdout.write(reply,error=>error?reject(error):resolve()));
}

if(import.meta.main) run(process.argv.slice(2)).catch(()=>{process.exitCode=65;});
