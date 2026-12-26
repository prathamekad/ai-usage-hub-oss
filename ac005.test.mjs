import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {updateLedger} from './v3-native/hermes-ledger.mjs';
const t=Date.parse('2026-12-01T01:01:00Z');
const row=(n,over={})=>({key:'fixture',model:'fixture',task:'',first:t/1000-60,last:t/1000-30,counters:[n,0,0,0,0],...over});
const complete={complete:true};
const partial={complete:false};
const withDb=(name,fn)=>test(name,()=>{const d=mkdtempSync(path.join(process.cwd(),'temp','ac005-'));try{fn(path.join(d,'ledger.sqlite'));}finally{rmSync(d,{recursive:true,force:true});}});
const cap=(f,rows,offset,options)=>updateLedger(f,rows,t+offset,'Asia/Kolkata',options);
withDb('AC-005 partial missing then returning retains monotonic delta as unallocated',f=>{
 cap(f,[row(100)],0,complete);cap(f,[],1000,partial);
 const a=cap(f,[row(130,{last:(t+2000)/1000})],3000,partial);
 assert.equal(a.increases,1);assert.equal(a.totals.unallocatedPrimary,30);assert.equal(a.totals.primary,0);
 const b=cap(f,[row(130,{last:(t+2000)/1000})],4000,partial);assert.equal(b.increases,0);assert.equal(b.totals.unallocatedPrimary,30);
});
withDb('confirmed complete absence remains a baseline on return',f=>{
 cap(f,[row(100)],0,complete);cap(f,[],1000,complete);const a=cap(f,[row(130,{last:(t+2000)/1000})],3000,complete);
 assert.equal(a.baseline,1);assert.equal(a.increases,0);
});
withDb('unknown coverage defaults to preservation, not tombstone',f=>{
 cap(f,[row(100)],0,complete);cap(f,[],1000,undefined);const a=cap(f,[row(120,{last:(t+2000)/1000})],3000,undefined);
 assert.equal(a.totals.unallocatedPrimary,20);
});
withDb('reappearance with decreased counter is a reset rather than usage',f=>{
 cap(f,[row(100)],0,complete);cap(f,[],1000,partial);const a=cap(f,[row(20,{last:(t+2000)/1000})],3000,partial);
 assert.equal(a.resets,1);assert.equal(a.increases,0);
});
withDb('partial capture cannot advance full-capture watermark',f=>{
 cap(f,[row(100)],0,complete);cap(f,[row(100)],5000,partial);
 const a=cap(f,[row(100),row(10,{key:'new',first:(t+1000)/1000,last:(t+2000)/1000})],6000,complete);
 assert.equal(a.increases,1);assert.equal(a.totals.primary,10);
});
withDb('clock regression rejected even following empty partial capture',f=>{
 cap(f,[row(100)],0,complete);cap(f,[],5000,partial);
 assert.throws(()=>cap(f,[row(101)],3000,partial),/clock moved backwards/);
});