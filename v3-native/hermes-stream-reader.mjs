import fs from 'node:fs';
import path from 'node:path';
const nonneg=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=1e10;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
export function validateStreamSample(r,now=Date.now()){
 if(!r||r.version!==1||typeof r.model!=='string'||!/^[a-zA-Z0-9_.:/ -]{1,100}$/.test(r.model)||!Number.isSafeInteger(r.completed_at_ms)||r.completed_at_ms<=0||r.completed_at_ms>now+1000||!nonneg(r.request_ms)||!count(r.text_delta_count))return null;
 const first=nonneg(r.first_text_ms)&&r.first_text_ms<=r.request_ms?r.first_text_ms:null;
 const span=nonneg(r.output_span_ms)&&r.output_span_ms<=r.request_ms?r.output_span_ms:null;
 const output=count(r.output_tokens)?r.output_tokens:null;
 const reasoning=count(r.reasoning_tokens)&&output!==null&&r.reasoning_tokens<=output?r.reasoning_tokens:null;
 const visible=reasoning!==null?output-reasoning:null;
 const tps=nonneg(r.text_delivery_tps)&&first!==null&&span!==null&&span>=50&&first+span<=r.request_ms+0.01&&r.text_delta_count>=2&&visible>=2&&Math.abs(r.text_delivery_tps-visible*1000/span)<=Math.max(.01,r.text_delivery_tps*.001)?r.text_delivery_tps:null;
 return {model:r.model,completedAt:new Date(r.completed_at_ms).toISOString(),kind:'client_text_stream',tps,ttftMs:first,e2eMs:r.request_ms,contextPct:null,reasoningMs:null,promptTokens:count(r.prompt_tokens)?r.prompt_tokens:null,outputTokens:output,reasoningTokens:reasoning};
}
// Reject non-local, aliased and device paths before any content open. Native
// realpath also checks ancestor aliases without needing grants for ancestors.
function samePath(a,b){
 const driveCase=p=>process.platform==='win32'?p.replace(/^[a-z]:/i,m=>m.toUpperCase()):p;
 return driveCase(a)===driveCase(b);
}
export function checkedPath(p,kind,maxBytes){
 if(typeof p!=='string'||!path.isAbsolute(p)||p.includes('\0')||
    (process.platform==='win32'&&(!/^[a-z]:[\\/]/i.test(p)||/[. ](?=[\\/]|$)/.test(p.slice(2))||p.slice(2).includes(':')||
      p.slice(3).split(/[\\/]/).some(s=>/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:[ .]|$)/i.test(s)))))throw new Error('Invalid fixture path');
 const abs=path.resolve(p);
 const stat=fs.lstatSync(abs,{bigint:true});
 if(stat.isSymbolicLink()||!(kind==='directory'?stat.isDirectory():stat.isFile()&&stat.nlink===1n&&stat.size<=BigInt(maxBytes))||
    !samePath(fs.realpathSync.native(abs),abs))throw new Error('Invalid fixture object');
 return {abs,stat};
}

const maxSampleBytes=4096;
const maxEntries=8192;
const utf8=new TextDecoder('utf-8',{fatal:true});
export function readFixtureFile(p,maxBytes){
 const {abs,stat}=checkedPath(p,'file',maxBytes);
 const fd=fs.openSync(abs,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
 try{
  const opened=fs.fstatSync(fd,{bigint:true});
  const matches=s=>s.isFile()&&s.nlink===1n&&s.dev===stat.dev&&s.ino===stat.ino&&s.size===stat.size&&s.mtimeNs===stat.mtimeNs&&s.ctimeNs===stat.ctimeNs;
  if(!matches(opened))throw new Error('Fixture changed');
  const buf=Buffer.alloc(Number(stat.size)+1);
  let used=0;
  while(used<buf.length){
   const n=fs.readSync(fd,buf,used,buf.length-used,used);
   if(n===0)break;
   used+=n;
  }
  if(BigInt(used)!==stat.size||!matches(fs.fstatSync(fd,{bigint:true})))throw new Error('Fixture changed');
  return buf.subarray(0,used);
 }finally{fs.closeSync(fd);}
}

export function readStreamSamples(dir,{now=Date.now()}={}){
 const rows=[];
 try{
  const {abs}=checkedPath(dir,'directory');
  const entries=fs.opendirSync(abs);
  try{
   let count=0;
   for(let e;(e=entries.readSync())!==null;){
    if(++count>maxEntries)return [];
    if(!e.isFile()||!uuid.test(e.name))continue;
    try{
     const bytes=readFixtureFile(path.join(abs,e.name),maxSampleBytes);
     const row=validateStreamSample(JSON.parse(utf8.decode(bytes)),now);
     if(!row)continue;
     rows.push(row);
     rows.sort((a,b)=>b.completedAt.localeCompare(a.completedAt));
     if(rows.length>8)rows.pop();
    }catch{}
   }
  }finally{entries.closeSync();}
 }catch{return [];}
 return rows;
}
