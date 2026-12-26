import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {nodeFileIo} from '../src/desktop/atomic-file.ts';
import {createApiAccountStore,parseCreateApiAccount,parseApiAccountFile} from '../src/desktop/api-accounts.ts';
import type {ApiAccountStore} from '../src/desktop/api-accounts.ts';
import {createApiAccountSecretVault} from '../src/desktop/api-account-secrets.ts';
import {createApiAccountSync,profileDbPath} from '../src/desktop/api-account-sync.ts';
import {loadConfig} from '../src/config.ts';
import type {SecretEncryption} from '../src/desktop/credentials.ts';
import {DatabaseSync} from 'node:sqlite';

const encryption:SecretEncryption={
  isEncryptionAvailable:()=>true,
  encryptString:async(value)=>Buffer.from('isolated-test-vault:'+Buffer.from(value).toString('base64')),
  decryptString:async(cipher)=>({value:Buffer.from(cipher.toString().slice('isolated-test-vault:'.length),'base64').toString('utf8'),shouldReEncrypt:false}),
};
const init=async()=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'aiuh-api-profile-'));
  const accounts=createApiAccountStore({dataDir,io:nodeFileIo});
  await accounts.load();
  const vault=createApiAccountSecretVault({dataDir,io:nodeFileIo,encryption,accounts});
  await vault.load();
  return {dataDir,accounts,vault};
};
test('profile input is strict, provider-neutral within supported API list, and rejects duplicate aliases',async()=>{
  const {dataDir,accounts}=await init();
  try{
    assert.deepEqual(parseCreateApiAccount({provider:'openai',alias:'Primary'}),{provider:'openai',alias:'Primary'});
    for(const invalid of [
      {provider:'chatgpt',alias:'Primary'},
      {provider:'openai',alias:'https://example.com'},
      {provider:'xai',alias:'Company',scopeId:'../bad'},
      {provider:'openai',alias:'Primary',secret:'sk-test'},
    ])assert.throws(()=>parseCreateApiAccount(invalid),/invalid API account/);
    const primary=await accounts.create({provider:'openai',alias:'Primary'});
    const second=await accounts.create({provider:'openai',alias:'Secondary'});
    assert.notEqual(primary.id,second.id);
    await assert.rejects(accounts.create({provider:'openai',alias:'primary'}),/invalid API account/);
    await accounts.setEnabled(second.id,false);
    const fresh=createApiAccountStore({dataDir,io:nodeFileIo});
    await fresh.load();
    assert.equal(fresh.find(second.id)?.enabled,false);
    assert.equal(fresh.list().length,2);
    assert.equal(parseApiAccountFile(JSON.stringify({version:1,profiles:[primary,primary]})),undefined);
    assert.equal((await readFile(path.join(dataDir,'api-account-profiles-v1.json'),'utf8')).includes('sk-test'),false);
  }finally{await rm(dataDir,{recursive:true,force:true});}
});
test('account-key vault stores only ciphertext, isolates session/persistent keys and leaves legacy untouched',async()=>{
  const {dataDir,accounts,vault}=await init();
  try{
    await writeFile(path.join(dataDir,'desktop-secrets.bin'),'legacy-vault-still-here');
    const a=await accounts.create({provider:'openai',alias:'Personal'});
    const b=await accounts.create({provider:'openai',alias:'Business'});
    await vault.save(a.id,'secret-A-1111');
    await vault.useSession(b.id,'secret-B-2222');
    assert.equal(vault.lookup(a.id),'secret-A-1111');
    assert.equal(vault.lookup(b.id),'secret-B-2222');
    assert.equal(vault.status(b.id).source,'session');
    const bytes=await readFile(path.join(dataDir,'api-account-secrets-v1.bin'));
    assert.equal(bytes.includes(Buffer.from('secret-A-1111')),false);
    assert.equal((await readFile(path.join(dataDir,'desktop-secrets.bin'))).toString(),'legacy-vault-still-here');
    vault.clearSession();assert.equal(vault.lookup(b.id),undefined);
    const reopened=createApiAccountSecretVault({dataDir,io:nodeFileIo,encryption,accounts});
    await reopened.load();
    assert.equal(reopened.lookup(a.id),'secret-A-1111');
    assert.equal(reopened.lookup(b.id),undefined);
    await reopened.clear(a.id);
    assert.equal(reopened.lookup(a.id),undefined);
    assert.equal((await readFile(path.join(dataDir,'desktop-secrets.bin'))).toString(),'legacy-vault-still-here');
  }finally{await rm(dataDir,{recursive:true,force:true});}
});
test('corrupt stored profile metadata fails closed and cannot be overwritten by create',async()=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'aiuh-bad-api-profile-'));
  try{
    await writeFile(path.join(dataDir,'api-account-profiles-v1.json'),'{unfinished');
    const store=createApiAccountStore({dataDir,io:nodeFileIo});await store.load();
    assert.equal(store.blocked,true);
    await assert.rejects(store.create({provider:'openai',alias:'New'}),/unavailable/);
    assert.equal(await readFile(path.join(dataDir,'api-account-profiles-v1.json'),'utf8'),'{unfinished');
  }finally{await rm(dataDir,{recursive:true,force:true});}
});
test('vault stays blocked on corrupt ciphertext and never overwrites it',async()=>{
  const {dataDir,accounts}=await init();
  try{
    const a=await accounts.create({provider:'anthropic',alias:'Work'});
    await writeFile(path.join(dataDir,'api-account-secrets-v1.bin'),'corrupt ciphertext');
    const broken={...encryption,decryptString:async()=>{throw new Error('bad ciphertext');}};
    const vault=createApiAccountSecretVault({dataDir,io:nodeFileIo,encryption:broken,accounts});
    await vault.load();assert.equal(vault.blocked,true);
    await assert.rejects(vault.save(a.id,'secret'),/unavailable/);
    assert.equal((await readFile(path.join(dataDir,'api-account-secrets-v1.bin'))).toString(),'corrupt ciphertext');
  }finally{await rm(dataDir,{recursive:true,force:true});}
});
test('per-profile existing read-only collectors never share secrets or overwrite legacy/global data',async()=>{
  const {dataDir,accounts,vault}=await init();
  try{
    const a=await accounts.create({provider:'openai',alias:'One'});
    const b=await accounts.create({provider:'openai',alias:'Two'});
    const pending=await accounts.create({provider:'openai',alias:'No key'});
    await vault.save(a.id,'synthetic-admin-A');
    await vault.save(b.id,'synthetic-admin-B');
    await writeFile(path.join(dataDir,'usage.db'),'untouched-global-marker');
    const calls:string[]=[];
    let active='A';
    const sync=createApiAccountSync({
      dataDir,accounts,vault,config:()=>loadConfig({env:{},home:dataDir,platform:'win32'},{dataDir,offline:false,ccusageEnabled:false,hermesEnabled:false}),
      httpRequest:async(request)=>{
        const header=request.headerPairs?.flat().join(' ')??'';
        calls.push(header);
        assert.equal(header.includes(active==='A'?'synthetic-admin-A':'synthetic-admin-B'),true);
        assert.equal(header.includes(active==='A'?'synthetic-admin-B':'synthetic-admin-A'),false);
        return {ok:true,status:401,bodyText:'{}',byteLength:2,truncated:false};
      },
    });
    await assert.rejects(sync.sync(pending.id),/unavailable/);
    assert.equal(await readdir(dataDir).then(x=>x.includes('api-account-data')),false);
    active='A';const aResult=await sync.sync(a.id);
    assert.ok(aResult.latestRuns.some(r=>r.sourceId==='openai-org-usage'));
    active='B';const bResult=await sync.sync(b.id);
    assert.ok(bResult.latestRuns.some(r=>r.sourceId==='openai-org-costs'));
    assert.ok(calls.length>=4);
    assert.notEqual(profileDbPath(dataDir,a.id),profileDbPath(dataDir,b.id));
    const aDb=new DatabaseSync(profileDbPath(dataDir,a.id),{readOnly:true});
    const bDb=new DatabaseSync(profileDbPath(dataDir,b.id),{readOnly:true});
    try{
      assert.equal(aDb.prepare('PRAGMA integrity_check').get()!['integrity_check'],'ok');
      assert.equal(bDb.prepare('PRAGMA integrity_check').get()!['integrity_check'],'ok');
      assert.equal(aDb.prepare('SELECT COUNT(*) AS n FROM collect_runs').get()!['n'],2);
      assert.equal(bDb.prepare('SELECT COUNT(*) AS n FROM collect_runs').get()!['n'],2);
    }finally{aDb.close();bDb.close();}
    assert.equal((await readFile(path.join(dataDir,'usage.db'))).toString(),'untouched-global-marker');
    await accounts.setEnabled(b.id,false);
    await assert.rejects(sync.sync(b.id),/unavailable/);
  }finally{await rm(dataDir,{recursive:true,force:true});}
});
