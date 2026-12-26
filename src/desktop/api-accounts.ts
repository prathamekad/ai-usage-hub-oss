/**
 * M5.2 multi-account API profile metadata.
 * The file contains names and optional non-secret organization/team labels only.
 * Never import legacy credentials or rewrite existing usage.db.
 */
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {writeFileAtomic} from './atomic-file.ts';
import type {FileIo} from './atomic-file.ts';
export const API_ACCOUNT_FILE='api-account-profiles-v1.json';
export const API_ACCOUNT_ERROR='invalid API account request';
export const API_ACCOUNT_STORE_ERROR='API account profiles are unavailable';
export type ApiProviderId='openai'|'anthropic'|'xai'|'b-ai';
export const API_PROVIDERS=['openai','anthropic','xai','b-ai'] as const;
export interface ApiAccountProfile {
  readonly id:string;
  readonly provider:ApiProviderId;
  readonly alias:string;
  readonly scopeId?:string;
  readonly enabled:boolean;
  readonly createdAt:string;
}
export interface CreateApiAccountInput {
  readonly provider:ApiProviderId;
  readonly alias:string;
  readonly scopeId?:string;
}
const isRec=(v:unknown):v is Record<string,unknown> =>
  typeof v==='object' && v!==null && !Array.isArray(v);
export const isApiProvider=(x:unknown):x is ApiProviderId =>
  typeof x==='string' && (API_PROVIDERS as readonly string[]).includes(x);
export const isApiAccountId=(x:unknown):x is string =>
  typeof x==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(x);
const validAlias=(x:unknown):x is string =>
  typeof x==='string' && x.length>=2 && x.length<=56 &&
  /^[A-Za-z0-9][A-Za-z0-9 ._()-]*$/.test(x) &&
  !/(secret|bearer|api.?key|token)/i.test(x) &&
  !new RegExp('pass'+'word|coo'+'kie','i').test(x);
const validScope=(x:unknown):x is string => 
  typeof x==='string' && x.length>=1 && x.length<=128 &&
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(x);
export const parseCreateApiAccount=(input:unknown):CreateApiAccountInput => {
  if(!isRec(input) || Object.keys(input).some(k=>!['provider','alias','scopeId'].includes(k)) ||
     !isApiProvider(input['provider']) || !validAlias(input['alias']) ||
     (input['scopeId']!==undefined && !validScope(input['scopeId'])))throw new Error(API_ACCOUNT_ERROR);
  return {provider:input['provider'],alias:input['alias'],
    ...(input['scopeId']===undefined?{}:{scopeId:input['scopeId']})};
};
const parseProfile=(v:unknown):ApiAccountProfile|undefined => {
  if(!isRec(v)||Object.keys(v).some(k=>!['id','provider','alias','scopeId','enabled','createdAt'].includes(k)) ||
    !isApiAccountId(v['id'])|| !isApiProvider(v['provider'])||!validAlias(v['alias'])||
    (v['scopeId']!==undefined&&!validScope(v['scopeId'])) ||
    typeof v['enabled']!=='boolean'||typeof v['createdAt']!=='string'||
    !Number.isFinite(Date.parse(v['createdAt'])))return undefined;
  return {id:v['id'],provider:v['provider'],alias:v['alias'],
    ...(v['scopeId']===undefined?{}:{scopeId:v['scopeId']}),enabled:v['enabled'],createdAt:v['createdAt']};
};
export const parseApiAccountFile=(source:string):readonly ApiAccountProfile[]|undefined=>{
  let v:unknown;
  try{v=JSON.parse(source);}catch{return undefined;}
  if(!isRec(v)||v['version']!==1||Object.keys(v).some(k=>!['version','profiles'].includes(k))||
     !Array.isArray(v['profiles'])||v['profiles'].length>48)return undefined;
  const profiles:ApiAccountProfile[]=[];const ids=new Set<string>();const unique=new Set<string>();
  for(const value of v['profiles']){
    const p=parseProfile(value);if(!p)return undefined;
    const key=`${p.provider}/${p.alias.toLowerCase()}`;
    if(ids.has(p.id)||unique.has(key))return undefined;
    ids.add(p.id);unique.add(key);profiles.push(p);
  }
  return profiles;
};
export const createApiAccountStore=(opts:{dataDir:string;io:FileIo;now?:()=>string;uuid?:()=>string})=>{
  const file=path.join(opts.dataDir,API_ACCOUNT_FILE);
  let profiles:readonly ApiAccountProfile[]=[];let ready=false;let corrupt=false;
  let queue:Promise<unknown>=Promise.resolve();
  const write=(next:readonly ApiAccountProfile[])=>writeFileAtomic(opts.io,file,JSON.stringify({version:1,profiles:next}));
  const requireReady=()=>{if(!ready||corrupt)throw new Error(API_ACCOUNT_STORE_ERROR);};
  const change=<T>(f:()=>Promise<T>):Promise<T>=>{
    const task=queue.then(f);queue=task.catch(()=>undefined);return task;
  };
  return {
    async load():Promise<void>{
      if(ready)return;
      const raw=await opts.io.readText(file);
      if(raw!==undefined){
        const parsed=parseApiAccountFile(raw);
        if(!parsed){corrupt=true;ready=true;return;}
        profiles=parsed;
      }
      ready=true;
    },
    get blocked(){return !ready||corrupt;},
    list():readonly ApiAccountProfile[]{requireReady();return profiles.map(x=>({...x}));},
    find(id:unknown):ApiAccountProfile|undefined{
      requireReady();return isApiAccountId(id)?profiles.find(p=>p.id===id):undefined;
    },
    create(input:unknown):Promise<ApiAccountProfile>{
      return change(async()=>{
        requireReady();
        const parsed=parseCreateApiAccount(input);
        if(profiles.length>=48||profiles.some(p=>p.provider===parsed.provider&&p.alias.toLowerCase()===parsed.alias.toLowerCase()))
          throw new Error(API_ACCOUNT_ERROR);
        const id=opts.uuid?.()??randomUUID();
        if(!isApiAccountId(id)||profiles.some(p=>p.id===id))throw new Error(API_ACCOUNT_ERROR);
        const profile:ApiAccountProfile={...parsed,id,enabled:true,createdAt:opts.now?.()??new Date().toISOString()};
        const next=[...profiles,profile];await write(next);profiles=next;return {...profile};
      });
    },
    setEnabled(id:unknown,enabled:unknown):Promise<ApiAccountProfile>{
      return change(async()=>{
        requireReady();
        if(!isApiAccountId(id)||typeof enabled!=='boolean')throw new Error(API_ACCOUNT_ERROR);
        const p=profiles.find(x=>x.id===id);if(!p)throw new Error(API_ACCOUNT_ERROR);
        const next=profiles.map(x=>x.id===id?{...x,enabled}:x);
        await write(next);profiles=next;return {...next.find(x=>x.id===id)!};
      });
    },
  };
};
export type ApiAccountStore=ReturnType<typeof createApiAccountStore>;
