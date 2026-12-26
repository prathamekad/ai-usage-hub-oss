/**
 * M5.2 isolated account-key store, encrypted by the same OS-backed safeStorage
 * interface as the legacy vault. No reuse or migration of desktop-secrets.bin.
 * Only account UUID keys, never provider-global names or environment fallback.
 */
import path from 'node:path';
import type {FileIo} from './atomic-file.ts';
import {writeFileAtomic} from './atomic-file.ts';
import type {SecretEncryption} from './credentials.ts';
import {isApiAccountId} from './api-accounts.ts';
import type {ApiAccountStore} from './api-accounts.ts';
export const API_ACCOUNT_VAULT_FILE='api-account-secrets-v1.bin';
export const API_ACCOUNT_SECRET_ERROR='API account credential unavailable';
export interface ApiSecretStatus {readonly accountId:string;readonly configured:boolean;readonly source:'session'|'app_store'|'missing'}
const safeValue=(value:unknown):value is string =>typeof value==='string' && value.trim().length>0 && value.length<=4096;
const parseBlob=(text:string):Map<string,string>|undefined=>{
  try{
    const x:unknown=JSON.parse(text);
    if(typeof x!=='object'||x===null||Array.isArray(x))return undefined;
    const r=x as Record<string,unknown>;
    if(r['version']!==1||Object.keys(r).some(k=>!['version','secrets'].includes(k)))return undefined;
    const obj=r['secrets'];
    if(typeof obj!=='object'||obj===null||Array.isArray(obj))return undefined;
    const entries=Object.entries(obj);
    if(entries.length>48||entries.some(([id,v])=>!isApiAccountId(id)||!safeValue(v)))return undefined;
    return new Map(entries as Array<[string,string]>);
  }catch{return undefined;}
};
export const createApiAccountSecretVault=(opts:{
  dataDir:string;io:FileIo;encryption:SecretEncryption;accounts:ApiAccountStore;
})=>{
  const file=path.join(opts.dataDir,API_ACCOUNT_VAULT_FILE);
  const stored=new Map<string,string>();
  const sessions=new Map<string,string>();
  let ready=false;let blocked=false;let queue:Promise<unknown>=Promise.resolve();
  const requireReady=()=>{if(!ready||blocked)throw new Error(API_ACCOUNT_SECRET_ERROR);};
  const checkAccount=(id:unknown):string=>{
    requireReady();
    if(!isApiAccountId(id)||!opts.accounts.find(id))throw new Error(API_ACCOUNT_SECRET_ERROR);
    return id;
  };
  const persist=async(next:Map<string,string>)=>{
    if(!opts.encryption.isEncryptionAvailable())throw new Error(API_ACCOUNT_SECRET_ERROR);
    const blob=JSON.stringify({version:1,secrets:Object.fromEntries(next)});
    const ciphertext=await opts.encryption.encryptString(blob);
    await writeFileAtomic(opts.io,file,ciphertext);
  };
  const serialize=<T>(f:()=>Promise<T>):Promise<T>=>{
    const task=queue.then(f);queue=task.catch(()=>undefined);return task;
  };
  return {
    async load():Promise<void>{
      if(ready)return;
      let bytes:Buffer|undefined;
      try{bytes=await opts.io.readBytes(file);}catch{blocked=true;ready=true;return;}
      if(bytes&&bytes.length){
        if(!opts.encryption.isEncryptionAvailable()){blocked=true;ready=true;return;}
        try{
          const decrypted=await opts.encryption.decryptString(bytes);
          const map=parseBlob(decrypted.value);
          if(!map){blocked=true;ready=true;return;}
          for(const [id,value] of map)stored.set(id,value);
          // Do not mutate an existing encrypted vault merely by opening it.
        }catch{blocked=true;ready=true;return;}
      }
      ready=true;
    },
    get blocked():boolean{return !ready||blocked;},
    status(input:unknown):ApiSecretStatus{
      const id=checkAccount(input);
      const source=sessions.has(id)?'session':stored.has(id)?'app_store':'missing';
      return {accountId:id,configured:source!=='missing',source};
    },
    lookup(input:unknown):string|undefined{
      const id=checkAccount(input);
      return sessions.get(id)??stored.get(id);
    },
    useSession(input:unknown,value:unknown):Promise<ApiSecretStatus>{
      return serialize(async()=>{
        const id=checkAccount(input);
        if(!safeValue(value))throw new Error(API_ACCOUNT_SECRET_ERROR);
        sessions.set(id,value.trim());return this.status(id);
      });
    },
    save(input:unknown,value:unknown):Promise<ApiSecretStatus>{
      return serialize(async()=>{
        const id=checkAccount(input);
        if(!safeValue(value))throw new Error(API_ACCOUNT_SECRET_ERROR);
        const next=new Map(stored);next.set(id,value.trim());
        try{await persist(next);}catch{throw new Error(API_ACCOUNT_SECRET_ERROR);}
        stored.clear();for(const [key,v] of next)stored.set(key,v);
        sessions.delete(id);return this.status(id);
      });
    },
    clear(input:unknown):Promise<ApiSecretStatus>{
      return serialize(async()=>{
        const id=checkAccount(input);
        const next=new Map(stored);next.delete(id);
        if(stored.has(id)){
          try{await persist(next);}catch{throw new Error(API_ACCOUNT_SECRET_ERROR);}
          stored.clear();for(const [key,v] of next)stored.set(key,v);
        }
        sessions.delete(id);return this.status(id);
      });
    },
    clearSession():void{sessions.clear();},
  };
};
export type ApiAccountSecretVault=ReturnType<typeof createApiAccountSecretVault>;
