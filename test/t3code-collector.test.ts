import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { T3CodeGeminiCollector } from '../src/collectors/t3code.ts';
import { loadDashboardSnapshot } from '../src/application/dashboard.ts';
import { openDatabase } from '../src/storage/db.ts';
import { ingestRecords } from '../src/storage/ingest.ts';

test('T3 Code collector reads Gemini turns without double counting cache or reasoning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aiuh-t3-'));
  const path = join(dir, 'state.sqlite');
  try {
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE orchestration_v2_projection_provider_turns
        (provider_turn_id TEXT, node_id TEXT, started_at TEXT, completed_at TEXT, payload_json TEXT, status TEXT);
      CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT, run_id TEXT);
      CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, provider TEXT, payload_json TEXT);
    `);
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?)')
      .run('run1', 'antigravity', JSON.stringify({modelSelection: {model: 'gemini-4-neon'}}));
    db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?)')
      .run('run2', 'codex', JSON.stringify({modelSelection: {model: 'gpt-6'}}));
    db.prepare('INSERT INTO orchestration_v2_projection_nodes VALUES (?,?)').run('node1','run1');
    db.prepare('INSERT INTO orchestration_v2_projection_nodes VALUES (?,?)').run('node2','run2');
    const put = db.prepare('INSERT INTO orchestration_v2_projection_provider_turns VALUES (?,?,?,?,?,?)');
    const usage = JSON.stringify({turnTokenUsage: {
      usageStatus: 'complete', inputTokens: 100, outputTokens: 50, cachedInputTokens: 30,
      reasoningTokens: 20, cacheCreationTokens: 0,
    }});
    put.run('gemini-turn','node1','2026-11-22T07:00:00Z','2026-11-22T07:01:00Z',usage,'completed');
    put.run('gemini-turn-2','node1','2026-11-22T07:10:00Z','2026-11-22T07:11:00Z',JSON.stringify({turnTokenUsage: {
      usageStatus: 'complete', inputTokens: 60, outputTokens: 40, cachedInputTokens: 15,
      reasoningTokens: 5, cacheCreationTokens: 0,
    }}),'completed');
    put.run('codex-turn','node2','2026-11-22T07:00:00Z','2026-11-22T07:01:00Z',usage,'completed');
    db.close();
    const collector = new T3CodeGeminiCollector(path);
    const first = await collector.collect({});
    const second = await collector.collect({});
    assert.equal(first.status, 'ok');
    assert.equal(first.data.length, 3);
    const sessions = first.data.filter((row) => row.grain === 'session');
    const days = first.data.filter((row) => row.grain === 'daily');
    assert.equal(sessions.length, 2);
    assert.equal(days.length, 1);
    const daily = days[0]!;
    assert.equal(daily.periodKey, '2026-11-22');
    assert.equal(daily.tokens.total.state === 'known' ? daily.tokens.total.value : null, 250);
    assert.equal(daily.tokens.cacheRead.state === 'known' ? daily.tokens.cacheRead.value : null, 45);
    assert.equal(daily.tokens.reasoning.state === 'known' ? daily.tokens.reasoning.value : null, 25);
    assert.equal(daily.model.state === 'known' ? daily.model.value : null, 'gemini-4-neon');
    assert.deepEqual(first.data.map((row) => row.rawHash), second.data.map((row) => row.rawHash));
    const derived = openDatabase({file: ':memory:'});
    try {
      const options = {now: () => new Date('2026-11-22T09:30:00Z'), timeZone: 'UTC'};
      const collectContext = {timeZone: 'UTC'};
      const sessionIds = () => loadDashboardSnapshot(derived.db, {rolling24h: true}, options)
        .localUsage.recentSessions?.map(row => row.sessionId).sort();
      ingestRecords(derived.db, (await collector.collect(collectContext)).data);
      assert.deepEqual(sessionIds(), ['gemini-turn', 'gemini-turn-2']);
      const corrected = new DatabaseSync(path);
      try {
        corrected.prepare('UPDATE orchestration_v2_projection_provider_turns SET started_at = ? WHERE provider_turn_id = ?')
          .run('2026-11-20T07:00:00Z', 'gemini-turn');
      } finally { corrected.close(); }
      ingestRecords(derived.db, (await collector.collect(collectContext)).data);
      assert.deepEqual(sessionIds(), ['gemini-turn', 'gemini-turn-2'], 'a start correction does not drop a turn that still ends on the local day');
      const day = loadDashboardSnapshot(derived.db, {from: '2026-11-22', to: '2026-11-22'}, options);
      assert.deepEqual(day.localUsage.byAgent[0]?.tokens.total, {state: 'known', value: 250});
    } finally { derived.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
