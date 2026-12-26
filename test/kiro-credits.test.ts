/**
 * End to end: Kiro session files -> collector -> SQLite store -> summaries,
 * compare export and the unified CLI. Kiro credits must stay in their own
 * `credits` lane and never reach a USD total.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { known, notApplicable, notProvided, unknown } from '../src/domain/availability.ts';
import { usd } from '../src/domain/cost.ts';
import type { UsageRecord } from '../src/domain/records.ts';
import { withQuotaHash } from '../src/domain/records.ts';
import { tokenCounts } from '../src/domain/tokens.ts';
import { KiroLocalCollector } from '../src/collectors/kiro/collector.ts';
import { KiroCreditsQuotaCollector } from '../src/collectors/kiro/quota.ts';
import { openDatabase } from '../src/storage/db.ts';
import { ingestRecords } from '../src/storage/ingest.ts';
import { ingestQuotaSnapshots } from '../src/storage/provider-ingest.ts';
import { loadProviderState } from '../src/storage/provider-query.ts';
import { loadObservations, summarize } from '../src/storage/query.ts';
import {
  buildCompareReport,
  findPii,
  loadSensitiveIdentifiers,
  openUsageStoreReadOnly,
  serializeCompareReport,
} from '../src/application/export-compare.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_NAME = 'SYNTHETIC-kiro-workspace';
const RECORDED_AT = '2026-03-01T00:00:00.000Z';

const jsonl = (entries: readonly unknown[]): string => `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;

const usageSummary = (executionId: string, timestamp: string, credits: number) => ({
  timestamp,
  payload: { type: 'usage_summary', executionId, promptTurnSummaries: [{ unit: 'credit', usage: credits }], elapsedTime: 1000 },
});

const creditSplit = (timestamp: string, main: number, delegated: number, auxiliary: number) => ({
  timestamp,
  payload: { type: 'session_metadata', key: 'creditSplit', value: { main, delegated, auxiliary } },
});

/** USD usage from another agent on the same day, to prove credits never mix into it. */
const claudeRecord: UsageRecord = {
  sourceId: 'ccusage',
  collectorId: 'ccusage',
  collectorPriority: 20,
  agent: 'claude',
  provider: unknown(),
  channel: notProvided(),
  model: notApplicable(),
  account: notProvided(),
  grain: 'daily',
  periodKey: '2026-02-10',
  sessionId: notProvided(),
  project: null,
  tokens: tokenCounts({ input: known(100), output: known(50), total: known(150) }),
  actualCost: null,
  estimatedCost: usd('estimated', 0.5, 'estimated', 'medium'),
  provenance: 'reconstructed_local',
  confidence: 'high',
  timestamps: { recordedAt: RECORDED_AT },
  rawHash: 'claude-2026-02-10',
};

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly dbFile: string;
  cleanup(): void;
}

const fixture = async (): Promise<Fixture> => {
  const root = mkdtempSync(path.join(tmpdir(), 'aiuh-kiro-e2e-'));
  const home = path.join(root, 'home');
  const writeSession = (sessionId: string, events: readonly unknown[]): void => {
    const directory = path.join(home, '.kiro', 'sessions', 'a1b2c3d4e5f60718', sessionId);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'session.json'), JSON.stringify({
      modelId: 'claude-sonnet-4.5',
      workspacePaths: [path.join(home, 'Projects', WORKSPACE_NAME)],
      createdAt: '2026-02-10T08:00:00.000Z',
      lastModifiedAt: '2026-02-10T12:00:00.000Z',
    }));
    writeFileSync(path.join(directory, 'messages.jsonl'), jsonl(events));
  };
  writeSession('sess_11111111-aaaa-4bbb-8ccc-000000000001', [
    usageSummary('e1', '2026-02-10T08:00:05.000Z', 100),
    usageSummary('e2', '2026-02-10T08:05:05.000Z', 35.4),
    creditSplit('2026-02-10T08:06:00.000Z', 500, 0, 0),
  ]);
  writeSession('sess_22222222-aaaa-4bbb-8ccc-000000000002', [creditSplit('2026-02-11T09:00:00.000Z', 3, 1, 0.5)]);

  const history = await new KiroLocalCollector({ recordedAt: RECORDED_AT }).collect({ home, timeZone: 'UTC' });
  assert.equal(history.status, 'ok');
  const quota = await new KiroCreditsQuotaCollector({ now: () => new Date(RECORDED_AT) }).collect({ home });
  assert.equal(quota.status, 'ok');

  const dbFile = path.join(root, 'usage.db');
  const handle = openDatabase({ file: dbFile });
  try {
    ingestRecords(handle.db, [...history.data, claudeRecord]);
    ingestQuotaSnapshots(handle.db, quota.data);
  } finally {
    handle.close();
  }
  return { root, home, dbFile, cleanup: () => rmSync(root, { recursive: true, force: true }) };
};

const isolatedEnv = (root: string): NodeJS.ProcessEnv => ({
  PATH: process.env['PATH'] ?? '',
  SYSTEMROOT: process.env['SYSTEMROOT'] ?? '',
  USERPROFILE: path.join(root, 'cli-home'),
  HOME: path.join(root, 'cli-home'),
  TMP: root,
  TEMP: root,
  AI_USAGE_HUB_TIMEZONE: 'UTC',
});

test('stored Kiro rows keep currency CREDITS and a hashed project after a SQLite round trip', async () => {
  const store = await fixture();
  try {
    const handle = openDatabase({ file: store.dbFile });
    try {
      const kiro = loadObservations(handle.db, { agents: ['kiro'] });
      assert.equal(kiro.length, 4, 'one daily and one session row per session');
      for (const row of kiro) {
        assert.equal(row.actualCost?.currency, 'CREDITS');
        assert.equal(row.estimatedCost, null);
        assert.equal(row.tokens.total.state, 'not_provided');
        assert.match(row.project?.projectId ?? '', /^p_[0-9a-f]{16}$/);
      }
      const raw = JSON.stringify(handle.db.prepare('SELECT * FROM usage_observations').all());
      assert.equal(raw.includes(store.home.replace(/\\/g, '\\\\')), false, 'no raw workspace path is stored');
      const claude = loadObservations(handle.db, { agents: ['claude'] });
      assert.equal(claude[0]?.estimatedCost?.currency, 'USD');
    } finally {
      handle.close();
    }
  } finally {
    store.cleanup();
  }
});

test('summarize reports Kiro credits separately and never in the USD totals', async () => {
  const store = await fixture();
  try {
    const handle = openDatabase({ file: store.dbFile });
    try {
      const summary = summarize(handle.db, {}, () => RECORDED_AT, 'UTC');
      const kiro = summary.byAgent.find((row) => row.key === 'kiro')!;
      assert.deepEqual(kiro.credits, known(135.4 + 4.5), 'completed turns of one session plus the live split of the other');
      assert.deepEqual(kiro.actualCostUsd, notProvided());
      assert.deepEqual(kiro.estimatedCostUsd, notProvided());
      assert.equal(kiro.tokens.total.state, 'not_provided');

      const claude = summary.byAgent.find((row) => row.key === 'claude')!;
      assert.deepEqual(claude.estimatedCostUsd, known(0.5));
      assert.deepEqual(claude.credits, notProvided());

      const day = summary.byDay.find((row) => row.key === '2026-02-10')!;
      assert.deepEqual(day.estimatedCostUsd, known(0.5), 'credits on the same day do not change its USD cost');
      assert.deepEqual(day.actualCostUsd, notProvided());
      assert.deepEqual(day.credits, known(135.4));

      assert.deepEqual(summary.byModel.find((row) => row.key === 'claude-sonnet-4.5')?.credits, known(135.4 + 4.5));
      const project = summary.byProject.find((row) => row.label === WORKSPACE_NAME)!;
      assert.match(project.key, /^p_[0-9a-f]{16}$/);
      assert.deepEqual(project.credits, known(135.4 + 4.5));
      assert.deepEqual(summary.bySession.find((row) => row.key === 'sess_22222222-aaaa-4bbb-8ccc-000000000002')?.credits, known(4.5));

      for (const slice of (summary.observations ?? []).filter((entry) => entry.agent === 'kiro')) {
        assert.equal(slice.credits?.state, 'known');
        assert.deepEqual(slice.actualCostUsd, notProvided());
        assert.deepEqual(slice.estimatedCostUsd, notProvided());
      }
      const session = summary.recentSessions?.find((row) => row.sessionId === 'sess_11111111-aaaa-4bbb-8ccc-000000000001')!;
      assert.deepEqual(session.credits, known(135.4));
      assert.deepEqual(session.actualCostUsd, notProvided());
      assert.deepEqual(session.models, ['claude-sonnet-4.5']);
    } finally {
      handle.close();
    }
  } finally {
    store.cleanup();
  }
});

test('the compare export carries Kiro credits apart from USD and passes the zero-PII check', async () => {
  const store = await fixture();
  try {
    const db = openUsageStoreReadOnly(store.dbFile);
    let text: string;
    try {
      const report = buildCompareReport(db, { range: { from: '2026-02-10', to: '2026-02-11', days: 2 }, timeZone: 'UTC', now: new Date(RECORDED_AT) });
      const kiro = report.byAgent.find((row) => row.agent === 'kiro')!;
      assert.equal(kiro.credits, 139.9);
      assert.equal(kiro.actualCostUsd, null);
      assert.equal(kiro.estimatedCostUsd, null);
      assert.equal(kiro.totalTokens, 0);
      assert.equal(kiro.activeDays, 2, 'credit-only days count as active');
      const claude = report.byAgent.find((row) => row.agent === 'claude')!;
      assert.equal(claude.estimatedCostUsd, 0.5);
      assert.equal(claude.credits, null);
      assert.equal(report.totals.estimatedCostUsd, 0.5);
      assert.equal(report.totals.credits, 139.9);
      assert.deepEqual(report.daily.map((row) => [row.date, row.credits, row.estimatedCostUsd]), [['2026-02-10', 135.4, 0.5], ['2026-02-11', 4.5, null]]);
      assert.deepEqual(report.byModel.map((row) => [row.provider, row.model, row.credits]), [['anthropic', 'claude-sonnet-4.5', 139.9]]);
      text = serializeCompareReport(report, loadSensitiveIdentifiers(db));
    } finally {
      db.close();
    }
    assert.deepEqual(findPii(text), []);
    for (const leaked of [WORKSPACE_NAME, 'sess_', 'p_', store.home]) {
      assert.equal(text.includes(leaked), false, `${leaked} leaked into the export`);
    }
  } finally {
    store.cleanup();
  }
});

test('fractional quota amounts are stored only for the credits unit', async () => {
  const store = await fixture();
  try {
    const handle = openDatabase({ file: store.dbFile });
    try {
      const kiro = loadProviderState(handle.db).quotas.find((snapshot) => snapshot.sourceId === 'kiro-credits')!;
      assert.equal(kiro.unit, 'credits');
      assert.deepEqual(kiro.consumed, known(139.9));
      assert.deepEqual(kiro.allowance, notProvided());

      const tokensQuota = withQuotaHash({ ...kiro, sourceId: 'synthetic-tokens', collectorId: 'synthetic-tokens', unit: 'tokens', consumed: known(1.5) });
      assert.throws(() => ingestQuotaSnapshots(handle.db, [tokensQuota]), /unsafe provider-state integer in consumed/i);
      const hugeCredits = withQuotaHash({ ...kiro, sourceId: 'synthetic-credits', collectorId: 'synthetic-credits', consumed: known(Number.MAX_SAFE_INTEGER * 2.5) });
      assert.throws(() => ingestQuotaSnapshots(handle.db, [hugeCredits]), /unsafe provider-state integer in consumed/i);
    } finally {
      handle.close();
    }
  } finally {
    store.cleanup();
  }
});

test('ai-usage-hub export-compare and summary run from the unified CLI', async () => {
  const store = await fixture();
  try {
    const cli = path.join(appRoot, 'src', 'cli', 'index.ts');
    const env = isolatedEnv(store.root);
    const out = path.join(store.root, 'compare.json');
    execFileSync(process.execPath, [cli, 'export-compare', '--db', store.dbFile, '--from', '2026-02-10', '--to', '2026-02-11', '--out', out], { env, stdio: 'pipe' });
    const written = readFileSync(out, 'utf8');
    assert.deepEqual(findPii(written), []);
    const report = JSON.parse(written) as { schemaVersion: string; totals: { credits: number; estimatedCostUsd: number } };
    assert.equal(report.schemaVersion, 'ai-usage-hub-compare/v1');
    assert.equal(report.totals.credits, 139.9);
    assert.equal(report.totals.estimatedCostUsd, 0.5);

    const help = execFileSync(process.execPath, [cli, '--help'], { env, encoding: 'utf8' });
    assert.match(help, /export-compare/);

    const summary = execFileSync(process.execPath, [cli, 'summary', '--db', store.dbFile], { env, encoding: 'utf8' });
    const agentLine = summary.split(/\r?\n/).find((line) => line.trimStart().startsWith('kiro '))!;
    assert.match(agentLine, /est\.cost=not provided credits=139\.9000 obs=/);
    assert.doesNotMatch(agentLine, /\$/);
    assert.match(summary, /kiro local-observed-credits .*unit=credits allowance=not provided consumed=139\.9 /);
  } finally {
    store.cleanup();
  }
});
