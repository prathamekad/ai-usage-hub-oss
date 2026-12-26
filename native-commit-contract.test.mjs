import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import {defaultDesktopSettings} from './src/desktop/settings.ts';
import {fixtureSettingsPatch} from './src/desktop/shared/fixture-generation.ts';
import {AUTH_MARKER, createPipeline} from './v3-native/synthetic-pipeline.mjs';
import {dispatch} from './v3-native/synthetic-worker.mjs';
const entry=readFileSync(new URL('./v3-native/renderer.tsx',import.meta.url),'utf8');
const shell=readFileSync(new URL('./src/desktop/renderer/App.tsx',import.meta.url),'utf8');
test('native renderer readiness must come from the committed snapshot callback',()=>{
  assert.doesNotMatch(entry,/action:\s*['"]ui-ready['"]/);
  assert.match(entry,/onFixtureCommit=\{/);
  assert.match(shell,/useEffect\(\(\) => \{\s*if \(snapshot && !busy && !errorMsg\) onFixtureCommit\?\.\(snapshot\);/);
});

// Execute the real renderer entry without bundling the frontend or mounting
// React. The synthetic Tauri boundary adapts only the command envelope.
const {outputText}=ts.transpileModule(entry,{fileName:'renderer.tsx',compilerOptions:{
  module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,
}});
const loadBridge=(invoke,synthetic=true)=>{
  const window={__AIUH_MODE__:synthetic?'native-pinned-fixture-v1':undefined,__TAURI__:{core:{invoke}},addEventListener(){}};
  const document={documentElement:{dataset:{}},getElementById:()=>null};
  const require=(name)=>name==='../src/desktop/settings.ts'?{defaultDesktopSettings}:
    name==='../src/desktop/shared/fixture-generation.ts'?{fixtureSettingsPatch}:{};
  new Function('require','exports','window','document',outputText)(require,{},window,document);
  return window.aiUsageHub;
};

const range={from:'2026-12-01',to:'2026-12-01'};
const withWorker=(name,run)=>test(name,async()=>{
  const home=mkdtempSync(path.join(tmpdir(),'aiuh-renderer-'));
  try {
    writeFileSync(path.join(home,AUTH_MARKER),JSON.stringify({version:1,purpose:'authorized-synthetic-home'}));
    const send=(request)=>dispatch(createPipeline(home,{range}),range,request);
    const calls=[];
    const bridge=loadBridge(async (command,args)=>{
      if(command==='shell_settings') return (await send({op:'settings-get'})).settings;
      if(command==='release_identity') return {range};
      assert.equal(command,'shell_ledger');
      calls.push(args);
      const reply=await send({op:args.action,...args.input});
      assert.equal(reply.status,'ok',`worker refused ${args.action}`);
      return reply.accounts ?? reply.account ?? reply;
    });
    await run({bridge,send,calls});
  } finally {
    rmSync(home,{recursive:true,force:true});
  }
});

withWorker('native account creation and listing obey the worker metadata-only shapes',async({bridge,calls})=>{
  const profile=await bridge.createApiAccount({provider:'openai',alias:'Work organization',scopeId:'org-fixture'});
  const [row]=await bridge.listApiAccounts();
  assert.equal(row.profile.id,profile.id);
  assert.equal(row.profile.alias,'Work organization');
  assert.equal(row.profile.enabled,true);
  assert.deepEqual(row.credential,{accountId:profile.id,configured:false,source:'missing'});
  assert.deepEqual(calls,[
    {action:'account-create',input:{provider:'openai',alias:'Work organization'}},
    {action:'accounts-list',input:null},
    {action:'accounts-list',input:null},
  ]);
});

withWorker('native interval and background controls persist through worker settings',async({bridge,send,calls})=>{
  await new Promise(setImmediate); // the real entry initializes settings before mounting App
  const interval=await bridge.updateSettings({refreshIntervalMinutes:15});
  assert.equal(interval.refreshIntervalMinutes,15);
  const disabled=await bridge.updateSettings({runInBackground:false});
  assert.equal(disabled.runInBackground,false);
  await assert.rejects(bridge.updateSettings({offline:false}),/read-only/);
  await assert.rejects(bridge.updateSettings({refreshIntervalMinutes:99}),/Invalid/i);
  assert.deepEqual(calls,[
    {action:'settings-set',input:{minutes:15,background:true}},
    {action:'settings-set',input:{minutes:15,background:false}},
  ]);
  const durable=await send({op:'settings-get'});
  assert.deepEqual(durable.settings,{version:1,refreshIntervalMinutes:15,runInBackground:false});
  const readback=await bridge.getSettings();
  assert.equal(readback.refreshIntervalMinutes,15);
  assert.equal(readback.runInBackground,false);
});

withWorker('native account toggles send both booleans and observe persisted readback',async({bridge,send,calls})=>{
  const {account:{id}}=await send({op:'account-create',provider:'openai',alias:'Work organization'});
  for(const enabled of [false,true]){
    assert.equal((await bridge.setApiAccountEnabled(id,enabled)).enabled,enabled);
  }
  assert.deepEqual(calls,[
    {action:'account-set-enabled',input:{id,enabled:false}},
    {action:'accounts-list',input:null},
    {action:'account-set-enabled',input:{id,enabled:true}},
    {action:'accounts-list',input:null},
  ]);
});

test('native toggle rejects mismatched readback and never substitutes a credential mutation',async()=>{
  const id='354bcf61-f8d2-4327-8af7-4f8d8c42e69f';
  const calls=[];
  const bridge=loadBridge(async(command,args)=>{
    if(command!=='shell_ledger') return {range};
    calls.push(args);
    return [{id,provider:'openai',alias:'Work organization',enabled:false,credentialState:'unavailable'}];
  });
  await assert.rejects(bridge.setApiAccountEnabled(id,true),/state is unchanged/);
  await assert.rejects(bridge.clearApiAccountCredential(id),/Unavailable/);
  assert.deepEqual(calls,[{action:'account-set-enabled',input:{id,enabled:true}},{action:'accounts-list',input:null}]);
});

test('sealed fixture bridge never issues account IPC',async()=>{
  const bridge=loadBridge(async(command)=>{
    assert.notEqual(command,'shell_ledger');
    return {range};
  },false);
  assert.deepEqual(await bridge.listApiAccounts(),[]);
  await assert.rejects(bridge.createApiAccount({provider:'openai',alias:'Work organization'}),/Unavailable/);
  await assert.rejects(bridge.setApiAccountEnabled('fixture',true),/Unavailable/);
});

test('concurrent native renderer refresh requests share one IPC and completion',async()=>{
  let release;
  const completion=new Promise(resolve=>{release=resolve;});
  let invokes=0;
  const bridge=loadBridge(async command=>{
    if(command==='release_identity') return {range};
    if(command==='shell_settings') return {refreshIntervalMinutes:5,runInBackground:true};
    assert.equal(command,'shell_refresh'); ++invokes;
    await completion;
  });
  const a=bridge.refreshNow(),b=bridge.refreshNow();
  assert.equal(a,b);
  assert.equal(invokes,1);
  assert.equal((await bridge.getRefreshState()).status,'running');
  release();
  assert.equal((await a).status,'ok');
  assert.equal((await b).status,'ok');
});

test('sealed fixture scheduling remains read-only in the renderer',async()=>{
  const bridge=loadBridge(async command=>{
    assert.notEqual(command,'shell_ledger');
    return command==='release_identity'?{range}:{...defaultDesktopSettings({offline:true}),refreshIntervalMinutes:5,runInBackground:true};
  },false);
  await new Promise(setImmediate);
  await assert.rejects(bridge.updateSettings({refreshIntervalMinutes:15}),/read-only/);
  await assert.rejects(bridge.updateSettings({runInBackground:false}),/read-only/);
});
