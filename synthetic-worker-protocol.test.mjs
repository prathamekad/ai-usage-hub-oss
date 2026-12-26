import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPipeline, plantHermesSessions, AUTH_MARKER, SETTINGS_FILE} from './v3-native/synthetic-pipeline.mjs';
import {Readable} from 'node:stream';
import {dispatch, readRequest, encodeReply, REQUEST_BYTES, REPLY_BYTES} from './v3-native/synthetic-worker.mjs';

const range={from:'2026-12-06',to:'2026-12-06'};
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'hub-protocol-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  writeFileSync(join(home,AUTH_MARKER), JSON.stringify({version:1,purpose:'authorized-synthetic-home'}));
  plantHermesSessions(home,[{id:'synthetic-runtime',started_at:Date.parse('2026-12-06T01:00:00Z')/1000,input:10,output:4}]);
  const reopen=()=>createPipeline(home,{range,now:()=>new Date('2026-12-07T01:00:00.000Z')});
  return Object.assign(reopen(),{reopen,home});
}
test('approved request publishes and reads the exact originally requested generation and range', async t=>{
  const p=fixture(t);
  assert.deepEqual(await dispatch(p,range,{op:'snapshot-head',...range}),{status:'empty'});
  const ack=await dispatch(p,range,{op:'refresh',...range,expected:0,trigger:'manual'});
  assert.equal(ack.status,'published'); assert.equal(ack.generation,1);
  const {head}=await dispatch(p,range,{op:'snapshot-head',...range});
  assert.equal(head.generation,1); assert.deepEqual(head.range,range);
  const request={op:'snapshot-page',...range,generation:1,section:'metadata',page:0};
  assert.deepEqual((await dispatch(p,range,request)).page.value.range,range);
  assert.equal((await dispatch(p,range,{...request,generation:2})).status,'refused');
  assert.equal((await dispatch(p,range,{...request,from:'2026-12-05'})).status,'refused');
  assert.equal((await dispatch(p,range,{...request,page:100})).status,'refused');
  assert.equal((await dispatch(p,range,{op:'refresh',...range,expected:0,trigger:'manual'})).status,'refused');
  assert.equal(p.generationHead().generation,1);
});
test('strict schema and withheld credentials do not execute any worker operation',async t=>{
  const p=fixture(t);
  for(const input of [null,[],{op:'settings-get',input:{}},{op:'credential-status',accountId:'00000000-0000-4000-8000-000000000001'},
    {op:'snapshot-head',from:'2026-12-99',to:'2026-12-99'},{op:'snapshot-head',...range,mode:'unknown'},
    {op:'refresh',...range,expected:0,trigger:'delay',holdMs:10000},
    {op:'account-create',provider:'openai',alias:'fixture',secret:'synthetic-not-a-credential'}]){
    assert.deepEqual(await dispatch(p,range,input),{status:'refused'});
  }
  assert.equal(p.generationHead(),null);
  await p.accounts.load(); assert.deepEqual(p.accounts.list(),[]);
});
test('an interrupted refresh requires durable recovery before another publication',async t=>{
  const p=fixture(t);
  const r={op:'refresh',...range,expected:0,trigger:'manual'};
  const recover={op:'refresh-recover',...range,expected:0};
  const lostBefore={...p,request:async()=>{throw Error('worker ended before commit');}};
  assert.deepEqual(await dispatch(lostBefore,range,r),{status:'indeterminate'});
  assert.deepEqual(await dispatch(p.reopen(),range,r),{status:'indeterminate'});
  assert.deepEqual(await dispatch(p.reopen(),range,recover),{status:'not-published',generation:0});
  const lostAfter={...p,request:async(...args)=>{await p.request(...args);throw Error('worker ended after commit');}};
  assert.deepEqual(await dispatch(lostAfter,range,r),{status:'indeterminate'});
  assert.deepEqual(await dispatch(p.reopen(),range,recover),{status:'published',generation:1,generatedAt:'2026-12-07T01:00:00.000Z'});
  assert.equal((await dispatch(p.reopen(),range,r)).status,'refused');
});

test('host recovery can prove cancellation before the next worker intent without replaying a write',async t=>{
  const p=fixture(t);
  const refreshing=base=>({op:'refresh',...range,expected:base,trigger:'manual'});
  const recover=base=>({op:'refresh-recover',...range,expected:base});
  const completed=await dispatch(p,range,refreshing(0));
  assert.equal(completed.status,'published');
  const before=await dispatch(p,range,{op:'snapshot-head',...range});
  // The host journal exists for base 1, but the child was killed before beginIntent.
  assert.deepEqual(await dispatch(p.reopen(),range,recover(1)),{status:'not-published',generation:1});
  assert.deepEqual(await dispatch(p.reopen(),range,{op:'snapshot-head',...range}),before);
  assert.deepEqual(await dispatch(p.reopen(),range,recover(2)),{status:'indeterminate'});
  assert.deepEqual(await dispatch(p.reopen(),range,recover(0)),completed);
});

test('bounded worker frames reject excess, invalid UTF-8 and truncation',async()=>{
  const text=Buffer.from('{"op":"settings-get"}');
  assert.deepEqual(await readRequest(Readable.from([text.subarray(0,3),text.subarray(3)])),{op:'settings-get'});
  for(const bad of [text.subarray(0,text.length-1),Buffer.from([0xff]),Buffer.alloc(REQUEST_BYTES+1,32),Buffer.concat([text,text])]){
    await assert.rejects(readRequest(Readable.from([bad])));
  }
  assert.throws(()=>encodeReply({payload:'x'.repeat(REPLY_BYTES)}),/Response refused/);
});

test('persisted disabled cadence survives a fresh pipeline',async t=>{
  const p=fixture(t);
  assert.equal((await dispatch(p,range,{op:'settings-get'})).settings.refreshIntervalMinutes,5);
  assert.equal((await dispatch(p,range,{op:'settings-set',minutes:10,background:false})).status,'refused');
  const saved=await dispatch(p,range,{op:'settings-set',minutes:15,background:false});
  assert.deepEqual(saved.settings,{version:1,refreshIntervalMinutes:15,runInBackground:false});
  const reopen=p.reopen();
  assert.deepEqual((await dispatch(reopen,range,{op:'settings-get'})).settings,saved.settings);
  assert.deepEqual(await dispatch(reopen,range,{op:'refresh',...range,expected:0,trigger:'timer'}),{status:'disabled'});
  assert.equal(reopen.generationHead(),null);
  assert.equal((await dispatch(reopen,range,{op:'refresh',...range,expected:0,trigger:'manual'})).status,'published');
});

test('foreign and oversized persisted settings are refused without echo',async t=>{
  const p=fixture(t);const file=join(p.home,SETTINGS_FILE);
  writeFileSync(file,JSON.stringify({version:1,refreshIntervalMinutes:5,runInBackground:true,extra:'fixture-do-not-echo'}));
  assert.deepEqual(await dispatch(p,range,{op:'settings-get'}),{status:'refused'});
  writeFileSync(file,Buffer.alloc(32*1024,32));
  assert.deepEqual(await dispatch(p,range,{op:'settings-get'}),{status:'refused'});
});

test('fixture account state persists without consulting an OS credential store',async t=>{
  const p=fixture(t);
  const add=await dispatch(p,range,{op:'account-create',provider:'openai',alias:'fixture account'});
  assert.equal(add.status,'ok'); assert.equal(add.account.credentialState,'unavailable');
  const id=add.account.id;
  assert.equal((await dispatch(p,range,{op:'account-set-enabled',id,enabled:false})).account.enabled,false);
  assert.equal((await dispatch(p,range,{op:'account-set-enabled',id,enabled:true})).account.enabled,true);
  assert.deepEqual((await dispatch(p,range,{op:'accounts-list'})).accounts,[add.account]);
  assert.equal((await dispatch(p,range,{op:'account-set-enabled',id:'00000000-0000-4000-8000-000000000001',enabled:false})).status,'refused');
});
