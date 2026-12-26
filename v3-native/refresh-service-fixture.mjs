import {DatabaseSync} from 'node:sqlite';
import {createInterface} from 'node:readline';
import {openGenerationStore} from './generation-store.mjs';
const db=new DatabaseSync(':memory:');
const store=openGenerationStore(db);
const dto=n=>({localUsage:{observations:[{n}],performanceEvents:[]},providerUsage:[],providerState:{},billing:[],collection:{runs:[]},metadata:{generatedAt:'2026-12-05T00:00:00.000Z',range:{from:'2026-12-05',to:'2026-12-05'}}});
try{
 for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
  try{
   if(line==='head'){console.log(store.head()?.generation??0);continue;}
   if(line==='value'){console.log(store.readPage(store.head().generation,'localUsage.observations',0).value[0].n);continue;}
   const m=/^publish ([0-9]{1,10}) ([0-9]{1,10})$/.exec(line);
   if(!m)throw Error('invalid fixture request');
   if(Number(m[2])===999)db.exec("CREATE TEMP TRIGGER fail_fixture BEFORE INSERT ON m6_page WHEN NEW.section='metadata' BEGIN SELECT RAISE(ABORT,'fixture'); END");
   try{store.publish(Number(m[1]),dto(Number(m[2])));console.log('ok');}
   finally{db.exec('DROP TRIGGER IF EXISTS temp.fail_fixture');}
  }catch{console.log('error');}
 }
}finally{db.close();}