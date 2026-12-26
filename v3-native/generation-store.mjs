/** Synthetic M6 prototype. Caller supplies an isolated SQLite connection and
 * already-redacted DTO. No paths, process spawning, network, or live collectors.
 * Publication is one transaction; every page request carries a generation pin.
 */
import {createHash} from 'node:crypto';
import {validateCustomRange,MAX_CUSTOM_RANGE_DAYS} from '../src/desktop/shared/ranges.ts';
export const PAGE_BYTES=256*1024;
export const PAGE_ROWS=200;
const TOTAL_BYTES=32*1024*1024, MAX_PAGES=4096, MAX_SECTIONS=128;
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const stamp=s=>typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString()===s;
const bytes=s=>Buffer.byteLength(s,'utf8');
const hash=s=>createHash('sha256').update(s,'utf8').digest('hex');
const validKey=s=>typeof s==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(s)&&!['constructor','prototype'].includes(s);
const encode=value=>{const text=JSON.stringify(value);if(typeof text!=='string')throw Error('Nonserializable DTO');return text;};
const required=['localUsage','providerUsage','providerState','billing','collection','metadata'];
const rangeOk=r=>{if(!plain(r)||typeof r.from!=='string'||typeof r.to!=='string')return false;const v=validateCustomRange(r.from,r.to);return v.ok&&v.days<=MAX_CUSTOM_RANGE_DAYS&&v.range.from===r.from&&v.range.to===r.to;};
function split(dto){
 if(!plain(dto)||!required.every(k=>Object.hasOwn(dto,k))||!plain(dto.localUsage)||!plain(dto.metadata)||
    !stamp(dto.metadata.generatedAt)||!rangeOk(dto.metadata.range))throw Error('Invalid snapshot envelope');
 const sections=[];
 let total=0,pages=0;
 function add(name,value){
  if(sections.length>=MAX_SECTIONS)throw Error('Too many sections');
  const entries=[];
  function page(text,count){
   const size=bytes(text);total+=size;pages++;
   if(size>PAGE_BYTES||total>TOTAL_BYTES||pages>MAX_PAGES)throw Error('Snapshot exceeds publication bounds');
   entries.push({text,count,size,digest:hash(text)});
  }
  if(Array.isArray(value)){
   let batch=[],n=2;
   for(const row of value){
    const s=encode(row),size=bytes(s);
    if(size+2>PAGE_BYTES)throw Error('Oversized row');
    if(batch.length&&(batch.length>=PAGE_ROWS||n+size+1>PAGE_BYTES)){page('['+batch.join(',')+']',batch.length);batch=[];n=2;}
    n+=size+(batch.length?1:0);batch.push(s);
   }
   if(batch.length||!entries.length)page('['+batch.join(',')+']',batch.length);
  }else page(encode(value),1);
  sections.push({name,kind:Array.isArray(value)?'array':'value',count:Array.isArray(value)?value.length:1,pages:entries});
 }
 for(const k of Object.keys(dto).sort()){
  if(!validKey(k))throw Error('Invalid section key');
  // Split every immediate object member, including large performance/usage lanes.
  const value=dto[k];
  if(plain(value)&&k!=='metadata'){
   const keys=Object.keys(value).sort();
   if(!keys.length)add(k,value);
   for(const member of keys){if(!validKey(member))throw Error('Invalid section key');add(k+'.'+member,value[member]);}
  }else add(k,value);
 }
 return sections;
}
export function openGenerationStore(db){
 db.exec('PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS m6_head(id INTEGER PRIMARY KEY CHECK(id=1),generation INTEGER NOT NULL,generated_at TEXT NOT NULL,range_json TEXT NOT NULL,manifest_json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS m6_page(generation INTEGER NOT NULL,section TEXT NOT NULL,page INTEGER NOT NULL,payload TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(generation,section,page))');
 const head=()=>{const r=db.prepare('SELECT generation,generated_at,range_json,manifest_json FROM m6_head WHERE id=1').get();return r?{generation:r.generation,generatedAt:r.generated_at,range:JSON.parse(r.range_json),sections:JSON.parse(r.manifest_json)}:null;};
 db.exec(`CREATE TABLE IF NOT EXISTS m6_intent (
   id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, base INTEGER NOT NULL,
   range_json TEXT NOT NULL, committed_generation INTEGER,
   resolved INTEGER NOT NULL CHECK(resolved IN (0,1)))`);
 const intent=()=>db.prepare('SELECT token,base,range_json,committed_generation,resolved FROM m6_intent WHERE id=1').get();
 const rangeText=r=>encode({from:r.from,to:r.to});
 const tx=body=>{
  db.exec('BEGIN IMMEDIATE');
  try {const result=body();db.exec('COMMIT');return result;}
  catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}
 };
 function beginIntent(base,range,token){
  if(!Number.isSafeInteger(base)||base<0||base===Number.MAX_SAFE_INTEGER||!rangeOk(range)||
     typeof token!=='string'||!/^[a-f0-9-]{36}$/.test(token))throw Error('Invalid intent');
  return tx(()=>{
   if(intent()?.resolved===0)return false;
   const h=head();
   if((h?.generation??0)!==base || (h&&rangeText(h.range)!==rangeText(range)))return false;
   db.prepare(`INSERT INTO m6_intent VALUES (1,?,?,?,NULL,0)
     ON CONFLICT(id) DO UPDATE SET token=excluded.token,base=excluded.base,range_json=excluded.range_json,committed_generation=NULL,resolved=0`)
    .run(token,base,rangeText(range));
   return true;
  });
 }
 // Only the single native owner may request recovery, after the corresponding
 // worker/pipe has drained. A receipt and head are committed in one transaction.
 function resolveIntent(base,range,token){
  if(!rangeOk(range))throw Error('Invalid intent range');
  return tx(()=>{
   const p=intent(),h=head();
   const scope=rangeText(range);
   // Shutdown can stop the next child after the host journal's fsync but
   // before beginIntent. The prior resolved receipt and its exact head prove
   // that no intent began for this base. Only host recovery may use that proof.
   if(token===undefined&&base>0&&p?.resolved===1&&p.base===base-1&&
      p.committed_generation===base&&p.range_json===scope&&h?.generation===base&&rangeText(h.range)===scope)
    return {status:'not-published',generation:base};
   if(!p||p.base!==base||p.range_json!==scope||(token!==undefined&&p.token!==token))return {status:'indeterminate'};
   let result;
   if (p.committed_generation===base+1&&h?.generation===base+1&&rangeText(h.range)===p.range_json){
    result={status:'published',generation:h.generation,generatedAt:h.generatedAt};
   }else if(p.committed_generation===null&&(h?.generation??0)===base&&(!h||rangeText(h.range)===p.range_json)){
    result={status:'not-published',generation:base};
   }else return {status:'indeterminate'};
   db.prepare('UPDATE m6_intent SET resolved=1 WHERE id=1 AND token=?').run(p.token);
   return result;
  });
 }
 function publish(expected,dto,token){
  if(!Number.isSafeInteger(expected)||expected<0||expected===Number.MAX_SAFE_INTEGER)throw Error('Invalid generation pin');
  const sections=split(dto);
  const manifest=sections.map(s=>({name:s.name,kind:s.kind,count:s.count,pageCount:s.pages.length}));
  db.exec('BEGIN IMMEDIATE');
  try{
   const previous=head();
   if((previous?.generation??0)!==expected)throw Error('Generation conflict');
   const pending=intent();
   if(token===undefined ? pending?.resolved===0 : (!pending||pending.resolved!==0||pending.committed_generation!==null||
     pending.token!==token||pending.base!==expected||pending.range_json!==rangeText(dto.metadata.range)))throw Error('Publication intent conflict');
   if(previous&&dto.metadata.generatedAt<previous.generatedAt)throw Error('Older capture refused');
   const generation=expected+1;
   const insert=db.prepare('INSERT INTO m6_page VALUES (?,?,?,?,?)');
   for(const s of sections)for(const [i,p] of s.pages.entries())insert.run(generation,s.name,i,p.text,p.digest);
   db.prepare('INSERT INTO m6_head VALUES (1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,generated_at=excluded.generated_at,range_json=excluded.range_json,manifest_json=excluded.manifest_json').run(generation,dto.metadata.generatedAt,encode(dto.metadata.range),encode(manifest));
   db.prepare('DELETE FROM m6_page WHERE generation<>?').run(generation);
   if(token!==undefined)db.prepare('UPDATE m6_intent SET committed_generation=? WHERE id=1 AND token=?').run(generation,token);
   db.exec('COMMIT');return {generation,generatedAt:dto.metadata.generatedAt,range:structuredClone(dto.metadata.range),sections:manifest};
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 function readPage(generation,section,page){
  if(!Number.isSafeInteger(generation)||generation<1||typeof section!=='string'||section.length>129||!Number.isSafeInteger(page)||page<0)throw Error('Invalid page request');
  db.exec('BEGIN');
  try{
   const h=head();if(h?.generation!==generation)throw Error('Stale generation; restart read');
   const s=h.sections.find(x=>x.name===section);
   if(!s||page>=s.pageCount)throw Error('Unknown page');
   const row=db.prepare('SELECT payload,digest FROM m6_page WHERE generation=? AND section=? AND page=?').get(generation,section,page);
   if(!row||bytes(row.payload)>PAGE_BYTES||hash(row.payload)!==row.digest)throw Error('Page integrity failure');
   const value=JSON.parse(row.payload);
   if(s.kind==='array'&&(!Array.isArray(value)||value.length>PAGE_ROWS))throw Error('Page shape failure');
   db.exec('COMMIT');return {generation,section,page,value};
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 return {head,publish,readPage,beginIntent,resolveIntent};
}