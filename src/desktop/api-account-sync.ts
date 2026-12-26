/**
 * M5.2 explicitly invoked, per-account read-only API reporting. Each profile
 * uses its own SQLite DB. No existing legacy collector data or credentials are
 * migrated, reread or shared. No second global background scheduler is created.
 */
import {existsSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {AppConfig} from '../config.ts';
import {CollectorRegistry} from '../collectors/registry.ts';
import type {CollectorContext, BoundedHttpRequestFn} from '../collectors/types.ts';
import {createProductionRegistry} from '../application/collector-registry.ts';
import {runCollection} from '../application/collect.ts';
import {openDatabase} from '../storage/db.ts';
import {productionHttpRequest} from '../net/http.ts';
import {XAI_TEAM_ID_NAME} from '../collectors/xai/team.ts';
import {PROVIDER_INTEGRATIONS} from './shared/integrations.ts';
import type {ApiAccountStore,ApiAccountProfile,ApiProviderId} from './api-accounts.ts';
import {isApiAccountId} from './api-accounts.ts';
import type {ApiAccountSecretVault,ApiSecretStatus} from './api-account-secrets.ts';

export const API_ACCOUNT_SYNC_ERROR='API account sync unavailable';
export interface ApiAccountRun {
  readonly sourceId:string;readonly status:string;readonly records:number;
  readonly finishedAt:string|null;
}
export interface ApiAccountStatus {
  readonly profile:ApiAccountProfile;
  readonly credential:ApiSecretStatus;
  readonly latestRuns:readonly ApiAccountRun[];
  readonly latestAt?:string;
  readonly syncInProgress:boolean;
}
const sourcesByProvider=(provider:ApiProviderId):readonly string[]=>{
  const match=PROVIDER_INTEGRATIONS.find(x=>x.id===provider&&x.support==='supported');
  if(!match||!match.credential||match.sourceIds.length===0)throw new Error(API_ACCOUNT_SYNC_ERROR);
  return match.sourceIds;
};
export const profileDbPath=(dataDir:string,id:string):string=>{
  if(!isApiAccountId(id))throw new Error(API_ACCOUNT_SYNC_ERROR);
  return path.join(dataDir,'api-account-data',id+'.db');
};
const readRuns=(file:string,sourceIds:readonly string[]):readonly ApiAccountRun[]=>{
  if(!existsSync(file))return [];
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const rows=db.prepare('SELECT source_id AS sourceId,status,records,finished_at AS finishedAt FROM collect_runs ORDER BY id DESC LIMIT 80')
      .all() as unknown as ApiAccountRun[];
    const allowed=new Set(sourceIds);
    const seen=new Set<string>();
    return rows.filter(x=>{
      if(!allowed.has(x.sourceId)||seen.has(x.sourceId))return false;
      seen.add(x.sourceId);return true;
    });
  } finally {db.close();}
};
const selectedRegistry=(config:AppConfig,provider:ApiProviderId):CollectorRegistry=>{
  const base=createProductionRegistry({...config,hermesEnabled:false,ccusageEnabled:false});
  const ids=new Set(sourcesByProvider(provider));
  return new CollectorRegistry({
    history:[],
    quota:base.quota().filter(x=>ids.has(x.id)),
    balance:base.balance().filter(x=>ids.has(x.id)),
    billing:base.billing().filter(x=>ids.has(x.id)),
    providerUsage:base.providerUsage().filter(x=>ids.has(x.id)),
  });
};
export const createApiAccountSync=(options:{
  dataDir:string;accounts:ApiAccountStore;vault:ApiAccountSecretVault;
  config:()=>AppConfig;httpRequest?:BoundedHttpRequestFn;now?:()=>Date;
})=>{
  const pending=new Map<string,Promise<ApiAccountStatus>>();
  const lastAttempt=new Map<string,number>();
  const status=(profile:ApiAccountProfile):ApiAccountStatus=>{
    const latestRuns=readRuns(profileDbPath(options.dataDir,profile.id),sourcesByProvider(profile.provider));
    const latestAt=latestRuns.map(x=>x.finishedAt).filter((x):x is string=>x!==null)
      .sort((a,b)=>Date.parse(b)-Date.parse(a))[0];
    return {profile,credential:options.vault.status(profile.id),latestRuns,
      ...(latestAt===undefined?{}:{latestAt}),syncInProgress:pending.has(profile.id)};
  };
  return {
    list():readonly ApiAccountStatus[]{return options.accounts.list().map(status);},
    sync(input:unknown):Promise<ApiAccountStatus>{
      if(!isApiAccountId(input))return Promise.reject(new Error(API_ACCOUNT_SYNC_ERROR));
      const active=pending.get(input);if(active)return active;
      const run=(async()=>{
        const profile=options.accounts.find(input);
        if(!profile||!profile.enabled||options.config().offline)throw new Error(API_ACCOUNT_SYNC_ERROR);
        const secret=options.vault.lookup(profile.id);
        if(!secret)throw new Error(API_ACCOUNT_SYNC_ERROR);
        const now=options.now?.()??new Date();
        const previous=lastAttempt.get(profile.id)??0;
        if(now.getTime()-previous<10_000)throw new Error(API_ACCOUNT_SYNC_ERROR);
        lastAttempt.set(profile.id,now.getTime());
        const integration=PROVIDER_INTEGRATIONS.find(x=>x.id===profile.provider);
        const credentialName=integration?.credential?.name;
        if(!credentialName)throw new Error(API_ACCOUNT_SYNC_ERROR);
        const config=options.config();
        const context:CollectorContext={
          ...(config.timezone===undefined?{}:{timeZone:config.timezone}),
          ...(config.offline?{offline:true}:{}),
          httpRequest:options.httpRequest??productionHttpRequest,
          lookupSecret:(name)=>{
            if(name===credentialName)return secret;
            if(name===XAI_TEAM_ID_NAME && profile.provider==='xai')return profile.scopeId;
            return undefined;
          },
        };
        const registry=selectedRegistry(config,profile.provider);
        const handle=openDatabase({file:profileDbPath(options.dataDir,profile.id)});
        try{
          await runCollection({db:handle.db,registry,context,now:options.now});
        }finally{handle.close();}
        return status(profile);
      })();
      pending.set(input,run);
      void run.finally(()=>{pending.delete(input);}).catch(()=>undefined);
      return run;
    },
  };
};
export type ApiAccountSync=ReturnType<typeof createApiAccountSync>;
