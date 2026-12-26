import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {getT3CodeGrokActivity} from '../src/desktop/t3code-grok-activity.ts';

const withDb=(run:(filename:string)=>void)=>{
  const dir=mkdtempSync(join(tmpdir(),'aiuh-grok-meta-'));
  try{
    const filename=join(dir,'state.sqlite');
    const db=new DatabaseSync(filename);
    try{
      db.exec(`CREATE TABLE orchestration_v2_projection_provider_turns
        (provider_turn_id TEXT,node_id TEXT,started_at TEXT,completed_at TEXT,payload_json TEXT,status TEXT);
        CREATE TABLE orchestration_v2_projection_nodes(node_id TEXT,run_id TEXT);
        CREATE TABLE orchestration_v2_projection_runs(run_id TEXT,provider TEXT,payload_json TEXT)`);
      const runs=db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?)');
      const nodes=db.prepare('INSERT INTO orchestration_v2_projection_nodes VALUES (?,?)');
      const turns=db.prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?,?,?,?,?,?)');
      for(const [i,provider,model,usage] of [
        [1,'grok','grok-4.6',{usageStatus:'unavailable',hasSubagents:false}],
        [2,'grok','grok-4.7',{usageStatus:'unavailable',hasSubagents:true}],
        [3,'grok','grok-4.7',{usageStatus:'complete',inputTokens:180,outputTokens:60,cachedInputTokens:50}],
        [4,'antigravity','gemini-4-neon',{usageStatus:'complete',inputTokens:900,outputTokens:200}],
        [5,'codex','gpt-6.2-sol',{usageStatus:'complete',inputTokens:800,outputTokens:100}],
        [6,'grok','grok-4.7',{usageStatus:'unavailable'}],
      ] as const){
        runs.run('run'+i,provider,JSON.stringify({modelSelection:{model},'privatePrompt':'should-not-leak'}));
        nodes.run('node'+i,'run'+i);
        turns.run('turn'+i,'node'+i,'2026-11-22T07:00:00Z','2026-11-22T07:01:00Z',
          JSON.stringify({turnTokenUsage:usage,secretPayload:'private-chat-must-not-leak'}),'completed');
      }
      // Not a completed turn: never include.
      turns.run('ignored','node1',null,null,JSON.stringify({turnTokenUsage:{usageStatus:'complete',inputTokens:999,outputTokens:999}}),'cancelled');
    }finally{db.close();}
    run(filename);
  }finally{rmSync(dir,{recursive:true,force:true});}
};
test('Grok-only read model counts completed T3Code turns without fabricating unavailable tokens',()=>{
  withDb(filename=>{
    const before=new DatabaseSync(filename,{readOnly:true});
    const countBefore=before.prepare('SELECT COUNT(*) AS n FROM orchestration_v2_projection_provider_turns').get()!['n'];
    before.close();
    const result=getT3CodeGrokActivity(filename,()=>new Date('2026-11-23T10:00:00Z'));
    assert.equal(result.status,'ok');
    assert.equal(result.completedTurns,4);
    assert.equal(result.turnsWithoutTokenData,3);
    assert.deepEqual(result.models.map(x=>[x.model,x.completedTurns,x.turnsWithoutTokenData]),
      [['grok-4.7',3,2],['grok-4.6',1,1]]);
    assert.equal(result.models[0]?.reportedTotalTokens,undefined);
    assert.equal(result.models[1]?.reportedTotalTokens,undefined);
    assert.equal(result.models[0]?.lastCompletedAt,'2026-11-22T07:01:00.000Z');
    const serialized=JSON.stringify(result);
    assert.equal(serialized.includes('private-chat-must-not-leak'),false);
    assert.equal(serialized.includes('should-not-leak'),false);
    const after=new DatabaseSync(filename,{readOnly:true});
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM orchestration_v2_projection_provider_turns').get()!['n'],countBefore);
    assert.equal(after.prepare('PRAGMA integrity_check').get()!['integrity_check'],'ok');
    after.close();
  });
});
test('known token totals are shown only when every turn has numeric usage, no double count of cache',()=>{
  withDb(filename=>{
    const db=new DatabaseSync(filename);
    db.prepare(`UPDATE orchestration_v2_projection_provider_turns
      SET payload_json=? WHERE provider_turn_id IN ('turn2','turn6')`).run(
      JSON.stringify({turnTokenUsage:{usageStatus:'complete',inputTokens:100,outputTokens:50,cachedInputTokens:40}}));
    db.close();
    const result=getT3CodeGrokActivity(filename);
    assert.equal(result.models[0]?.reportedTotalTokens,540); // 180+60+100+50+100+50
    assert.equal(result.models[0]?.turnsWithoutTokenData,0);
    assert.equal(result.models[1]?.reportedTotalTokens,undefined);
  });
});
test('missing and malformed local state fail closed without manufacturing activity',()=>{
  const absent=getT3CodeGrokActivity(join(tmpdir(),'this-file-should-not-exist-grok.sqlite'));
  assert.equal(absent.status,'db_missing');
  assert.equal(absent.completedTurns,0);
  const dir=mkdtempSync(join(tmpdir(),'aiuh-grok-malformed-'));
  try{
    const p=join(dir,'invalid.sqlite');
    const db=new DatabaseSync(p);db.close();
    const result=getT3CodeGrokActivity(p);
    assert.equal(result.status,'unavailable');
    assert.deepEqual(result.models,[]);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
