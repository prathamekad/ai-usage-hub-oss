import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {loadDashboardSnapshot} from '../src/application/dashboard.ts';
import {buildNeonViewModel,DEFAULT_GLOBAL_FILTERS,formatMoney} from '../src/desktop/shared/neon-adapter.ts';
import {detectLocalTimeZone} from '../src/domain/grain.ts';
import {presetRange} from '../src/desktop/shared/ranges.ts';
import {openHistoricalValuation} from '../src/metrics/historical-valuation.ts';
import {openDatabase} from '../src/storage/db.ts';
import {decodeLiveSnapshot} from './live-snapshot-wire.ts';

const entry = process.env.AIUH_TEST_LIVE_WORKER ?? fileURLToPath(new URL('./live-worker-dist/worker.mjs', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'live-worker-test-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const home = path.join(root, 'home');
  const local = path.join(home, 'AppData', 'Local');
  const roaming = path.join(home, 'AppData', 'Roaming');
  const data = path.join(root, 'data');
  mkdirSync(local, {recursive:true});
  mkdirSync(data);
  const run = request => {
    const reads = [entry,data];
    if (request?.op==='refresh' || request?.op==='monitor') {
      reads.push(...['.codex/sessions','.codex/archived_sessions','.gemini/antigravity/conversations','.t3/userdata','.hermes'].map(rel=>path.join(home,rel)),
        path.join(local,'hermes'));
    }
    if (request?.op==='refresh') {
      const storage = path.join(roaming,'Cursor','User','globalStorage','state.vscdb');
      reads.push(...['.kiro/sessions','.claude/projects','.local/share/opencode'].map(rel=>path.join(home,rel)),
        storage,`${storage}-wal`,`${storage}-journal`,
        path.join(roaming,'Code','User','globalStorage','saoudrizwan.claude-dev','tasks'));
    }
    return spawnSync(process.execPath, ['--permission','--no-warnings',...reads.map(p=>`--allow-fs-read=${p}`),
      `--allow-fs-write=${data}`,entry,data], {
    env: {HOME:home, USERPROFILE:home, LOCALAPPDATA:local, APPDATA:roaming, TEMP:root, TMP:root,
      SystemRoot:process.env.SystemRoot, WINDIR:process.env.WINDIR},
    input: typeof request === 'string' ? request : JSON.stringify(request), encoding:'utf8',
    timeout:30_000, maxBuffer:64 * 1024 * 1024, windowsHide:true,
    });
  };
  const ask = request => {
    const result = run(request);
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  };
  return {home, local, roaming, data, ask, run};
}

test('settings patch and next process agree on live cadence', t => {
  const {ask} = fixture(t);
  const first = ask({op:'settings'});
  assert.equal(first.settings.refreshIntervalMinutes, 5);
  assert.deepEqual(first.accounts,[]);
  const update = ask({op:'settings',input:{refreshIntervalMinutes:30,runInBackground:false}});
  assert.equal(update.settings.refreshIntervalMinutes, 30);
  assert.equal(update.settings.runInBackground, false);
  assert.deepEqual(ask({op:'settings'}), update);
});

test('live health distinguishes absent T3 feeds from refused source objects', t => {
  const {home,ask} = fixture(t);
  const latest = () => {
    ask({op:'refresh'});
    const {collection:{runs}} = ask({op:'snapshot', rolling24h:true});
    return ['t3code-antigravity','t3code-grok-usage'].map(id => runs.find(row => row.sourceId===id));
  };
  assert.deepEqual(latest().map(r=>r.status), ['unavailable','unavailable']);
  const dir = path.join(home,'.t3','userdata');
  mkdirSync(dir,{recursive:true});
  writeFileSync(path.join(dir,'statev2.sqlite'),'not a SQLite image');
  mkdirSync(path.join(dir,'usage-scan-cache-v17.json'));
  const refused = latest();
  assert.deepEqual(refused.map(r=>r.status), ['error','error']);
  assert.deepEqual(refused.map(r=>r.records), [0,0]);
  assert.deepEqual(refused.map(r=>r.diagnostics[0].code), ['t3code_db_refused','t3_grok_cache_refused']);
});

test('refresh ingests one copy of Grok usage and queries persisted dynamic ranges', t => {
  const {home,ask} = fixture(t);
  const dir = path.join(home,'.t3','userdata');
  mkdirSync(dir,{recursive:true});
  const file = path.join(dir,'usage-scan-cache-v17.json');
  const row = [Date.parse('2026-01-20T12:00:00Z'),0,0,21,5,0,7,0,'synthetic-uuid',0,0];
  const body = JSON.stringify({version:17,models:['grok-test'],sessions:['synthetic'],
    files:{one:{p:'grok',r:[row]},two:{p:'grok',r:[row]}}});
  writeFileSync(file,body);
  const request = {op:'snapshot',from:'2026-01-19',to:'2026-01-21',mode:null,generation:null,section:null,page:null};
  assert.equal(ask(request).localUsage.byModel.length,0);
  for (let i=0;i<2;i++) {
    const refresh = ask({op:'refresh'});
    assert.equal(refresh.status,'ok');
    assert.ok(refresh.report.some(r=>r.collector==='t3code-grok-usage' && r.records===2));
    const snapshot = ask(request);
    assert.deepEqual(snapshot.metadata.range,{from:request.from,to:request.to});
    assert.equal(snapshot.collection.lastRefresh.status,'ok');
    assert.equal(snapshot.localUsage.byModel.length,1);
    assert.deepEqual(snapshot.localUsage.byModel[0].tokens.total,{state:'known',value:33});
  }
  assert.equal(ask({...request,from:'2026-01-22',to:'2026-01-22'}).localUsage.byModel.length,0);
  assert.equal(readFileSync(file,'utf8'),body);
});

test('offline pricing and FX return the persisted caches without refreshing', t => {
  const {data,ask} = fixture(t);
  ask({op:'settings',input:{offline:true}});
  const effectiveDate = '2026-01-20';
  const retrievedAt = '2026-01-21T12:00:00.000Z';
  const source = 'LiteLLM community model cost map';
  const entry = {model:'grok-test',source,verifiedAt:effectiveDate,
    input:{min:1,max:1},output:{min:2,max:2},cacheRead:{min:0.5,max:0.5}};
  writeFileSync(path.join(data,'community-model-prices-v1.json'),JSON.stringify({version:1,entries:[entry],checkedAt:retrievedAt}));
  writeFileSync(path.join(data,'exchange-rate-v1.json'),JSON.stringify({version:1,rate:89,effectiveDate,retrievedAt,
    source:'Frankfurter API (ECB reference rate)'}));
  assert.deepEqual(ask({op:'pricing'}),{entries:[entry],source,checkedAt:retrievedAt,state:'offline'});
  assert.deepEqual(ask({op:'refresh-pricing'}),ask({op:'pricing'}));
  const fx = ask({op:'fx',refresh:true});
  assert.deepEqual(fx,ask({op:'fx'}));
  assert.deepEqual([fx.baseCurrency,fx.quoteCurrency,fx.rate,fx.effectiveDate,fx.state],['USD','INR',89,effectiveDate,'offline']);
});

test('subscription writes reopen as validated ledger observations', t => {
  const {ask,run} = fixture(t);
  const read = () => ask({op:'ledger',action:'valuation',input:null});
  assert.deepEqual(read(),{subscriptions:[],readings:[]});
  const profile = ask({op:'ledger',action:'subscription-create',input:{provider:'Synthetic',plan:'Test',accountLabel:'Example'}});
  assert.equal(profile.source,'manual');
  const reading = ask({op:'ledger',action:'subscription-add-reading',input:{subscriptionId:profile.id,
    metricLabel:'Allowance',windowLabel:'Weekly',measure:'used',unit:'percent',value:40}});
  assert.equal(reading.evidence,'manually_recorded');
  assert.deepEqual(read(),{subscriptions:[profile],readings:[reading]});
  const change=(action,id,value)=>ask({op:'ledger',action,input:{id,value}});
  const updatedProfile=change('subscription-update',profile.id,{provider:'Synthetic',plan:'Plus',accountLabel:'Example'});
  assert.equal(updatedProfile.id,profile.id);
  const updatedReading=change('subscription-update-reading',reading.id,{subscriptionId:profile.id,
    metricLabel:'Allowance',windowLabel:'Weekly',measure:'used',unit:'percent',value:65});
  assert.equal(updatedReading.observedAt,reading.observedAt);
  assert.equal(updatedReading.value,65);
  assert.deepEqual(read(),{subscriptions:[updatedProfile],readings:[updatedReading]});
  assert.notEqual(run({op:'ledger',action:'subscription-delete',input:{id:profile.id}}).status,0);
  assert.deepEqual(read(),{subscriptions:[updatedProfile],readings:[updatedReading]});
  assert.deepEqual(ask({op:'ledger',action:'subscription-delete-reading',input:{id:reading.id}}),{id:reading.id,deleted:true});
  assert.deepEqual(ask({op:'ledger',action:'subscription-delete',input:{id:profile.id}}),{id:profile.id,deleted:true});
  assert.deepEqual(read(),{subscriptions:[],readings:[]});
});

test('legacy rolling live IPC reads the local calendar day and rejects a mixed range', t => {
  const {ask,run} = fixture(t);
  const result=ask({op:'snapshot',rolling24h:true});
  assert.equal(result.metadata.range.from, result.metadata.range.to);
  assert.match(result.metadata.range.from, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(result.metadata.rolling24h, undefined);
  assert.equal(result.metadata.defaultRangeApplied,false);
  assert.notEqual(run({op:'snapshot',rolling24h:true,from:'2026-01-20',to:'2026-01-20'}).status,0);
});

test('large live snapshots fit the pipe without losing any performance rows or provenance', async t => {
  const {data,run} = fixture(t);
  const range = {from:'2026-09-12',to:'2026-12-10'};
  const handle = openDatabase({file:path.join(data,'usage.db')});
  try {
    handle.db.exec(`WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n<45000)
      INSERT INTO performance_events (natural_key,source_id,agent,session_key,event_seq,model,period_key,
        started_at,completed_at,measurement_kind,generation_duration_ms,visible_output_tokens,provenance,confidence,raw_hash,updated_at)
      SELECT 'codex-perf|session|'||n,'codex-perf','codex','session',n,'synthetic-測定',day,
        day||'T12:00:00.000Z',day||'T12:00:01.000Z','streaming_generation',500,40,
        'local_jsonl','high',printf('%032x',n),'2026-12-01T12:00:02.000Z'
      FROM (SELECT n, CASE WHEN n<=2000 THEN '2026-11-30' ELSE '2026-12-01' END AS day FROM seq);
      INSERT INTO performance_attribution SELECT natural_key,'synthetic-test','1','effective_request','main'
      FROM performance_events;`);
    const result = run({op:'snapshot',mode:'compact',...range});
    assert.equal(result.status,0,result.stderr || result.error?.message);
    assert.equal(result.stderr,'');
    assert.ok(Buffer.byteLength(result.stdout) < 8 * 1024 * 1024, 'leave headroom under the 32 MiB pipe cap');
    const received = await decodeLiveSnapshot(JSON.parse(result.stdout));
    assert.ok(Buffer.byteLength(JSON.stringify(received)) > 32 * 1024 * 1024, 'fixture must exceed the old single-reply limit');
    const expected = loadDashboardSnapshot(handle.db,range,{
      timeZone:detectLocalTimeZone(),now:()=>new Date(received.metadata.generatedAt),
    });
    assert.equal(received.localUsage.performanceEvents.length,45000);
    assert.deepEqual(received,JSON.parse(JSON.stringify(expected)));

    const packed = run({op:'bootstrap',mode:'compact',...range});
    assert.equal(packed.status,0,packed.stderr || packed.error?.message);
    assert.equal(packed.stderr,'');
    assert.ok(Buffer.byteLength(packed.stdout) < 8 * 1024 * 1024, 'bootstrap must use the same lossless pipe envelope');
    const boot = await decodeLiveSnapshot(JSON.parse(packed.stdout));
    assert.equal(boot.snapshot.localUsage.performanceEvents.length,45000);
    assert.equal(boot.settings.settings.refreshIntervalMinutes, 5);
    assert.ok(Buffer.byteLength(packed.stdout) < Buffer.byteLength(JSON.stringify(boot.snapshot)));

    // An already-open older renderer still receives an unwrapped snapshot.
    const legacy = run({op:'snapshot',from:'2026-11-30',to:'2026-11-30'});
    assert.equal(legacy.status,0,legacy.stderr || legacy.error?.message);
    assert.ok(Buffer.byteLength(legacy.stdout) > 1024 * 1024);
    assert.equal(JSON.parse(legacy.stdout).localUsage.performanceEvents.length,2000);
  } finally { handle.close(); }
});

test('large primary Hermes DB supplies both history and WAL-only performance under the host grants', t => {
  const {local,data,ask}=fixture(t);
  const dir=path.join(local,'hermes');
  mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'state.db'), db=new DatabaseSync(file);
  const now=Math.floor(Date.now()/1000);
  try {
    db.exec(`CREATE TABLE sessions(id TEXT,model TEXT,started_at REAL,ended_at REAL,input_tokens INTEGER,output_tokens INTEGER,
      cache_read_tokens INTEGER,cache_write_tokens INTEGER,reasoning_tokens INTEGER);
      CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,timestamp REAL,compacted INTEGER);
      CREATE TABLE padding(data BLOB); INSERT INTO padding VALUES(zeroblob(134217728));
      PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN;`);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,0,0,0)').run('large','gpt-test',now-5,now-1,12,8);
    db.prepare("INSERT INTO messages VALUES (1,'large','user',?,0),(2,'large','assistant',?,0)").run(now-5,now-1);
    db.exec('COMMIT');
    assert.ok(statSync(file).size>128*1024*1024);
    const wal=readFileSync(file+'-wal'), files=readdirSync(dir);
    const report=ask({op:'refresh'}).report;
    for (const id of ['hermes-statedb','hermes-perf']) {
      const row=report.find(r=>r.collector===id);
      assert.equal(row?.status,'ok',id);
      assert.ok(row.records>0,id);
    }
    assert.deepEqual(ask({op:'snapshot',rolling24h:true}).localUsage.byModel.map(r=>r.tokens.total.value),[20]);
    assert.deepEqual(readFileSync(file+'-wal'),wal);
    assert.deepEqual(readdirSync(dir),files);
    assert.ok(!readdirSync(data).some(n=>n.startsWith('.sqlite-snapshot-')));
  } finally { db.close(); }
});

test('Hermes collects a recent committed WAL-only session without changing either source', t => {
  const {home,local,ask} = fixture(t);
  const defaultDir = path.join(local,'hermes');
  const primary = path.join(defaultDir,'profiles','a-recent');
  const secondary = path.join(home,'.hermes');
  mkdirSync(primary,{recursive:true});
  mkdirSync(secondary);
  const oversized=path.join(defaultDir,'state.db');
  writeFileSync(oversized,'oversized fixture');
  truncateSync(oversized,128*1024*1024+1);
  const now = Math.floor(Date.now()/1000);
  const seed = dir => {
    const db = new DatabaseSync(path.join(dir,'state.db'));
    db.exec(`CREATE TABLE sessions(id TEXT,model TEXT,started_at REAL,ended_at REAL,input_tokens INTEGER,output_tokens INTEGER,
      cache_read_tokens INTEGER,cache_write_tokens INTEGER,reasoning_tokens INTEGER);
      CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,timestamp REAL,compacted INTEGER);`);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,0,0,0)').run('same-session','gpt-5',now-40,now-30,50,10);
    return db;
  };
  seed(secondary).close();
  // The performance adapter receives only the first discovered Hermes source.
  const hot = seed(primary);
  try {
    hot.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const files = [path.join(secondary,'state.db'),path.join(primary,'state.db'),path.join(primary,'state.db-wal')];
    const mainBeforeCommit = readFileSync(files[1]);
    hot.exec('BEGIN');
    hot.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,0,0,0)').run('wal-only','gpt-5',now-20,now-10,200,20);
    hot.prepare('INSERT INTO messages VALUES (1,\'wal-only\',\'user\',?,0),(2,\'wal-only\',\'assistant\',?,0)').run(now-20,now-10);
    hot.exec('COMMIT');
    const before = files.map(file=>readFileSync(file));
    assert.deepEqual(before[1], mainBeforeCommit, 'the new session must not exist in the main file');
    assert.ok(before[2].length>32);
    const report = ask({op:'refresh'});
    assert.equal(report.report.find(row=>row.collector==='hermes-statedb')?.status,'partial');
    assert.equal(report.report.find(row=>row.collector==='hermes-perf')?.records,1);
    const day = offset => new Date((now+offset)*1000).toISOString().slice(0,10);
    const result = ask({op:'snapshot',from:day(-86400),to:day(86400)});
    assert.deepEqual(result.localUsage.byModel[0].tokens.total,{state:'known',value:280});
    assert.deepEqual(files.map(file=>readFileSync(file)),before);
    hot.exec('BEGIN');
    hot.prepare('INSERT INTO messages VALUES (3,\'wal-only\',\'user\',?,0),(4,\'wal-only\',\'assistant\',?,0)').run(now-9,now-8);
    hot.exec('COMMIT');
    const afterSecondCommit=files.map(file=>readFileSync(file));
    assert.deepEqual(afterSecondCommit[1],before[1],'main body must remain identical between collections');
    const next=ask({op:'refresh'}).report.find(row=>row.collector==='hermes-perf');
    assert.equal(next?.records,2);
    assert.equal(next?.inserted,1);
    assert.deepEqual(files.map(file=>readFileSync(file)),afterSecondCommit);
  } finally { hot.close(); }
});

test('Antigravity refresh keeps one usage generation and exposes only measured monitor TPS', t => {
  const {home,ask} = fixture(t);
  assert.equal(ask({op:'monitor'}).sources.find(s=>s.id==='antigravity').state,'unavailable');
  const directory = path.join(home,'.gemini','antigravity','conversations');
  mkdirSync(directory,{recursive:true});
  const db = new DatabaseSync(path.join(directory,'11111111-1111-4111-8111-111111111111.db'));
  const bytes = n=>{const out=[]; for(;n>=128;n=Math.floor(n/128)) out.push(n%128+128); return Buffer.from([...out,n]);};
  const number = (f,n)=>Buffer.concat([bytes(f*8),bytes(n)]);
  const field = (f,value)=>{const b=Buffer.from(value);return Buffer.concat([bytes(f*8+2),bytes(b.length),b]);};
  const cat = (...fields)=>Buffer.concat(fields);
  const epoch = Math.floor(Date.now()/1000)-5;
  const tokens = cat(number(1,1532),number(2,100),number(3,20),number(5,500),number(9,8),number(10,12));
  const step = cat(field(1,number(1,epoch)),field(6,number(1,epoch+1)),field(7,number(1,epoch+3)),field(9,tokens));
  const generation = cat(field(1,cat(field(4,tokens),field(11,number(1,1)),field(12,number(1,2)),field(19,'gemini-4-neon'))),
    field(2,bytes(9)),field(4,'synthetic-run-id'));
  try {
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
    db.prepare('INSERT INTO steps VALUES(?,?)').run(9,step);
    db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(0,generation);
  } finally { db.close(); }
  const refresh = ask({op:'refresh'});
  assert.ok(refresh.report.some(r=>r.collector==='antigravity-native' && r.records===2));
  assert.ok(refresh.report.some(r=>r.collector==='antigravity-perf' && r.records===1));
  const report = ask({op:'monitor'});
  const ag = report.sources.find(s=>s.id==='antigravity');
  assert.equal(ag.events[0]?.tps,6);
  assert.equal(ag.events[0]?.ttftMs,1000);
  assert.equal(report.sources.find(s=>s.id==='hermes').state,'unavailable');

  // One torn input must not erase the verified sibling's usage or performance.
  const source = path.join(directory,'11111111-1111-4111-8111-111111111111.db');
  const bad = path.join(directory,'22222222-2222-4222-8222-222222222222.db');
  const producer = new DatabaseSync(source);
  try {
    producer.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=23');
    const [main,wal] = [source,source+'-wal'].map(file=>readFileSync(file));
    assert.ok(wal.length>32);
    writeFileSync(bad,main);
    writeFileSync(bad+'-wal',wal.subarray(0,-1));
  } finally { producer.close(); }
  const retry = ask({op:'refresh'});
  const outcome = id => retry.report.filter(row=>row.collector===id).map(row=>[row.status,row.records]);
  assert.deepEqual(outcome('antigravity-native'),[['partial',2]]);
  assert.equal(outcome('antigravity-perf')[0]?.[0],'partial');
  assert.deepEqual(ask({op:'monitor'}).sources.find(s=>s.id==='antigravity').events,ag.events);
});

test('T3 Gemini admits its own provider turns, not the duplicate Codex lane', t => {
  const {home,ask} = fixture(t);
  const dir = path.join(home,'.t3','userdata');
  mkdirSync(dir,{recursive:true});
  const db = new DatabaseSync(path.join(dir,'statev2.sqlite'));
  try {
    db.exec(`CREATE TABLE orchestration_v2_projection_provider_turns
       (provider_turn_id TEXT,node_id TEXT,started_at TEXT,completed_at TEXT,payload_json TEXT,status TEXT);
       CREATE TABLE orchestration_v2_projection_nodes(node_id TEXT,run_id TEXT);
       CREATE TABLE orchestration_v2_projection_runs(run_id TEXT,provider TEXT,payload_json TEXT);
       INSERT INTO orchestration_v2_projection_nodes VALUES ('node1','run1'),('node2','run2');
       INSERT INTO orchestration_v2_projection_runs VALUES ('run1','antigravity','{"modelSelection":{"model":"gemini-test"}}'),
       ('run2','codex','{"modelSelection":{"model":"codex-test"}}');`);
    const turn = db.prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?)');
    const usage = JSON.stringify({turnTokenUsage:{usageStatus:'complete',inputTokens:100,outputTokens:50,
      cachedInputTokens:30,reasoningTokens:20,cacheCreationTokens:0}});
    for (const id of [1,2]) turn.run(`turn${id}`,`node${id}`,'2026-01-20T12:00:00Z','2026-01-20T12:00:01Z',usage,'completed');
  } finally {db.close();}
  const result = ask({op:'refresh'});
  assert.equal(result.report.find(r=>r.collector==='t3code-antigravity')?.status,'ok');
  const snapshot = ask({op:'snapshot',from:'2026-01-20',to:'2026-01-20'});
  assert.deepEqual(snapshot.localUsage.byModel.map(r=>[r.label,r.tokens.total.value]),[['gemini-test',150]]);
});

test('Codex keeps measured usage separate from performance and does not double-count refreshes', t => {
  const {home,ask} = fixture(t);
  const dir = path.join(home,'.codex','sessions','2026','01','20');
  mkdirSync(dir,{recursive:true});
  const ts = '2026-01-20T12:00:00.000Z';
  const ms = Date.parse(ts);
  const time = delta=>new Date(ms+delta).toISOString();
  const row = (delta,type,payload)=>JSON.stringify({timestamp:time(delta),type,payload});
  const records = [row(0,'session_meta',{id:'synthetic-session',model_provider:'openai'}),
    row(0,'turn_context',{turn_id:'synthetic-turn',model:'gpt-test',effort:'high'}),
    row(0,'event_msg',{type:'task_started',turn_id:'synthetic-turn',started_at:ms/1000}),
    row(1000,'event_msg',{type:'item_completed',turn_id:'synthetic-turn',started_at_ms:ms+500,completed_at_ms:ms+1000,
      item:{type:'AgentMessage',content:'synthetic-private-text'}}),
    row(1100,'token_usage_record',{thread_id:'synthetic-session',response_id:'synthetic-response',model:'gpt-test',turn_id:'synthetic-turn',usage:{input_tokens:20,cached_input_tokens:10,output_tokens:50,reasoning_output_tokens:10,total_tokens:70}})];
  writeFileSync(path.join(dir,'rollout-2026-01-20.jsonl'),records.join('\n'));
  assert.ok(ask({op:'refresh'}).report.some(r=>r.collector==='codex-perf' && r.records===1));
  const snapshot = ask({op:'snapshot',from:'2026-01-20',to:'2026-01-20'});
  assert.deepEqual(snapshot.localUsage.byModel.map(r=>[r.label,r.tokens.total.value]),[['gpt-test',70]]);
  const [event] = snapshot.localUsage.performanceEvents;
  assert.deepEqual([event.sourceId,event.generationDurationMs,event.visibleOutputTokens],['codex-perf',500,40]);
  assert.doesNotMatch(JSON.stringify(snapshot),/synthetic-private-text/);
  assert.equal(ask({op:'refresh'}).status,'ok');
  assert.deepEqual(ask({op:'snapshot',from:'2026-01-20',to:'2026-01-20'}).localUsage.byModel.map(r=>r.tokens.total.value),[70]);
  const archive=path.join(home,'.codex','archived_sessions');
  mkdirSync(archive,{recursive:true});
  writeFileSync(path.join(archive,'rollout-2026-01-20.jsonl'),records.join('\n'));
  for (const removeOriginal of [false,true]) {
    if (removeOriginal) rmSync(path.join(dir,'rollout-2026-01-20.jsonl'));
    assert.equal(ask({op:'refresh'}).report.find(row=>row.collector==='codex-usage')?.status,'ok');
    assert.deepEqual(ask({op:'snapshot',from:'2026-01-20',to:'2026-01-20'}).localUsage.byModel.map(r=>r.tokens.total.value),[70]);
  }
});

const write = (file, content) => {
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,content);
};

test('Kiro sessions report credits in their own lane without tokens, USD or sign-in access', t => {
  const {home,local,ask} = fixture(t);
  const session = path.join(home,'.kiro','sessions','synthetic-workspace','sess_1');
  const turn = (executionId,usage)=>JSON.stringify({timestamp:'2026-01-20T12:00:00.000Z',payload:{type:'usage_summary',executionId,
    promptTurnSummaries:[{unit:'credit',usage}]}});
  write(path.join(session,'session.json'),JSON.stringify({modelId:'claude-sonnet-4.5',workspacePaths:['C:\\Synthetic\\kiro']}));
  write(path.join(session,'messages.jsonl'),[turn('e1',1.25),turn('e2',2.5)].join('\n'));
  // Present but never granted: reading it would fail the refresh.
  write(path.join(local,'kiro-cli','data.sqlite3'),'synthetic-sign-in-state');
  for (let i=0;i<2;i++) {
    const {report} = ask({op:'refresh'});
    for (const id of ['kiro-local','kiro-credits']) assert.equal(report.find(r=>r.collector===id)?.status,'ok',id);
    const snapshot = ask({op:'snapshot',from:'2026-01-20',to:'2026-01-20'});
    const [row] = snapshot.localUsage.byModel;
    assert.deepEqual([row.label,row.credits],['claude-sonnet-4.5',{state:'known',value:3.75}]);
    assert.deepEqual([row.tokens.total.state,row.actualCostUsd.state,row.estimatedCostUsd.state],Array(3).fill('not_provided'));
    const quota = snapshot.providerState.quotas.find(q=>q.sourceId==='kiro-credits');
    assert.deepEqual([quota.unit,quota.consumed],['credits',{state:'known',value:3.75}]);
    assert.doesNotMatch(JSON.stringify(snapshot),/synthetic-sign-in-state/);
  }
});

test('Kiro credit estimation is an opt-in persisted setting applied to the live snapshot view', t => {
  const {home,ask,run} = fixture(t);
  assert.equal(ask({op:'settings'}).settings.kiroCreditEstimation, undefined, 'off unless the user opts in');
  const session = path.join(home,'.kiro','sessions','synthetic-workspace','sess_1');
  write(path.join(session,'session.json'),JSON.stringify({modelId:'claude-sonnet-4.5'}));
  write(path.join(session,'messages.jsonl'),JSON.stringify({timestamp:'2026-01-20T12:00:00.000Z',
    payload:{type:'usage_summary',executionId:'e1',promptTurnSummaries:[{unit:'credit',usage:10}]}}));
  assert.equal(ask({op:'refresh'}).status,'ok');
  const range = {from:'2026-01-20',to:'2026-01-20'};
  const snapshot = ask({op:'snapshot',...range});
  const vm = settings => buildNeonViewModel({snapshot,settings,range,refreshState:{status:'idle'},credentials:[],apiAccounts:[],
    subscriptionLedger:null,legacySubscriptions:[],modelPricing:null,exchangeRate:null,chatGptActivity:null,t3CodeGrok:null,
    appInfo:null,desktopCapabilitiesAvailable:true,filters:DEFAULT_GLOBAL_FILTERS});
  const off = vm(ask({op:'settings'}).settings);
  assert.equal(off.costBilling.kiroCreditEstimate, null);

  const saved = ask({op:'settings',input:{kiroCreditEstimation:{enabled:true}}}).settings;
  assert.deepEqual(saved.kiroCreditEstimation,{enabled:true,mode:'cache_calibrated',usdPerCredit:0.04,cacheHitRate:0.9});
  assert.deepEqual(ask({op:'settings'}).settings.kiroCreditEstimation, saved.kiroCreditEstimation, 'next process reads it back');
  for (const bad of [{cacheHitRate:1},{usdPerCredit:11}]) {
    assert.notEqual(run({op:'settings',input:{kiroCreditEstimation:bad}}).status, 0, JSON.stringify(bad));
  }
  const on = vm(ask({op:'settings'}).settings);
  // Sonnet family pinned rates at 90% cache, 15:1 input:output: $0.04 x 15.7/40 per credit.
  assert.ok(Math.abs(on.costBilling.kiroCreditEstimate.usd - 10 * 0.04 * 15.7 / 40) < 1e-12);
  assert.equal(on.costBilling.kiroCreditEstimate.label, 'Est. from Kiro credits (90% cache)');
  assert.deepEqual(on.totals, off.totals);
  assert.equal(on.models[0].tokens.total.state, 'not_provided');
});

test('Claude Code, Cursor, OpenCode and Cline histories are read under the host grants', t => {
  const {home,roaming,ask} = fixture(t);
  const at = '2026-01-20T12:00:00.000Z', ms = Date.parse(at);
  write(path.join(home,'.claude','projects','synthetic','s1.jsonl'),JSON.stringify({type:'assistant',sessionId:'s1',timestamp:at,requestId:'r1',
    message:{id:'m1',model:'claude-test',role:'assistant',usage:{input_tokens:10,output_tokens:5,cache_read_input_tokens:0,cache_creation_input_tokens:0}}}));
  const storage = path.join(roaming,'Code','User','globalStorage','saoudrizwan.claude-dev','tasks','1');
  write(path.join(storage,'ui_messages.json'),JSON.stringify([{ts:ms,type:'say',say:'api_req_started',text:JSON.stringify({tokensIn:20,tokensOut:5})}]));
  write(path.join(storage,'task_metadata.json'),JSON.stringify({model_usage:[{ts:ms,model_id:'cline-test',model_provider_id:'anthropic'}]}));
  const seed = (file,schema,sql,rows)=>{
    mkdirSync(path.dirname(file),{recursive:true});
    const db = new DatabaseSync(file);
    try { db.exec(schema); for (const row of rows) db.prepare(sql).run(...row); }
    finally { db.close(); }
  };
  seed(path.join(roaming,'Cursor','User','globalStorage','state.vscdb'),
    "CREATE TABLE ItemTable(key TEXT,value BLOB); INSERT INTO ItemTable VALUES('cursorAuth/x','synthetic-sign-in'); CREATE TABLE cursorDiskKV(key TEXT,value BLOB);",
    'INSERT INTO cursorDiskKV VALUES (?,?)',[
      ['composerData:c1',JSON.stringify({createdAt:ms,modelConfig:{modelName:'cursor-test'}})],
      ['bubbleId:c1:b1',JSON.stringify({type:2,createdAt:at,tokenCount:{inputTokens:30,outputTokens:5}})]]);
  seed(path.join(home,'.local','share','opencode','opencode.db'),
    'CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);',
    'INSERT INTO message VALUES (?,?,?,?)',[['m1','s1',ms,JSON.stringify({role:'assistant',modelID:'opencode-test',providerID:'anthropic',
      tokens:{input:40,output:5,reasoning:0,cache:{read:0,write:0}},time:{created:ms}})]]);
  const {report} = ask({op:'refresh'});
  for (const id of ['claude-code-local','cursor-local','opencode-local','cline-local']) {
    assert.equal(report.find(r=>r.collector===id)?.status,'ok',id);
  }
  const snapshot = ask({op:'snapshot',from:'2026-01-20',to:'2026-01-20'});
  assert.deepEqual(snapshot.localUsage.byModel.map(r=>[r.label,r.tokens.total.value]).sort(),
    [['claude-test',15],['cline-test',25],['cursor-test',35],['opencode-test',45]]);
  assert.doesNotMatch(JSON.stringify(snapshot),/synthetic-sign-in/);
});

test('live settings exposes persisted credential-free account profiles', t => {
  const {ask} = fixture(t);
  const {account} = ask({op:'ledger',action:'account-create',input:{provider:'openai',alias:'Synthetic desk'}});
  assert.equal(account.credentialState,'unavailable');
  assert.equal(account.enabled,true);
  assert.deepEqual(ask({op:'settings'}).accounts,[account]);
  const {account:disabled} = ask({op:'ledger',action:'account-set-enabled',input:{id:account.id,enabled:false}});
  assert.equal(disabled.enabled,false);
  assert.deepEqual(ask({op:'ledger',action:'accounts-list'}),[disabled]);
  assert.deepEqual(ask({op:'settings'}).accounts,[disabled]);
});

test('shared desktop valuation costs a live snapshot using cached FX and a saved manual override', t => {
  const {local,data,ask} = fixture(t);
  const dir = path.join(local,'hermes');
  mkdirSync(dir,{recursive:true});
  const db = new DatabaseSync(path.join(dir,'state.db'));
  const model = 'synthetic-price-model';
  const range = {from:'2026-01-20',to:'2026-01-20'};
  const retrievedAt = new Date().toISOString();
  const effectiveDate = retrievedAt.slice(0,10);
  try {
    db.exec(`CREATE TABLE sessions(id TEXT,model TEXT,started_at REAL,ended_at REAL,input_tokens INTEGER,output_tokens INTEGER,
      cache_read_tokens INTEGER,cache_write_tokens INTEGER,reasoning_tokens INTEGER,cwd TEXT);`);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?)').run('synthetic-session',model,1768910400,
      1768910460,1_000_000,1_000_000,0,0,0,'C:\\Synthetic\\priced-project');
  } finally {db.close();}
  writeFileSync(path.join(data,'exchange-rate-v1.json'),JSON.stringify({version:1,rate:89,effectiveDate,retrievedAt,
    source:'Frankfurter API (ECB reference rate)'}));
  const source = 'LiteLLM community model cost map';
  const entry = {model,source,verifiedAt:effectiveDate,input:{min:1,max:1},output:{min:3,max:3},cacheRead:{min:0,max:0}};
  writeFileSync(path.join(data,'community-model-prices-v1.json'),JSON.stringify({version:1,checkedAt:retrievedAt,entries:[entry]}));
  assert.equal(ask({op:'refresh'}).status,'ok');
  const snapshot = ask({op:'snapshot',...range});
  const vm = (current = snapshot) => buildNeonViewModel({snapshot:current,settings:ask({op:'settings'}).settings,range,
    refreshState:{status:'idle'},credentials:[],apiAccounts:[],subscriptionLedger:null,legacySubscriptions:[],
    modelPricing:ask({op:'pricing'}),exchangeRate:ask({op:'fx'}),chatGptActivity:null,t3CodeGrok:null,
    appInfo:null,desktopCapabilitiesAvailable:true,filters:DEFAULT_GLOBAL_FILTERS});
  const display = view=>[view.costBilling.apiEquivalent.estimateUsd,view.models[0].apiEquivUsd,
    view.projects.find(project=>project.attributed)?.apiEquivUsd].map(cost=>[
    formatMoney(cost,'USD',2,view.currencyProvenance), formatMoney(cost,view.currency,2,view.currencyProvenance),
  ]);
  ask({op:'settings',input:{currency:'INR'}});
  assert.deepEqual(display(vm()),Array(3).fill(['$4.00','₹356.00']));
  ask({op:'settings',input:{manualModelPrices:{[model]:{inputUsdPer1M:2,cacheReadUsdPer1M:0,
    outputUsdPer1M:5,effectiveDate}}}});
  const manual = vm();
  assert.deepEqual(display(manual),Array(3).fill(['$7.00','₹623.00']));
  assert.equal(manual.models[0].registryKind,'manual');
  assert.equal(manual.currencyProvenance.status,'cached');
  assert.equal(manual.costBilling.historicalValuation.priced,0,'current-reference prices must not manufacture historical quotes');

  // Seed attested evidence through its owner in the disposable derived DB. This
  // exercises real backend projection + shared evidence validation, not UI entry.
  const derived = new DatabaseSync(path.join(data,'usage.db'));
  try {
    const registry = openHistoricalValuation(derived);
    const evidence = {recordedAt:retrievedAt,sourceRef:'Synthetic historical pricing record',sourceDigest:'a'.repeat(64)};
    const sku = {provider:'synthetic',product:'synthetic-api',model,tier:'standard',region:'global',mode:'chat',contextBand:'basic',cacheTtl:'none'};
    const version = {...evidence,sku,sourceKind:'manual_attested',effectiveFrom:'2026-01-20T00:00:00.000Z',
      effectiveTo:'2026-01-21T00:00:00.000Z'};
    registry.addSku({...version,sourceId:'hermes-statedb',model});
    registry.addRate({...version,rates:{input:'1',output:'2',cacheRead:'0',cacheWrite:'0',reasoning:'0'}});
    registry.addFx({...evidence,effectiveDate:range.from,inrPerUsd:'80'});
  } finally {derived.close();}
  const historical = vm(ask({op:'snapshot',...range}));
  assert.equal(historical.costBilling.historicalValuation.priced,1);
  assert.equal(historical.costBilling.historicalValuation.usdNumerator,'3000000000000');
  assert.equal(historical.costBilling.historicalValuation.inrNumerator,'240000000000000000000');
  assert.deepEqual(display(historical),Array(3).fill(['$7.00','₹623.00']));
});

test('bootstrap without dates is the local calendar day; 30d and 90d stay explicit', t => {
  const {ask, run} = fixture(t);
  const boot = ask({op:'bootstrap', mode:'compact'});
  const day = boot.snapshot.metadata.range;
  assert.equal(day.from, day.to);
  assert.match(day.from, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(boot.snapshot.metadata.defaultRangeApplied, false);
  assert.equal(boot.settings.settings.refreshIntervalMinutes, 5);
  const zone = detectLocalTimeZone();
  const now = new Date();
  const today = presetRange('today', now, zone);
  const days30 = presetRange('30d', now, zone);
  const days90 = presetRange('90d', now, zone);
  assert.ok(day.from === today.from || day.from === presetRange('today', new Date(), zone).from);
  assert.equal(ask({op:'snapshot', ...days30, mode:'compact'}).metadata.range.from, days30.from);
  assert.equal(ask({op:'snapshot', ...days90, mode:'compact'}).metadata.range.to, days90.to);
  assert.equal(ask({op:'bootstrap', ...days30, mode:'compact'}).snapshot.metadata.range.from, days30.from);
  assert.notEqual(run({op:'snapshot', mode:'compact'}).status, 0);
});

test('bootstrap returns settings, pricing, fx, ledger, and snapshot from one read', t => {
  const {ask, run} = fixture(t);
  const range = {from:'2026-01-20', to:'2026-01-20'};
  const boot = ask({op:'bootstrap', ...range, mode:'compact'});
  assert.equal(boot.settings.settings.refreshIntervalMinutes, 5);
  assert.deepEqual(boot.settings.accounts, []);
  assert.equal(boot.pricing.state, 'unavailable');
  assert.ok(Array.isArray(boot.pricing.entries));
  assert.equal(boot.fx.baseCurrency, 'USD');
  assert.equal(boot.fx.quoteCurrency, 'INR');
  assert.equal(boot.fx.rate, null);
  assert.deepEqual(boot.ledger, {subscriptions:[], readings:[]});
  assert.equal(boot.snapshot.metadata.range.from, range.from);
  assert.equal(boot.snapshot.metadata.range.to, range.to);
  assert.deepEqual(ask({op:'settings'}), boot.settings);
  assert.deepEqual(ask({op:'pricing'}), boot.pricing);
  assert.deepEqual(ask({op:'fx'}), boot.fx);
  assert.deepEqual(ask({op:'ledger', action:'read', input:null}), boot.ledger);
  assert.equal(ask({op:'snapshot', ...range}).metadata.range.from, range.from);
  assert.notEqual(run({op:'bootstrap', ...range, mode:'compact', extra:true}).status, 0);
});
