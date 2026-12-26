import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerDesktopIpc,IPC_CHANNELS} from '../src/desktop/ipc.ts';
import type {DesktopIpcHost,IpcInvokeEventLike} from '../src/desktop/ipc.ts';
import {defaultDesktopSettings} from '../src/desktop/settings.ts';
import {DESKTOP_CREDENTIAL_NAMES} from '../src/desktop/credentials.ts';
import type {DashboardSnapshot} from '../src/desktop/shared/protocol.ts';
import type {ApiAccountStatus} from '../src/desktop/api-account-sync.ts';
const accountId='f1111111-1111-4111-8111-111111111111';
const handlers=new Map<string,(event:IpcInvokeEventLike,...args:unknown[])=>unknown>();
const host:DesktopIpcHost={handle:(name,callback)=>{handlers.set(name,callback);}};
const event=(id=7):IpcInvokeEventLike=>({
 sender:{id,isDestroyed:()=>false},
 senderFrame:{url:'http://localhost:3000/main_window/index.html',parent:null},
});
const instance:ApiAccountStatus={
  profile:{id:accountId,provider:'openai',alias:'Personal',enabled:true,createdAt:'2026-11-10T00:00:00Z'},
  credential:{accountId,configured:false,source:'missing'},
  latestRuns:[],syncInProgress:false,
};
test('isolated account IPC validates sender, exact argument shapes, UUID and no raw secret entry',async()=>{
  const calls:string[]=[];
  handlers.clear();
  registerDesktopIpc(host,{
    trustedSender:()=>({webContentsId:7,entryUrl:'http://localhost:3000/main_window/index.html'}),
    runtime:{getSnapshot:()=>({}) as DashboardSnapshot,refreshNow:async()=>({status:'idle'}),getRefreshState:()=>({status:'idle'})},
    appInfo:()=>({name:'AI Usage Hub',version:'0.1',rangeLabel:'week',dataDir:'not read',databasePath:'not read',schemaVersion:8}),
    settings:{get:()=>defaultDesktopSettings({offline:false}),update:async()=>defaultDesktopSettings({offline:false})},
    credentials:{statuses:()=>DESKTOP_CREDENTIAL_NAMES.map(name=>({name,configured:false,source:'missing' as const})),
      open:async()=>undefined,clear:async(name)=>({name:DESKTOP_CREDENTIAL_NAMES[0],configured:false,source:'missing'})},
    openDataFolder:async()=>undefined,
    apiAccounts:{
      list:()=>[instance],
      create:async(x)=>{calls.push('create');return {...instance.profile,...(x as object)};},
      enabled:async()=>{calls.push('enabled');return instance.profile;},
      openCredential:async()=>{calls.push('open');},
      clearCredential:async()=>{calls.push('clear');return instance;},
      sync:async()=>{calls.push('sync');return instance;},
    },
  });
  const call=(name:string,...args:unknown[])=>Promise.resolve(handlers.get(name)!(event(),...args));
  const keys=[
    IPC_CHANNELS.listApiAccounts,IPC_CHANNELS.createApiAccount,IPC_CHANNELS.setApiAccountEnabled,
    IPC_CHANNELS.openApiAccountCredentialWindow,IPC_CHANNELS.clearApiAccountCredential,IPC_CHANNELS.syncApiAccount,
  ];
  for(const key of keys){
    await assert.rejects(()=>Promise.resolve(handlers.get(key)!(event(22),{secret:'not accepted'})),/untrusted ipc sender/);
  }
  assert.equal((await call(IPC_CHANNELS.listApiAccounts) as ApiAccountStatus[])[0]?.profile.id,accountId);
  await assert.rejects(()=>call(IPC_CHANNELS.listApiAccounts,'unexpected'),/invalid API account request/);
  await assert.rejects(()=>call(IPC_CHANNELS.createApiAccount,{
    provider:'openai',alias:'Personal',apiKey:'secret-not-allowed',
  }),/invalid API account request/);
  await assert.rejects(()=>call(IPC_CHANNELS.createApiAccount,{
    provider:'openai',alias:'Personal',filePath:'C:\\\\secrets',
  }),/invalid API account request/);
  await assert.rejects(()=>call(IPC_CHANNELS.syncApiAccount,'../../system'),/invalid API account request/);
  await assert.rejects(()=>call(IPC_CHANNELS.clearApiAccountCredential,'sk-key'),/invalid API account request/);
  await assert.rejects(()=>call(IPC_CHANNELS.openApiAccountCredentialWindow,accountId,'extra'),/invalid API account request/);
  await assert.rejects(()=>call(IPC_CHANNELS.setApiAccountEnabled,accountId,'yes'),/invalid API account request/);
  assert.deepEqual(calls,[]);
  await call(IPC_CHANNELS.createApiAccount,{provider:'openai',alias:'Personal'});
  await call(IPC_CHANNELS.openApiAccountCredentialWindow,accountId);
  await call(IPC_CHANNELS.syncApiAccount,accountId);
  await call(IPC_CHANNELS.clearApiAccountCredential,accountId);
  await call(IPC_CHANNELS.setApiAccountEnabled,accountId,false);
  assert.deepEqual(calls,['create','open','sync','clear','enabled']);
});
