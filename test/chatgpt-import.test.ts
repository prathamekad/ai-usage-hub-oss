import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {zipSync,strToU8} from 'fflate';
import {DatabaseSync} from 'node:sqlite';
import {CONNECTORS,createConnectorRegistry} from '../src/desktop/shared/connectors.ts';
import {
  IMPORT_DB_FILE,IMPORT_ERROR,parseChatGptExportZip,importChatGptZipFile,
  readChatGptActivity,validActivityAlias,
} from '../src/desktop/chatgpt-import.ts';

const stamp = 1794042000; // stable Unix instant, only used as an absolute timestamp
const message = (id:string, role:'user'|'assistant', text:string, model?:string) => ({
  id,author:{role},create_time:stamp,content:{content_type:'text',parts:[text]},
  metadata:model?{model_slug:model}:{},
});
const conv = (modelOutput='Hello from the model') => ({
  conversation_id:'conv-1234',create_time:stamp,default_model_slug:'gpt-6',
  current_node:'assistant-current',
  mapping:{
    root:{parent:null,message:null},
    'user-node':{parent:'root',message:message('msg-0001','user','Test query about astronomy')},
    'assistant-current':{parent:'user-node',message:message('msg-0002','assistant',modelOutput,'gpt-6')},
    'assistant-alternate':{parent:'user-node',message:message('msg-0003','assistant','Unused alternate response','gpt-6')},
  },
});
const makeZip = (contents:unknown) => zipSync({'conversations.json':strToU8(JSON.stringify(contents))});
test('connector SDK is vendor neutral and never masquerades as subscription login',()=>{
  const catalog=CONNECTORS.list();
  assert.ok(catalog.some((item)=>item.id==='chatgpt-export' && item.mode==='file_import' &&
    item.evidence==='estimated_visible_text' && !item.requiresCredentials));
  assert.ok(catalog.some((item)=>item.id==='codex-local' && item.evidence==='measured_local'));
  assert.ok(catalog.some((item)=>item.id==='subscription-manual' && item.provider==='Any'));
  assert.ok(catalog.some((item)=>item.id==='openai-api' && item.requiresCredentials));
  assert.equal(CONNECTORS.get('chatgpt-subscription-login'),undefined);
  assert.throws(()=>createConnectorRegistry([catalog[0]!,catalog[0]!]),/Invalid connector definition/);
});
test('export selected branch counts visible text only, never alternative model replies',()=>{
  const parsed=parseChatGptExportZip(makeZip([conv()]),'ChatGPT personal');
  assert.equal(parsed.rows.length,2);
  assert.equal(parsed.rows.filter((x)=>x.role==='assistant').length,1);
  assert.equal(parsed.rows.find((x)=>x.role==='assistant')?.model,'gpt-6');
  assert.equal(parsed.rows.reduce((s,row)=>s+row.estimatedTokens,0),
    Math.ceil('Test query about astronomy'.length/4)+Math.ceil('Hello from the model'.length/4));
});
test('unsupported branch, multimodal-only messages and non-export ZIP are rejected safely',()=>{
  const branch={...conv(),current_node:undefined};
  assert.throws(()=>parseChatGptExportZip(makeZip([branch]),'Personal'),new RegExp(IMPORT_ERROR));
  const multimodal={...conv(),mapping:{
    root:{parent:null,message:null},
    'user-node':{parent:'root',message:{...message('msg-0001','user','hidden'),content:{
      content_type:'multimodal_text',parts:[{image:'private image'},null]}}},
    'assistant-current':{parent:'user-node',message:{...message('msg-0002','assistant','hidden'),content:{
      content_type:'multimodal_text',parts:[{audio:'private audio'}]}}},
  }};
  assert.throws(()=>parseChatGptExportZip(makeZip([multimodal]),'Personal'),new RegExp(IMPORT_ERROR));
  assert.throws(()=>parseChatGptExportZip(zipSync({'notes.txt':strToU8('hello')}),'Personal'),
    new RegExp(IMPORT_ERROR));
  assert.throws(()=>parseChatGptExportZip(zipSync({'../conversations.json':strToU8('[]')}),'Personal'),
    new RegExp(IMPORT_ERROR));
  assert.equal(validActivityAlias('someone@example.com'),false);
  assert.equal(validActivityAlias('ChatGPT personal'),true);
});
test('re-import is idempotent, edited messages update, and accounts stay separate',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'aiuh-gpt-export-'));
  const archive=path.join(dir,'official-export.zip');
  const storage=path.join(dir,'app-data');
  try {
    const original=makeZip([conv()]);
    await writeFile(archive,original);
    const first=await importChatGptZipFile({archivePath:archive,accountAlias:'Personal',dataDir:storage});
    assert.equal(first.inserted,2);assert.equal(first.changed,0);
    const again=await importChatGptZipFile({archivePath:archive,accountAlias:'Personal',dataDir:storage});
    assert.equal(again.inserted,0);assert.equal(again.unchanged,2);
    await writeFile(archive,makeZip([conv('A more detailed, edited model response')]));
    const updated=await importChatGptZipFile({archivePath:archive,accountAlias:'Personal',dataDir:storage});
    assert.equal(updated.inserted,0);assert.equal(updated.changed,1);
    const second=await importChatGptZipFile({archivePath:archive,accountAlias:'Second account',dataDir:storage});
    assert.equal(second.inserted,2);
    const activity=readChatGptActivity(storage);
    assert.equal(activity.accounts.length,2);
    assert.equal(activity.accounts.reduce((s,x)=>s+x.messages,0),4);
    assert.equal(activity.evidence,'estimated_visible_text');
    assert.equal(activity.daily.reduce((s,x)=>s+x.messages,0),4);
    const db=new DatabaseSync(path.join(storage,IMPORT_DB_FILE));
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS total FROM imported_messages').get()!['total'],4);
      assert.equal(db.prepare('PRAGMA integrity_check').get()!['integrity_check'],'ok');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }finally{db.close();}
    const raw=await readFile(path.join(storage,IMPORT_DB_FILE));
    assert.equal(raw.includes(Buffer.from('A more detailed, edited model response')),false);
    assert.equal(raw.includes(Buffer.from('Test query about astronomy')),false);
    assert.equal(raw.includes(Buffer.from('conv-1234')),false);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('supports official numbered conversation JSON chunks without storing titles or attachments',()=>{
  const data=zipSync({
    'conversations-0001.json':strToU8(JSON.stringify([conv()])),
    'conversations_0002.json':strToU8(JSON.stringify([{...conv(),conversation_id:'conv-5678'}])),
    'chat.html':strToU8('<h1>Private conversation title</h1>'),
    'image.png':new Uint8Array(24),
  });
  assert.equal(parseChatGptExportZip(data,'Other account').rows.length,4);
});

test('hidden reasoning, tool calls, weight-zero and non-text payloads do not enter visible activity',()=>{
  const visible=message('user-visible','user','Displayed user text');
  const shown=message('asst-visible','assistant','Displayed answer','gpt-6');
  const hidden={...message('asst-hidden','assistant','Invisible policy text'),metadata:{
    is_visually_hidden_from_conversation:true,model_slug:'gpt-6'}};
  const analysis={...message('asst-analysis','assistant','Internal reasoning'),metadata:{channel:'analysis'}};
  const tool={...message('asst-tool','assistant','Tools call arguments'),recipient:'python'};
  const weightZero={...message('asst-zero','assistant','Hidden weight zero'),weight:0};
  const multimodal={...message('user-media','user','not really text'),content:{
    content_type:'multimodal_text',parts:[{image:'not-visible'}]}};
  const code={...message('asst-code','assistant','Code tool payload'),content:{
    content_type:'code',text:'non-display-code'}};
  const sample={conversation_id:'conv-visible-only',create_time:stamp,
    messages:[visible,hidden,analysis,tool,weightZero,multimodal,code,shown]};
  const result=parseChatGptExportZip(makeZip([sample]),'Personal');
  assert.equal(result.rows.length,2);
  assert.equal(result.rows.reduce((n,r)=>n+r.estimatedTokens,0),
    Math.ceil('Displayed user text'.length/4)+Math.ceil('Displayed answer'.length/4));
});

test('later exports that switch regenerated branches deactivate superseded visible messages',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'aiuh-regenerated-'));
  const archive=path.join(dir,'chatgpt.zip');
  const data=path.join(dir,'db');
  try {
    await writeFile(archive,makeZip([conv('First displayed answer')]));
    const first=await importChatGptZipFile({archivePath:archive,accountAlias:'Personal',dataDir:data});
    assert.equal(first.inserted,2);
    const changedBranch={...conv('First displayed answer'),current_node:'assistant-alternate'};
    await writeFile(archive,makeZip([changedBranch]));
    const second=await importChatGptZipFile({archivePath:archive,accountAlias:'Personal',dataDir:data});
    assert.equal(second.inserted,1);
    assert.equal(second.deactivated,1);
    assert.equal(readChatGptActivity(data).accounts[0]?.messages,2);
    const db=new DatabaseSync(path.join(data,IMPORT_DB_FILE));
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM imported_messages').get()!['n'],3);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM imported_messages WHERE active=1').get()!['n'],2);
      assert.equal(db.prepare('PRAGMA integrity_check').get()!['integrity_check'],'ok');
    } finally {db.close();}
    const again=await importChatGptZipFile({archivePath:archive,accountAlias:'Personal',dataDir:data});
    assert.equal(again.inserted,0);
    assert.equal(again.unchanged,2);
    assert.equal(again.deactivated,0);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('later partial exports retain unrelated conversations, while invalid later ZIP shards rollback fully',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'aiuh-partial-export-'));
  const archive=path.join(dir,'export.zip');
  const data=path.join(dir,'appdata');
  try {
    await writeFile(archive,makeZip([conv(),{...conv(),conversation_id:'conv-5678'}]));
    await importChatGptZipFile({archivePath:archive,accountAlias:'Personal',dataDir:data});
    assert.equal(readChatGptActivity(data).accounts[0]?.messages,4);
    await writeFile(archive,makeZip([conv('More text in the first conversation')]));
    const partial=await importChatGptZipFile({archivePath:archive,accountAlias:'Personal',dataDir:data});
    assert.equal(partial.changed,1);
    assert.equal(readChatGptActivity(data).accounts[0]?.messages,4);
    const before=readChatGptActivity(data).accounts[0]!.estimatedVisibleTokens;
    const broken=zipSync({
      'conversations-0001.json':strToU8(JSON.stringify([conv('An even newer answer')])),
      'conversations-0002.json':strToU8('[{"this json is":broken}]'),
    });
    await writeFile(archive,broken);
    await assert.rejects(()=>importChatGptZipFile({
      archivePath:archive,accountAlias:'Personal',dataDir:data,
    }),new RegExp(IMPORT_ERROR));
    assert.equal(readChatGptActivity(data).accounts[0]?.estimatedVisibleTokens,before);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('an existing v1 ChatGPT import index upgrades without dropping historical rows',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'aiuh-v1-index-'));
  const data=path.join(dir,'data');
  const archive=path.join(dir,'chatgpt.zip');
  try {
    await import('node:fs/promises').then(({mkdir})=>mkdir(data));
    const db=new DatabaseSync(path.join(data,IMPORT_DB_FILE));
    try {
      db.exec(`CREATE TABLE imported_messages(
        key TEXT PRIMARY KEY, account TEXT NOT NULL, day TEXT NOT NULL,
        role TEXT NOT NULL,model TEXT NOT NULL,text_chars INTEGER NOT NULL,
        estimated_tokens INTEGER NOT NULL,imported_at TEXT NOT NULL);
        CREATE TABLE import_runs(id INTEGER PRIMARY KEY AUTOINCREMENT,account TEXT NOT NULL,
        imported_at TEXT NOT NULL,archive_sha256 TEXT NOT NULL,
        export_message_count INTEGER NOT NULL,inserted INTEGER NOT NULL,
        changed INTEGER NOT NULL,skipped_conversations INTEGER NOT NULL);
        PRAGMA user_version=1;`);
      db.prepare('INSERT INTO imported_messages VALUES (?,?,?,?,?,?,?,?)').run(
        'f'.repeat(64),'Old account','2026-11-01','user','Unspecified',40,10,'2026-11-02T00:00:00Z');
    } finally {db.close();}
    assert.equal(readChatGptActivity(data).accounts[0]?.messages,1);
    await writeFile(archive,makeZip([conv()]));
    const result=await importChatGptZipFile({
      archivePath:archive,accountAlias:'Personal',dataDir:data,
    });
    assert.equal(result.inserted,2);
    const upgraded=new DatabaseSync(path.join(data,IMPORT_DB_FILE));
    try {
      assert.equal(upgraded.prepare('PRAGMA user_version').get()!['user_version'],2);
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM imported_messages').get()!['n'],3);
      assert.equal(upgraded.prepare('PRAGMA integrity_check').get()!['integrity_check'],'ok');
    }finally{upgraded.close();}
  }finally{await rm(dir,{recursive:true,force:true});}
});
