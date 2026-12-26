import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {formatDateKey} from '../src/domain/grain.ts';
export const COUNTERS=['input_tokens','output_tokens','reasoning_tokens','cache_read_tokens','cache_write_tokens'];
const valid=n=>Number.isSafeInteger(n)&&n>=0;
const time=n=>typeof n==='number'&&Number.isFinite(n)&&n>0&&n<253402300800;
const day=(n,tz)=>formatDateKey(n*1000,tz);
const hash=s=>createHash('sha256').update(s).digest('hex');
const safeLabel=(v,fallback)=>typeof v==='string'&&/^[a-zA-Z0-9_.:/ -]{1,100}$/.test(v)?v:fallback;
export function ledgerRows(rows,sessionId,primaryAllowed){
 const groups=new Map;
 for(const r of rows){
  if(r.task===''&&!primaryAllowed)continue;
  if(typeof r.task!=='string'||typeof r.model!=='string'||!r.model.trim()||!COUNTERS.every(k=>valid(r[k]))||!time(r.first_seen)||!time(r.last_seen)||r.first_seen>r.last_seen)continue;
  const key=hash(JSON.stringify([sessionId,r.model,r.task,r.billing_provider,r.billing_mode]));
  const a=groups.get(key)||{key,model:safeLabel(r.model,'Unattributed'),task:r.task===''?'':safeLabel(r.task,'other'),first:r.first_seen,last:r.last_seen,counters:COUNTERS.map(()=>0)};
  a.first=Math.min(a.first,r.first_seen);a.last=Math.max(a.last,r.last_seen);a.counters=a.counters.map((v,i)=>v+r[COUNTERS[i]]);groups.set(key,a);
 }
 return [...groups.values()].filter(r=>r.counters.every(valid));
}
export function counterChange(prev,row,observedAt,tz='Asia/Kolkata',lastCapture=null){
 // A genuinely new key whose first source activity postdates the prior complete
 // capture is new usage, not a historical baseline. Reappearing/reset keys
 // never get this treatment because their earlier history is ambiguous.
 if(!prev&&lastCapture!==null&&row.first>lastCapture/1000&&row.first<=observedAt/1000&&row.counters.some(v=>v>0)){
  const date=row.last<=observedAt/1000+1&&day(row.first,tz)===day(row.last,tz)?day(row.last,tz):null;
  return {kind:'increase',delta:[...row.counters],day:date};
 }
 if(!prev||!prev.active)return {kind:'baseline',delta:null,day:null};
 if(row.first!==prev.first||row.last<prev.last||row.counters.some((v,i)=>v<prev.counters[i]))return {kind:'reset',delta:null,day:null};
 const delta=row.counters.map((v,i)=>v-prev.counters[i]);
 if(delta.every(v=>v===0))return {kind:'unchanged',delta:null,day:null};
 const lower=Math.max(prev.last,prev.observedAt/1000);
 const upper=row.last;
 const date=prev.active!==2&&upper>=lower&&upper<=observedAt/1000+1&&day(lower,tz)===day(upper,tz)?day(upper,tz):null;
 return {kind:'increase',delta,day:date};
}
export function updateLedger(file,rows,observedAt=Date.now(),tz='Asia/Kolkata',coverage={}){
 const db=new DatabaseSync(file);
 try{
  db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS counter_state(key TEXT PRIMARY KEY,model TEXT NOT NULL,task TEXT NOT NULL,first REAL NOT NULL,last REAL NOT NULL,counters TEXT NOT NULL,observed_at INTEGER NOT NULL,active INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS observations(id INTEGER PRIMARY KEY,key TEXT NOT NULL,model TEXT NOT NULL,task TEXT NOT NULL,kind TEXT NOT NULL,observed_at INTEGER NOT NULL,interval_start INTEGER,source_last REAL NOT NULL,day TEXT,delta TEXT); BEGIN IMMEDIATE");
  const existing=new Map(db.prepare('SELECT * FROM counter_state').all().map(x=>[x.key,{...x,observedAt:x.observed_at,counters:JSON.parse(x.counters)}]));
  if([...existing.values()].some(x=>x.observedAt>observedAt))throw Error('Ledger clock moved backwards');
  db.exec('CREATE TABLE IF NOT EXISTS capture_watermark(id INTEGER PRIMARY KEY CHECK(id=1),last_attempt INTEGER NOT NULL,last_complete INTEGER)');
  const watermark=db.prepare('SELECT last_attempt,last_complete FROM capture_watermark WHERE id=1').get();
  if(watermark&&watermark.last_attempt>observedAt)throw Error('Ledger clock moved backwards');
  const complete=coverage?.complete===true;
  const lastCapture=complete?(watermark?.last_complete??null):null;
  const seen=new Set;let baseline=0,increases=0,resets=0,ambiguous=0,unchanged=0;
  const upsert=db.prepare('INSERT INTO counter_state VALUES (?,?,?,?,?,?,?,1) ON CONFLICT(key) DO UPDATE SET model=excluded.model,task=excluded.task,first=excluded.first,last=excluded.last,counters=excluded.counters,observed_at=excluded.observed_at,active=1');
  const insert=db.prepare('INSERT INTO observations(key,model,task,kind,observed_at,interval_start,source_last,day,delta) VALUES (?,?,?,?,?,?,?,?,?)');
  for(const r of rows){
   if(seen.has(r.key))throw Error('Duplicate ledger key');
   if(!r.counters.every(valid))throw Error('Invalid counter');
   seen.add(r.key);const p=existing.get(r.key);const change=counterChange(p,r,observedAt,tz,lastCapture);
   if(change.kind==='baseline')baseline++;
   if(change.kind==='reset')resets++;
   if(change.kind==='unchanged')unchanged++;
   if(change.kind==='increase'){increases++;if(!change.day)ambiguous++;}
   if(change.kind!=='unchanged')insert.run(r.key,r.model,r.task,change.kind,observedAt,p?.observedAt??lastCapture,r.last,change.day,change.delta===null?null:JSON.stringify(change.delta));
   upsert.run(r.key,r.model,r.task,r.first,r.last,JSON.stringify(r.counters),observedAt);
  }
  const inactive=db.prepare('UPDATE counter_state SET active=? WHERE key=?');
  let missing=0;
  for(const [k,p] of existing)if(p.active&&!seen.has(k)){inactive.run(complete?0:2,k);missing++;}
  db.prepare('INSERT INTO capture_watermark(id,last_attempt,last_complete) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET last_attempt=excluded.last_attempt,last_complete=COALESCE(excluded.last_complete,capture_watermark.last_complete)').run(observedAt,complete?observedAt:null);
  const today=day(observedAt/1000,tz);
  const totals={primary:0,auxiliary:0,unallocatedPrimary:0,unallocatedAuxiliary:0};
  for(const o of db.prepare("SELECT task,day,delta FROM observations WHERE kind='increase' AND (day=? OR (day IS NULL AND observed_at>=?))").all(today,observedAt-86400000)){
   const n=JSON.parse(o.delta).reduce((a,v)=>a+v,0);
   const key=o.day===today?(o.task?'auxiliary':'primary'):(o.task?'unallocatedAuxiliary':'unallocatedPrimary');totals[key]+=n;
  }
  const auxiliary=Object.create(null);
  for(const r of rows)if(r.task){const a=auxiliary[r.task]??={rows:0,tokens:0};a.rows++;a.tokens+=r.counters.reduce((n,v)=>n+v,0);}
  db.exec('COMMIT');
  return {baseline,increases,resets,ambiguous,unchanged,missing,complete,today,totals,auxiliary,observedAt:new Date(observedAt).toISOString()};
 }catch(e){try{db.exec('ROLLBACK')}catch{}throw e;}finally{db.close();}
}
