import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPARE_SCHEMA_VERSION,
  anonymizedIdentifier,
  buildCompareReport,
  findPii,
  loadSensitiveIdentifiers,
  openUsageStoreReadOnly,
  resolveCompareRange,
  serializeCompareReport,
} from '../src/application/export-compare.ts';
import { known, notApplicable, notProvided, unknown } from '../src/domain/availability.ts';
import { usd } from '../src/domain/cost.ts';
import type { ProjectIdentity, UsageRecord } from '../src/domain/records.ts';
import { tokenCounts } from '../src/domain/tokens.ts';
import { openDatabase } from '../src/storage/db.ts';
import { ingestRecords } from '../src/storage/ingest.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Values planted in the store that must never reach an export. */
const SENTINELS = {
  projectLabel: 'acme-secret-project',
  projectId: 'p_0123456789abcdef',
  account: 'jane.doe@example.com',
  sessionId: 'ses_SECRET_4f2a9c81d7',
  channel: 'acme-private-gateway',
  pathModel: 'C:\\Users\\jane\\models\\private-finetune.gguf',
  unixPathModel: '/home/jane/models/llama-private.gguf',
  fineTuned: 'ft:gpt-4o-mini:acme-corp:support-bot:9xYz',
  secretModel: 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA',
  emailModel: 'jane@example.com',
} as const;

const project: ProjectIdentity = { projectId: SENTINELS.projectId, label: SENTINELS.projectLabel, basis: 'git_repo_root' };

const record = (overrides: Partial<UsageRecord> & Pick<UsageRecord, 'sourceId' | 'agent' | 'periodKey'>): UsageRecord => ({
  collectorId: overrides.sourceId,
  collectorPriority: 20,
  provider: unknown(),
  channel: notProvided(),
  model: known('claude-sonnet-4-5'),
  account: known(SENTINELS.account),
  grain: 'daily',
  sessionId: notProvided(),
  project,
  tokens: tokenCounts({ input: known(100), output: known(50), cacheRead: known(300), cacheWrite: known(50), total: known(500) }),
  actualCost: null,
  estimatedCost: usd('estimated', 0.5, 'estimated', 'medium'),
  provenance: 'reconstructed_local',
  confidence: 'high',
  timestamps: { recordedAt: '2026-03-01T00:00:00.000Z' },
  rawHash: `${overrides.sourceId}|${overrides.periodKey}|${JSON.stringify(overrides.model ?? '')}`,
  ...overrides,
});

const seededStore = (): { directory: string; file: string; cleanup: () => void } => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-export-compare-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    ingestRecords(handle.db, [
      // ccusage and the native Claude reader describe the same day; only one may count.
      record({ sourceId: 'ccusage', agent: 'claude', periodKey: '2026-02-10' }),
      record({ sourceId: 'claude-code-local', collectorPriority: 25, agent: 'claude', periodKey: '2026-02-10', tokens: tokenCounts({ input: known(999_999), output: known(1), total: known(1_000_000) }) }),
      record({ sourceId: 'ccusage', agent: 'claude', periodKey: '2026-02-11', model: known('claude-opus-4-1') }),
      record({ sourceId: 'ccusage', agent: 'claude', periodKey: '2026-02-11', model: notApplicable(), estimatedCost: usd('estimated', 0.75, 'estimated', 'medium'), tokens: tokenCounts({ input: known(0), output: known(0), cacheRead: known(0), cacheWrite: known(0), total: known(0) }) }),
      record({ sourceId: 'opencode-local', collectorPriority: 15, agent: 'opencode', periodKey: '2026-02-11', provider: known('anthropic'), channel: known(SENTINELS.channel), model: known(SENTINELS.pathModel), estimatedCost: null }),
      record({ sourceId: 'opencode-local', collectorPriority: 15, agent: 'opencode', periodKey: '2026-02-12', model: known(SENTINELS.unixPathModel), estimatedCost: null, project: null }),
      record({ sourceId: 'opencode-local', collectorPriority: 15, agent: 'opencode', periodKey: '2026-02-12', model: known(SENTINELS.fineTuned), estimatedCost: null }),
      record({ sourceId: 'opencode-local', collectorPriority: 15, agent: 'opencode', periodKey: '2026-02-12', model: known(SENTINELS.secretModel), estimatedCost: null }),
      record({ sourceId: 'opencode-local', collectorPriority: 15, agent: 'opencode', periodKey: '2026-02-12', model: known(SENTINELS.emailModel), estimatedCost: null }),
      record({ sourceId: 'cursor-local', collectorPriority: 15, agent: 'cursor', periodKey: '2026-02-12', model: known('gpt-5'), estimatedCost: null, tokens: tokenCounts({ input: unknown(), output: known(10), total: unknown() }) }),
      record({ sourceId: 'cline-local', collectorPriority: 15, agent: 'cline', periodKey: '2026-02-09', estimatedCost: null }),
      record({ sourceId: 'cline-local', collectorPriority: 15, agent: 'cline', grain: 'session', periodKey: SENTINELS.sessionId, sessionId: known(SENTINELS.sessionId) }),
    ]);
  } finally {
    handle.close();
  }
  return { directory, file, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
};

const RANGE = { from: '2026-02-10', to: '2026-02-12', days: 3 };
const NOW = new Date('2026-03-01T10:20:30.000Z');

const exportFrom = (file: string): { text: string; report: ReturnType<typeof buildCompareReport> } => {
  const db = openUsageStoreReadOnly(file);
  try {
    const report = buildCompareReport(db, { range: RANGE, timeZone: 'UTC', now: NOW });
    return { text: serializeCompareReport(report, loadSensitiveIdentifiers(db)), report };
  } finally {
    db.close();
  }
};

test('the export is schema-versioned, deduplicated and never sums unmeasured values as zero', () => {
  const store = seededStore();
  try {
    const { report } = exportFrom(store.file);
    assert.equal(report.schemaVersion, COMPARE_SCHEMA_VERSION);
    assert.equal(report.generatedDate, '2026-03-01');
    assert.deepEqual(report.range, RANGE);

    const claude = report.byAgent.find((row) => row.agent === 'claude')!;
    assert.equal(claude.totalTokens, 1000, 'ccusage wins; the native rows are not added on top');
    assert.equal(claude.inputTokens, 200);
    assert.equal(claude.activeDays, 2);
    assert.equal(claude.cacheHitRatio, 0.75);
    assert.equal(claude.estimatedCostUsd, 1.25, 'per day the aggregate cost is preferred over per-model costs');
    assert.equal(claude.actualCostUsd, null);
    assert.equal(claude.tokensComplete, true);

    const cursor = report.byAgent.find((row) => row.agent === 'cursor')!;
    assert.equal(cursor.tokensComplete, false);
    assert.equal(cursor.cacheHitRatio, null);
    assert.equal(cursor.estimatedCostUsd, null);

    assert.equal(report.byAgent.some((row) => row.agent === 'cline'), false, 'rows outside the range are excluded');
    assert.equal(report.totals.distinctProjectCount, 1);
    assert.equal(report.totals.activeDays, 3);
    assert.deepEqual(report.daily.map((row) => [row.date, row.agentCount]), [['2026-02-10', 1], ['2026-02-11', 2], ['2026-02-12', 2]]);
    assert.deepEqual(
      report.byModel.filter((row) => row.provider !== 'anthropic' || row.model !== 'claude-sonnet-4-5').map((row) => `${row.provider}/${row.model}`).sort(),
      ['anthropic/claude-opus-4-1', 'anthropic/other', 'openai/gpt-5', 'unknown/fine-tuned', 'unknown/other'],
    );
  } finally {
    store.cleanup();
  }
});

test('zero-PII guarantee: no path, username, e-mail, project, session, channel or secret survives serialization', () => {
  const store = seededStore();
  try {
    const { text } = exportFrom(store.file);
    const lowered = text.toLowerCase();
    for (const value of [...Object.values(SENTINELS), 'jane', 'acme', 'users', 'home/', 'sk-ant', '@']) {
      assert.equal(lowered.includes(value.toLowerCase()), false, `${value} leaked into the export`);
    }
    assert.deepEqual(findPii(text), []);
    assert.doesNotMatch(text, /T\d{2}:\d{2}/, 'no timestamps finer than a day');

    const allowedKeys = new Set([
      'schemaVersion', 'generatedDate', 'range', 'from', 'to', 'days', 'totals', 'byAgent', 'byModel', 'daily',
      'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'tokensComplete',
      'cacheHitRatio', 'actualCostUsd', 'estimatedCostUsd', 'credits', 'activeDays', 'distinctProjectCount',
      'agent', 'provider', 'model', 'date', 'agentCount',
    ]);
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(visit);
      if (value === null || typeof value !== 'object') {
        if (typeof value === 'string') assert.match(value, /^(?:\d{4}-\d{2}-\d{2}|[a-z0-9][a-z0-9._:+/-]*)$/, `unexpected string ${value}`);
        return;
      }
      for (const [key, entry] of Object.entries(value)) {
        assert.ok(allowedKeys.has(key), `unexpected key ${key}`);
        visit(entry);
      }
    };
    visit(JSON.parse(text));
  } finally {
    store.cleanup();
  }
});

test('the serialization guard refuses output that matches PII patterns or store identifiers', () => {
  const store = seededStore();
  try {
    const { report } = exportFrom(store.file);
    const leaking = { ...report, byAgent: [{ ...report.byAgent[0]!, agent: 'C:\\Users\\jane' }] };
    assert.throws(() => serializeCompareReport(leaking), /windows_path/);
    const idLeak = { ...report, byAgent: [{ ...report.byAgent[0]!, agent: SENTINELS.sessionId.toLowerCase() }] };
    assert.throws(() => serializeCompareReport(idLeak, [SENTINELS.sessionId.toLowerCase()]), /store_identifier/);
    for (const sample of ['mail me at a.b@example.org', '/home/someone/x', '/Users/someone/x', '~/notes', 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'AKIAABCDEFGHIJKLMNOP', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0']) {
      assert.notDeepEqual(findPii(sample), [], `${sample} must be detected`);
    }
    assert.deepEqual(findPii(JSON.stringify({ model: 'anthropic/claude-sonnet-4-5', provider: 'openrouter', date: '2026-02-10' })), []);
  } finally {
    store.cleanup();
  }
});

test('identifiers keep ordinary model names and replace anything personal', () => {
  assert.equal(anonymizedIdentifier('Claude-Sonnet-4-5'), 'claude-sonnet-4-5');
  assert.equal(anonymizedIdentifier('anthropic/claude-3.5-sonnet:beta'), 'anthropic/claude-3.5-sonnet:beta');
  assert.equal(anonymizedIdentifier('qwen2.5-coder:7b'), 'qwen2.5-coder:7b');
  assert.equal(anonymizedIdentifier(undefined), 'unknown');
  assert.equal(anonymizedIdentifier(SENTINELS.fineTuned), 'fine-tuned');
  for (const unsafe of [SENTINELS.pathModel, SENTINELS.unixPathModel, SENTINELS.secretModel, SENTINELS.emailModel, 'models/users/jane', 'with space', 'a'.repeat(200)]) {
    assert.equal(anonymizedIdentifier(unsafe), 'other', unsafe);
  }
});

test('date ranges are inclusive, validated and default to 30 days ending today', () => {
  assert.deepEqual(resolveCompareRange({}, '2026-03-01'), { from: '2026-01-31', to: '2026-03-01', days: 30 });
  assert.deepEqual(resolveCompareRange({ days: 7 }, '2026-03-01'), { from: '2026-02-23', to: '2026-03-01', days: 7 });
  assert.deepEqual(resolveCompareRange({ from: '2026-02-27', to: '2026-03-02', days: 7 }, '2026-03-10'), { from: '2026-02-27', to: '2026-03-02', days: 4 });
  assert.deepEqual(resolveCompareRange({ to: '2026-01-02', days: 3 }, '2026-03-10'), { from: '2025-12-31', to: '2026-01-02', days: 3 });
  assert.throws(() => resolveCompareRange({ from: '2026-02-30' }, '2026-03-01'), /--from must be a calendar date/);
  assert.throws(() => resolveCompareRange({ from: '2026-03-02', to: '2026-03-01' }, '2026-03-10'), /must not be after/);
  assert.throws(() => resolveCompareRange({ days: 0 }, '2026-03-01'), /--days/);
  assert.throws(() => resolveCompareRange({ days: Number.NaN }, '2026-03-01'), /--days/);
});

test('repeated exports of the same store are byte-identical and the store is not written', () => {
  const store = seededStore();
  try {
    const before = readFileSync(store.file);
    assert.equal(exportFrom(store.file).text, exportFrom(store.file).text);
    assert.deepEqual(readFileSync(store.file), before);
  } finally {
    store.cleanup();
  }
});

test('the CLI writes the report to --out and rejects bad arguments', () => {
  const store = seededStore();
  try {
    const out = path.join(store.directory, 'compare.json');
    const env = { PATH: process.env['PATH'] ?? '', SYSTEMROOT: process.env['SYSTEMROOT'] ?? '', AI_USAGE_HUB_TIMEZONE: 'UTC' };
    const cli = path.join(appRoot, 'src', 'cli', 'export-compare.ts');
    execFileSync(process.execPath, [cli, '--db', store.file, '--from', RANGE.from, '--to', RANGE.to, '--out', out], { env, stdio: 'pipe' });
    const written = JSON.parse(readFileSync(out, 'utf8')) as { schemaVersion: string; range: unknown };
    assert.equal(written.schemaVersion, COMPARE_SCHEMA_VERSION);
    assert.deepEqual(written.range, RANGE);

    const stdout = execFileSync(process.execPath, [cli, '--db', store.file, '--days', '3', '--to', RANGE.to], { env, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(stdout).range, RANGE);

    for (const args of [['--days', 'many'], ['--bogus', 'x'], ['--db']]) {
      assert.throws(
        () => execFileSync(process.execPath, [cli, '--db', store.file, ...args], { env, stdio: 'pipe' }),
        (error: { status?: number; stderr?: Buffer }) => error.status === 1 && String(error.stderr).startsWith('export-compare:'),
      );
    }
  } finally {
    store.cleanup();
  }
});
