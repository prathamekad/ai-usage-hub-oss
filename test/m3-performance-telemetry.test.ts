/**
 * Sprint 1 M3.2 Behavioral, Statistical, Incremental & Privacy Regression Suite.
 *
 * All expected values (TTFT, visible output TPS, E2E latency, raw-sample
 * P50/P95, compaction counts, privacy stripping) are constructed independently
 * of implementation code.
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadDashboardSnapshot } from '../src/application/dashboard.ts';
import { syncAntigravityPerformance } from '../src/collectors/perf/antigravity-perf.ts';
import { syncCodexPerformance } from '../src/collectors/perf/codex-perf.ts';
import { syncHermesPerformance } from '../src/collectors/perf/hermes-perf.ts';
import { runPerformanceSync } from '../src/collectors/perf/sync.ts';
import { defaultDesktopSettings } from '../src/desktop/settings.ts';
import {
  DEFAULT_GLOBAL_FILTERS,
  buildNeonViewModel,
} from '../src/desktop/shared/neon-adapter.ts';
import { percentileRaw } from '../src/desktop/shared/perf-analytics.ts';
import { appliedMigrations, migrate, openDatabase } from '../src/storage/db.ts';
import { loadPerformanceEvents } from '../src/storage/perf-store.ts';
import type { StoredPerformanceEvent } from '../src/storage/perf-store.ts';
import { MIGRATIONS } from '../src/storage/schema.ts';
import { dashboardSnapshot, usageSummary } from './helpers/dashboard.ts';

// Minimal protobuf encoder for independent Antigravity fixture construction
const encodeVarint = (n: number | bigint): Uint8Array => {
  let v = typeof n === 'bigint' ? n : BigInt(n);
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return new Uint8Array(out);
};
const tagVarint = (field: number, v: number | bigint): Uint8Array =>
  new Uint8Array([...encodeVarint((field << 3) | 0), ...encodeVarint(v)]);
const tagBytes = (field: number, bytes: Uint8Array): Uint8Array =>
  new Uint8Array([...encodeVarint((field << 3) | 2), ...encodeVarint(bytes.length), ...bytes]);
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const len = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
};
const encodeDur = (sec: number, nanos: number): Uint8Array => concat(tagVarint(1, sec), tagVarint(2, nanos));

test('M3.2 preserves schema_migrations 1-8 while safely adding performance_events on v8 DBs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-m3-compat-'));
  const file = path.join(dir, 'usage.db');
  try {
    const raw = new DatabaseSync(file);
    migrate(raw, MIGRATIONS);
    raw.close();

    const handle = openDatabase({ file });
    try {
      assert.deepEqual(appliedMigrations(handle.db), [1, 2, 3, 4, 5, 6, 7, 8]);
      const tables = handle.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const names = tables.map((t) => t.name);
      assert.ok(names.includes('performance_events'));
      assert.ok(names.includes('perf_sync_watermarks'));
    } finally {
      handle.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M3.2 Antigravity protobuf adapter extracts exact TTFT, generation duration, TPS, context window and skips unchanged files', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-m3-agy-'));
  const agyDir = path.join(dir, 'conversations');
  mkdirSync(agyDir, { recursive: true });
  const convDbPath = path.join(agyDir, '11111111-2222-3333-4444-555555555555.db');
  const appDbPath = path.join(dir, 'hub.db');

  try {
    const src = new DatabaseSync(convDbPath);
    src.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    // Step 5: t1 = 1795000000s, t6 = 1795000005.5s, t7 = 1795000008.0s
    const stepMeta = concat(
      tagBytes(1, encodeDur(1795000000, 0)),
      tagBytes(6, encodeDur(1795000005, 500_000_000)),
      tagBytes(7, encodeDur(1795000008, 0)),
    );
    src.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(5, stepMeta);

    // Gen 0: TTFT = 5.5s, GenDuration = 2.5s, visibleOutput = 250 tokens -> exact 100.0 tok/s, E2E = 8.0s
    const usage = concat(
      tagVarint(1, 1001),
      tagVarint(2, 10_000), // uncached input
      tagVarint(3, 350),    // full output
      tagVarint(5, 40_000), // cache read
      tagVarint(9, 100),    // reasoning
      tagVarint(10, 250),   // visible output
    );
    const ctx = tagBytes(10, concat(tagVarint(1, 64_000), tagVarint(4, 512_000)));
    const g = concat(
      tagVarint(3, 1001),
      tagBytes(4, usage),
      tagBytes(9, ctx),
      tagBytes(11, encodeDur(5, 500_000_000)), // TTFT 5500ms
      tagBytes(12, encodeDur(2, 500_000_000)), // Gen 2500ms
      tagBytes(19, new TextEncoder().encode('gemini-4-neon')),
    );
    const top = concat(
      tagBytes(1, g),
      tagBytes(2, encodeVarint(5)), // packed varint index = [5]
    );
    src.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, top);
    src.close();

    const handle = openDatabase({ file: appDbPath });
    try {
      const first = syncAntigravityPerformance(handle.db, { conversationsDir: agyDir, timeZone: 'UTC' });
      assert.equal(first.filesScanned, 1);
      assert.equal(first.filesSkipped, 0);
      assert.equal(first.inserted, 1);

      // Incremental second pass must skip unchanged DB completely
      const second = syncAntigravityPerformance(handle.db, { conversationsDir: agyDir, timeZone: 'UTC' });
      assert.equal(second.filesScanned, 0);
      assert.equal(second.filesSkipped, 1);
      assert.equal(second.inserted, 0);

      const rows = loadPerformanceEvents(handle.db);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.model, 'gemini-4-neon');
      assert.equal(rows[0]!.provider, 'google');
      assert.equal(rows[0]!.ttftMs, 5500);
      assert.equal(rows[0]!.generationDurationMs, 2500);
      assert.equal(rows[0]!.e2eLatencyMs, 8000);
      assert.equal(rows[0]!.visibleOutputTokens, 250);
      assert.equal(rows[0]!.reasoningTokens, 100);
      assert.equal(rows[0]!.contextUsedTokens, 64_000);
      assert.equal(rows[0]!.contextWindowTokens, 512_000);
    } finally {
      handle.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M3.2 Codex JSONL adapter excludes tool execution spans from generation duration & isolates reasoning tokens', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-m3-codex-'));
  const sessDir = path.join(dir, '2026', '11', '20');
  mkdirSync(sessDir, { recursive: true });
  const jsonlPath = path.join(sessDir, 'rollout-1.jsonl');
  const appDbPath = path.join(dir, 'hub.db');

  const lines = [
    JSON.stringify({ timestamp: '2026-11-20T10:00:00.000Z', type: 'session_meta', payload: { id: 'sess-codex-1', cwd: 'C:\\Work\\alpha-repo', model_provider: 'openai', context_window: 258400 } }),
    JSON.stringify({ timestamp: '2026-11-20T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 'turn-1', model: 'gpt-6.2-sol', effort: 'high' } }),
    JSON.stringify({ timestamp: '2026-11-20T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1', started_at: 1795168801 } }),
    JSON.stringify({ timestamp: '2026-11-20T10:00:02.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', started_at_ms: 1795168801500, completed_at_ms: 1795168802000, item: { type: 'UserMessage', content: 'SECRET_PROMPT_DO_NOT_STORE' } } }),
    // Segment 1: UserMessage end 1795168802000 -> Reasoning (800ms) -> AgentMessage starts 1795168803200 (TTFT=1200ms) -> ends 1795168804400 (gen=1200ms) -> token_usage at +100ms (E2E=2500ms)
    JSON.stringify({ timestamp: '2026-11-20T10:00:03.100Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', started_at_ms: 1795168802200, completed_at_ms: 1795168803000, item: { type: 'Reasoning' } } }),
    JSON.stringify({ timestamp: '2026-11-20T10:00:04.400Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', started_at_ms: 1795168803200, completed_at_ms: 1795168804400, item: { type: 'AgentMessage' } } }),
    JSON.stringify({ timestamp: '2026-11-20T10:00:04.500Z', type: 'token_usage_record', payload: { turn_id: 'turn-1', usage: { input_tokens: 10000, cached_input_tokens: 6000, output_tokens: 300, reasoning_output_tokens: 60, total_tokens: 10300 } } }),
    // Slow CommandExecution (8000ms) must NOT inflate next LLM generation duration or E2E latency
    JSON.stringify({ timestamp: '2026-11-20T10:00:12.600Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', started_at_ms: 1795168804600, completed_at_ms: 1795168812600, item: { type: 'CommandExecution', command: 'npm test' } } }),
    // Segment 2: AgentMessage 1795168813100 -> 1795168813600 (500ms gen, 500ms TTFT) -> token_usage at 1795168813700 (E2E=1100ms), 100 visible tokens -> 200 tok/s
    JSON.stringify({ timestamp: '2026-11-20T10:00:13.600Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', started_at_ms: 1795168813100, completed_at_ms: 1795168813600, item: { type: 'AgentMessage' } } }),
    JSON.stringify({ timestamp: '2026-11-20T10:00:13.700Z', type: 'token_usage_record', payload: { turn_id: 'turn-1', usage: { input_tokens: 11000, cached_input_tokens: 8000, output_tokens: 100, reasoning_output_tokens: 0, total_tokens: 11100 } } }),
  ].join('\n');

  try {
    writeFileSync(jsonlPath, lines, 'utf8');
    const handle = openDatabase({ file: appDbPath });
    try {
      const first = syncCodexPerformance(handle.db, { sessionsDir: path.join(dir), timeZone: 'UTC' });
      assert.equal(first.inserted, 2);

      const events = loadPerformanceEvents(handle.db);
      const seg1 = events.find((e) => e.eventSeq === 'seg:1')!;
      const seg2 = events.find((e) => e.eventSeq === 'seg:2')!;
      assert.equal(seg1.projectId, 'alpha-repo');
      assert.equal(seg1.reasoningEffort, 'high');
      assert.equal(seg1.attribution?.parserId, 'codex-segment');
      assert.equal(seg1.attribution?.parserVersion, '2.0.0');
      assert.equal(seg1.attribution?.evidenceClass, 'segment_setting');
      assert.equal(seg1.attribution?.role, null);
      assert.equal(seg1.ttftMs, 1200);
      assert.equal(seg1.reasoningDurationMs, 800);
      assert.equal(seg1.generationDurationMs, 1200);
      assert.equal(seg1.visibleOutputTokens, 240, 'Codex output_tokens includes reasoning -> subtract reasoning');
      assert.equal(seg1.reasoningTokens, 60);
      assert.equal(seg1.e2eLatencyMs, 2500);
      assert.equal(seg1.contextWindowTokens, 258400);

      assert.equal(seg2.ttftMs, 500);
      assert.equal(seg2.generationDurationMs, 500);
      assert.equal(seg2.e2eLatencyMs, 1100, '8s CommandExecution between calls must not inflate Segment 2 E2E latency');
      assert.equal(seg2.visibleOutputTokens, 100);

      // Verify zero prompt leakage
      const serialized = JSON.stringify(events);
      assert.equal(serialized.includes('SECRET_PROMPT_DO_NOT_STORE'), false);
    } finally {
      handle.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M3.2 Hermes adapter extracts turn completion E2E latency & compaction without fabricating TTFT/TPS or storing message content', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-m3-hermes-'));
  const hermesPath = path.join(dir, 'state.db');
  const appDbPath = path.join(dir, 'hub.db');

  try {
    const hdb = new DatabaseSync(hermesPath);
    hdb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT, billing_provider TEXT, profile_name TEXT, started_at REAL, ended_at REAL, api_call_count INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL, compacted INTEGER DEFAULT 0);
    `);
    hdb.prepare("INSERT INTO sessions VALUES ('h-sess-1', 'grok-4.20', 'xai', 'personal-jio', 1795000000, 1795003600, 5)").run();
    const insMsg = hdb.prepare('INSERT INTO messages (session_id, role, content, timestamp, compacted) VALUES (?, ?, ?, ?, ?)');
    insMsg.run('h-sess-1', 'user', 'CONFIDENTIAL_HERMES_PROMPT', 1795000010.0, 1);
    insMsg.run('h-sess-1', 'assistant', 'reply 1', 1795000012.5, 1); // +2500ms valid turn
    insMsg.run('h-sess-1', 'tool', 'tool out', 1795000015.0, 0);
    insMsg.run('h-sess-1', 'assistant', 'reply 2', 1795000021.0, 0); // +6000ms valid turn
    // Laptop sleep gap (1800s = 1.8M ms > 600s cap) + clock jump (-5s)
    insMsg.run('h-sess-1', 'user', 'after sleep', 1795000030.0, 0);
    insMsg.run('h-sess-1', 'assistant', 'woke up', 1795001830.0, 0);
    insMsg.run('h-sess-1', 'user', 'clock skew', 1795002000.0, 0);
    insMsg.run('h-sess-1', 'assistant', 'backwards', 1795001995.0, 0);
    hdb.close();

    const handle = openDatabase({ file: appDbPath });
    try {
      const report = syncHermesPerformance(handle.db, { hermesDbPath: hermesPath, timeZone: 'UTC' });
      assert.equal(report.inserted, 2, 'only valid <=600s positive turns produce latency rows');

      const events = loadPerformanceEvents(handle.db);
      assert.equal(events.length, 2);
      for (const e of events) {
        assert.equal(e.measurementKind, 'turn_completion');
        assert.equal(e.ttftMs, null, 'Hermes must NEVER fabricate TTFT');
        assert.equal(e.generationDurationMs, null, 'Hermes must NEVER fabricate streaming TPS duration');
        assert.equal(e.visibleOutputTokens, null);
        assert.equal(e.account, 'personal-jio');
      }
      assert.deepEqual(events.map((e) => e.e2eLatencyMs).sort((a, b) => (a ?? 0) - (b ?? 0)), [2500, 6000]);
      const compactedSum = events.reduce((s, e) => s + (e.compactedCount ?? 0), 0);
      assert.equal(compactedSum, 2, 'session compacted message count reconciled once');
      assert.equal(JSON.stringify(events).includes('CONFIDENTIAL_HERMES_PROMPT'), false);

      const snapshot = loadDashboardSnapshot(handle.db, { from: '2026-11-18', to: '2026-11-25' });
      assert.equal((snapshot.localUsage.performanceEvents ?? []).length, 2);
    } finally {
      handle.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M3.2 ViewModel computes P50/P95 from raw samples (never averaged percentiles) and preserves source honesty under filters', () => {
  const mkEvent = (over: Partial<StoredPerformanceEvent> & { naturalKey: string }): StoredPerformanceEvent => ({
    id: 1,
    sourceId: 'antigravity-perf',
    agent: 'antigravity',
    provider: 'google',
    account: null,
    projectId: null,
    sessionKey: 's1',
    eventSeq: over.naturalKey,
    model: 'gemini-4-neon',
    reasoningEffort: null,
    periodKey: '2026-11-20',
    startedAt: '2026-11-20T10:00:00.000Z',
    completedAt: '2026-11-20T10:00:01.000Z',
    measurementKind: 'streaming_generation',
    ttftMs: 100,
    reasoningDurationMs: null,
    generationDurationMs: 1000,
    e2eLatencyMs: 1000,
    visibleOutputTokens: 100,
    reasoningTokens: 0,
    inputTokens: 1000,
    cacheReadTokens: 0,
    contextUsedTokens: 1000,
    contextWindowTokens: 10000,
    compactedCount: null,
    apiCallCount: 1,
    provenance: 'local_protobuf',
    confidence: 'high',
    rawHash: 'hash',
    updatedAt: '2026-11-20T10:00:01.000Z',
    ...over,
  });

  // Day 1 has 1 slow sample (e2e=5000ms), Day 2 has 5 fast samples (e2e=100ms,1000ms x4).
  // Mean of daily P95s would be (5000 + 1000)/2 = 3000ms; raw sample P95 of [100, 1000, 1000, 1000, 1000, 5000] = 1000ms (index floor(5*0.95)=4)!
  const perfEvents: StoredPerformanceEvent[] = [
    mkEvent({ naturalKey: 'ag1', periodKey: '2026-11-19', e2eLatencyMs: 5000, ttftMs: 2000, visibleOutputTokens: 200, generationDurationMs: 2000 }), // 100 tok/s
    mkEvent({ naturalKey: 'ag2', periodKey: '2026-11-20', e2eLatencyMs: 100, ttftMs: 50, visibleOutputTokens: 100, generationDurationMs: 1000 }),
    mkEvent({ naturalKey: 'ag3', periodKey: '2026-11-20', e2eLatencyMs: 1000, ttftMs: 500, visibleOutputTokens: 100, generationDurationMs: 1000 }),
    mkEvent({ naturalKey: 'ag4', periodKey: '2026-11-20', e2eLatencyMs: 1000, ttftMs: 500, visibleOutputTokens: 100, generationDurationMs: 1000 }),
    mkEvent({ naturalKey: 'ag5', periodKey: '2026-11-20', e2eLatencyMs: 1000, ttftMs: 500, visibleOutputTokens: 100, generationDurationMs: 1000 }),
    mkEvent({ naturalKey: 'ag6', periodKey: '2026-11-20', e2eLatencyMs: 1000, ttftMs: 500, visibleOutputTokens: 100, generationDurationMs: 1000 }),
    // Plus 1 Hermes turn-completion event (no TTFT, no TPS!)
    mkEvent({
      naturalKey: 'he1',
      sourceId: 'hermes-perf',
      agent: 'hermes',
      provider: 'xai',
      model: 'grok-4.20',
      account: 'personal-acc',
      periodKey: '2026-11-20',
      measurementKind: 'turn_completion',
      ttftMs: null,
      generationDurationMs: null,
      visibleOutputTokens: null,
      e2eLatencyMs: 4000,
      compactedCount: 3,
      contextUsedTokens: null,
      contextWindowTokens: null,
      provenance: 'local_sqlite',
    }),
  ];

  // Filter strictly to antigravity: weighted TPS = 700 tokens / 7.0s = 100.0 tok/s, raw P95 E2E = 1000ms (index 4 of 6)
  const agyVm = buildNeonViewModel({
    snapshot: dashboardSnapshot({ localUsage: usageSummary({ performanceEvents: perfEvents }) }),
    settings: defaultDesktopSettings({ offline: false }),
    range: { from: '2026-11-18', to: '2026-11-21' },
    refreshState: { status: 'ok' },
    credentials: [],
    apiAccounts: [],
    subscriptionLedger: { subscriptions: [], readings: [] },
    legacySubscriptions: [],
    modelPricing: null,
    chatGptActivity: null,
    t3CodeGrok: null,
    appInfo: null,
    desktopCapabilitiesAvailable: true,
    filters: { ...DEFAULT_GLOBAL_FILTERS, agent: 'antigravity' },
  });

  assert.equal(agyVm.performance.streamingMetricsAvailable, true);
  assert.equal(agyVm.performance.tokensPerSecond.text, '100.0 tok/s');
  assert.equal(agyVm.performance.e2eP95Ms, percentileRaw([100, 1000, 1000, 1000, 1000, 5000], 95));
  assert.equal(agyVm.performance.e2eP95Ms, 1000, 'Must compute quantile over raw array, not average of daily P95s (3000ms)');
  assert.equal(agyVm.performance.ttftP50Ms, 500);
  assert.equal(agyVm.performance.compactionCount, 0);

  // Filter strictly to hermes: streamingMetricsAvailable MUST be false & TTFT/TPS must say Unavailable!
  const hermesVm = buildNeonViewModel({
    snapshot: dashboardSnapshot({ localUsage: usageSummary({ performanceEvents: perfEvents }) }),
    settings: { ...defaultDesktopSettings({ offline: false }), privacyRedaction: true },
    range: { from: '2026-11-18', to: '2026-11-21' },
    refreshState: { status: 'ok' },
    credentials: [],
    apiAccounts: [],
    subscriptionLedger: { subscriptions: [], readings: [] },
    legacySubscriptions: [],
    modelPricing: null,
    chatGptActivity: null,
    t3CodeGrok: null,
    appInfo: null,
    desktopCapabilitiesAvailable: true,
    filters: { ...DEFAULT_GLOBAL_FILTERS, agent: 'hermes' },
  });

  assert.equal(hermesVm.performance.streamingMetricsAvailable, false);
  assert.equal(hermesVm.performance.latencyMetricsAvailable, true);
  assert.equal(hermesVm.performance.tokensPerSecond.text, 'Unavailable');
  assert.equal(hermesVm.performance.timeToFirstToken.text, 'Unavailable');
  assert.equal(hermesVm.performance.e2eP50Ms, 4000);
  assert.equal(hermesVm.performance.compactionCount, 3);
  assert.equal(hermesVm.performance.recentSessions[0]?.displaySessionId.includes('s1'), false, 'privacyRedaction must redact session key');
});

test('M3.2 runPerformanceSync runs safely on empty isolated home with zero crashes', () => {
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'aiuh-m3-empty-'));
  const appDbPath = path.join(emptyHome, 'hub.db');
  try {
    const handle = openDatabase({ file: appDbPath });
    try {
      const res = runPerformanceSync(handle.db, { context: { home: emptyHome } });
      assert.equal(res.totalInserted, 0);
      assert.equal(res.totalUpdated, 0);
      assert.equal(existsSync(appDbPath), true);
    } finally {
      handle.close();
    }
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }
});
