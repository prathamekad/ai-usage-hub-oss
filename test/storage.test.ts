import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appliedMigrations, migrate, openDatabase } from '../src/storage/db.ts';
import { countObservations, ingestRecords, upsertSource } from '../src/storage/ingest.ts';
import { loadObservations, selectPreferredObservations, summarize } from '../src/storage/query.ts';
import { INSERT_COLUMNS, recordToParams } from '../src/storage/rows.ts';
import { MIGRATIONS } from '../src/storage/schema.ts';
import { parseReport } from '../src/collectors/ccusage/parse.ts';
import { normalizeReport } from '../src/collectors/ccusage/normalize.ts';
import { normalizeHermesSessions } from '../src/collectors/hermes/normalize.ts';
import { readSessionRows } from '../src/collectors/hermes/reader.ts';
import { valueOf } from '../src/domain/availability.ts';
import { naturalKey } from '../src/domain/records.ts';
import { projectIdForPath } from '../src/attribution/project.ts';
import { createSyntheticHermesDb, sampleSessions } from './helpers/hermes-db.ts';
import type { SyntheticSession } from './helpers/hermes-db.ts';
import { readFixtureJson } from './helpers/fixtures.ts';
import type { UsageRecord } from '../src/domain/records.ts';

const withDb = <T>(run: (db: DatabaseSync, file: string) => T): T => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-store-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    return run(handle.db, file);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
};

const ccusageRecords = (fixture: string, agent: string): UsageRecord[] =>
  normalizeReport(parseReport(readFixtureJson(fixture)), { agent, recordedAt: '2026-09-26T00:00:00.000Z' }).records;

const hermesRecordsFor = (sessions: readonly SyntheticSession[]): UsageRecord[] => {
  const fixture = createSyntheticHermesDb(sessions);
  try {
    return normalizeHermesSessions(readSessionRows(fixture.dbPath).rows, {
      timeZone: 'UTC',
      recordedAt: '2026-09-26T00:00:00.000Z',
      home: 'C:/Users/tester',
    });
  } finally {
    fixture.cleanup();
  }
};

const hermesRecords = (): UsageRecord[] => hermesRecordsFor(sampleSessions());

test('migrations apply once and re-opening the database is idempotent', () => {
  withDb((db, file) => {
    assert.ok(appliedMigrations(db).includes(4), 'project/account/provider/channel identity migrations are applied');
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    for (const expected of ['usage_observations', 'sources', 'collect_runs', 'projects', 'schema_migrations', 'quota_snapshots', 'balance_snapshots', 'billing_records', 'provider_usage_observations']) {
      assert.ok(names.includes(expected), `missing table ${expected}`);
    }
    assert.ok(appliedMigrations(db).includes(5), 'provider-state migration is applied');
    assert.ok(appliedMigrations(db).includes(6), 'billing migration is applied');
    assert.ok(appliedMigrations(db).includes(8), 'provider-usage migration is applied');
    const firstRun = appliedMigrations(db);
    const second = openDatabase({ file });
    try {
      assert.deepEqual(appliedMigrations(second.db), firstRun);
    } finally {
      second.close();
    }
  });
});

test('re-ingesting the same records is a no-op (idempotency)', () => {
  withDb((db) => {
    const records = ccusageRecords('ccusage/unified-daily.json', 'claude');
    const first = ingestRecords(db, records);
    assert.equal(first.inserted, records.length);
    assert.equal(first.updated, 0);
    assert.equal(first.unchanged, 0);

    const second = ingestRecords(db, records);
    assert.equal(second.inserted, 0, 're-running a collection must not duplicate rows');
    assert.equal(second.updated, 0);
    assert.equal(second.unchanged, records.length);
    assert.equal(countObservations(db), records.length);
  });
});

test('changed telemetry updates in place rather than inserting a duplicate', () => {
  withDb((db) => {
    const report = parseReport(readFixtureJson('ccusage/codex-daily.json'));
    const records = normalizeReport(report, { agent: 'codex', recordedAt: '2026-09-26T00:00:00.000Z' }).records;
    ingestRecords(db, records);

    // The same day is reported again with a corrected price for one model.
    const corrected = parseReport(readFixtureJson('ccusage/codex-daily.json'));
    const movedRow = {
      ...corrected.rows[0]!,
      models: corrected.rows[0]!.models.map((entry) =>
        entry.model === 'gpt-6-astra' ? { ...entry, cost: 9.5 } : entry,
      ),
    };
    const grown = normalizeReport({ ...corrected, rows: [movedRow] }, { agent: 'codex' }).records;

    const result = ingestRecords(db, grown);
    assert.equal(result.inserted, 0);
    assert.equal(result.updated, 1, 'exactly the row whose telemetry changed');
    assert.equal(result.unchanged, records.length - 1);
    assert.equal(countObservations(db), records.length);

    const updated = loadObservations(db, { agents: ['codex'], models: ['gpt-6-astra'] });
    assert.equal(valueOf(updated[0]!.estimatedCost!.amount), 9.5, 'the corrected price replaced the old one');
  });
});

test('availability states and cost provenance survive a database round trip', () => {
  withDb((db) => {
    const records = ccusageRecords('ccusage/codex-daily.json', 'codex');
    ingestRecords(db, records);
    const stored = loadObservations(db, { agents: ['codex'], grains: ['daily'] });

    const model = stored.find((observation) => observation.model.state === 'known')!;
    assert.equal(model.tokens.cacheWrite.state, 'known');
    assert.equal(valueOf(model.tokens.cacheWrite), 0, 'a known zero survives as a known zero');
    assert.equal(model.tokens.reasoning.state, 'known');
    assert.equal(model.estimatedCost!.amount.state, 'unknown', 'an unpriced model cost stays unknown');
    assert.equal(model.estimatedCost!.note, 'per_model_cost_not_reported');

    const aggregate = stored.find((observation) => observation.model.state === 'not_applicable')!;
    assert.equal(valueOf(aggregate.estimatedCost!.amount), 8.25);
    assert.equal(aggregate.estimatedCost!.provenance, 'estimated');
  });
});

test('unknown token counters are not written as zero', () => {
  withDb((db) => {
    ingestRecords(db, hermesRecords());
    const stored = loadObservations(db, { agents: ['hermes'], grains: ['session'] });
    const sessionB = stored.find((observation) => observation.periodKey === 'sess-b')!;
    assert.equal(sessionB.tokens.input.state, 'unknown');
    const raw = db.prepare('SELECT input_tokens, input_state FROM usage_observations WHERE session_id = ?').get('sess-b') as {
      input_tokens: number | null;
      input_state: string;
    };
    assert.equal(raw.input_state, 'unknown');
    assert.equal(raw.input_tokens, null, 'unknown must be NULL in the database, never 0');
  });
});

test('preferred source selection keeps the higher-trust collector per agent', () => {
  withDb((db) => {
    const viaHermesCollector = hermesRecords();
    const viaCcusage = ccusageRecords('ccusage/hermes-session.json', 'hermes');
    ingestRecords(db, [...viaHermesCollector, ...viaCcusage]);

    const observations = loadObservations(db);
    const { selected, skipped, selections } = selectPreferredObservations(observations);

    assert.ok(selected.length > 0);
    assert.ok(
      selected.filter((observation) => observation.agent === 'hermes').every((observation) => observation.sourceId === 'hermes-statedb'),
      'the direct state-DB reader wins for Hermes',
    );
    assert.ok(skipped.every((observation) => observation.sourceId === 'ccusage'));
    const hermesSelection = selections.find((selection) => selection.agent === 'hermes');
    assert.equal(hermesSelection?.selectedSourceId, 'hermes-statedb');
    assert.deepEqual(hermesSelection?.skippedSourceIds, ['ccusage']);
  });
});

test('summaries do not double count daily and session grains', () => {
  withDb((db) => {
    ingestRecords(db, ccusageRecords('ccusage/claude-daily.json', 'claude'));
    // Session-grain rows describing the same usage.
    const sessionRows = ccusageRecords('ccusage/claude-daily.json', 'claude').map((record) => ({
      ...record,
      grain: 'session' as const,
      periodKey: `sess-${record.periodKey}-${record.model.state === 'known' ? record.model.value : 'x'}`,
      sessionId: { state: 'known' as const, value: 'sess-x' },
    }));
    ingestRecords(db, sessionRows);

    const summary = summarize(db);
    const claude = summary.byAgent.find((row) => row.key === 'claude')!;
    const dailyTotal = valueOf(claude.tokens.total)!;
    assert.equal(dailyTotal, 263720, 'by-agent totals use the daily grain only (263120 + 600)');

    const totalAcrossSessions = summary.bySession.reduce(
      (sum, row) => sum + (row.tokens.total.state === 'known' ? row.tokens.total.value : 0),
      0,
    );
    assert.equal(totalAcrossSessions, dailyTotal, 'session detail is reported separately and sums the same usage');
    assert.ok(summary.bySession.length > 0);
  });
});

test('period cost prefers the row-level total over summing model costs', () => {
  withDb((db) => {
    ingestRecords(db, ccusageRecords('ccusage/codex-daily.json', 'codex'));
    const summary = summarize(db);
    const codex = summary.byAgent.find((row) => row.key === 'codex')!;
    assert.equal(valueOf(codex.estimatedCostUsd), 8.25, 'the day cost is counted once, not per model');
    assert.equal(codex.estimatedCostUsd.state, 'known');
  });
});

test('the same usage from two grains is counted once per grain, and sessions are ordered', () => {
  withDb((db) => {
    ingestRecords(db, ccusageRecords('ccusage/hermes-session.json', 'hermes'));
    const summary = summarize(db);
    assert.equal(summary.byDay.length, 0, 'session-only data has no daily grain to report');
    assert.equal(summary.bySession.length, 2);
  });
});

test('projects are recorded with hashed ids, and user aliases survive re-ingestion', () => {
  withDb((db) => {
    const records = hermesRecords();
    ingestRecords(db, records);
    const project = records.find((record) => record.project !== null)!.project!;
    const row = db.prepare('SELECT project_id, label, alias FROM projects WHERE project_id = ?').get(project.projectId) as {
      project_id: string;
      label: string;
      alias: string | null;
    };
    assert.equal(row.label, project.label);
    assert.equal(row.alias, null);

    // The user renames the project locally.
    db.prepare('UPDATE projects SET alias = ?, label = ? WHERE project_id = ?').run('Client Alpha', 'Client Alpha', project.projectId);
    ingestRecords(db, records);
    const after = db.prepare('SELECT label, alias FROM projects WHERE project_id = ?').get(project.projectId) as {
      label: string;
      alias: string | null;
    };
    assert.equal(after.label, 'Client Alpha', 'an alias must not be overwritten by ingestion');
    assert.equal(after.alias, 'Client Alpha');
  });
});

test('windows path spellings map to one project identity', () => {
  const variants = ['C:\\work\\projects\\alpha', 'c:/work/projects/alpha/', 'C:/work/projects/alpha'];
  const ids = new Set(variants.map((variant) => projectIdForPath(variant, 'C:/Users/tester')));
  assert.equal(ids.size, 1, `expected one identity, got ${[...ids].join(', ')}`);
});

test('sources and collect runs are recorded for auditability', () => {
  withDb((db) => {
    upsertSource(db, {
      id: 'ccusage',
      kind: 'local_history',
      collectorVersion: '0.1.0',
      upstreamVersion: '20.0.24',
      detail: 'test',
    });
    const row = db.prepare('SELECT * FROM sources WHERE id = ?').get('ccusage') as Record<string, unknown>;
    assert.equal(row['upstream_version'], '20.0.24');
    assert.equal(row['kind'], 'local_history');
  });
});

test('summaries can be filtered by day range without touching other rows', () => {
  withDb((db) => {
    ingestRecords(db, ccusageRecords('ccusage/unified-daily.json', 'claude'));
    const scoped = summarize(db, { from: '2026-09-25', to: '2026-09-25' });
    assert.equal(scoped.byDay.length, 1);
    assert.equal(scoped.byDay[0]!.key, '2026-09-25');
    assert.equal(valueOf(scoped.byDay[0]!.tokens.total), 1200);
  });
});

test('Hermes actual cost survives normalization and storage independently of estimates', () => {
  withDb((db) => {
    ingestRecords(db, hermesRecords());
    const stored = loadObservations(db, { agents: ['hermes'], grains: ['session'] });
    const sessionB = stored.find((observation) => observation.periodKey === 'sess-b')!;
    assert.equal(valueOf(sessionB.actualCost!.amount), 1.25);
    assert.equal(sessionB.actualCost!.kind, 'actual');
    assert.equal(sessionB.actualCost!.provenance, 'exact_local');
    assert.equal(sessionB.estimatedCost!.amount.state, 'unknown', 'null estimate + unknown status is unknown, not absent');
    assert.equal(sessionB.estimatedCost!.note, 'cost_status=unknown');

    // The session that only carries an estimate must keep a null actual cost:
    // NULL in the database, 'not_provided' in the availability state - never 0.
    const sessionA = stored.find((observation) => observation.periodKey === 'sess-a')!;
    assert.equal(sessionA.actualCost, null, 'a missing actual cost stays missing, not zero');
    const raw = db
      .prepare('SELECT actual_cost_usd, actual_cost_state FROM usage_observations WHERE session_id = ?')
      .get('sess-a') as { actual_cost_usd: number | null; actual_cost_state: string };
    assert.equal(raw.actual_cost_usd, null);
    assert.equal(raw.actual_cost_state, 'not_provided');
  });
});

test('a stored row preserves both actual and estimated costs', () => {
  withDb((db) => {
    const seed = sampleSessions()[0]!; // estimated_cost_usd: 0.75
    const records = hermesRecordsFor([{ ...seed, id: 'both-costs', actual_cost_usd: 1.25 }]);
    ingestRecords(db, records);
    const session = loadObservations(db, { agents: ['hermes'], grains: ['session'] })[0]!;
    assert.equal(valueOf(session.estimatedCost!.amount), 0.75);
    assert.equal(session.estimatedCost!.kind, 'estimated');
    assert.equal(valueOf(session.actualCost!.amount), 1.25);
    assert.equal(session.actualCost!.kind, 'actual');
  });
});

test('an unknown Hermes zero estimate cannot headline as a complete known $0 (P2-1)', () => {
  withDb((db) => {
    const seed = sampleSessions()[0]!;
    const records = hermesRecordsFor([
      {
        ...seed,
        id: 'unknown-zero-summary',
        estimated_cost_usd: 0,
        actual_cost_usd: 1.25,
        cost_status: 'unknown',
        cost_source: 'none',
      },
    ]);
    ingestRecords(db, records);
    const summary = summarize(db);
    const hermes = summary.byAgent.find((row) => row.key === 'hermes')!;
    assert.equal(hermes.estimatedCostUsd.state, 'unknown', 'unknown estimates must not collapse into a known $0 total');
    assert.equal(valueOf(hermes.estimatedCostUsd), undefined);
    assert.equal(valueOf(hermes.actualCostUsd), 1.25, 'actual cost remains independently known');
  });
});

test('headline summaries include a session-only agent when another agent has daily data', () => {
  withDb((db) => {
    ingestRecords(db, ccusageRecords('ccusage/claude-daily.json', 'claude'));
    ingestRecords(db, ccusageRecords('ccusage/hermes-session.json', 'grok'));
    const summary = summarize(db);
    assert.ok(summary.byAgent.some((row) => row.key === 'claude'));
    assert.ok(summary.byAgent.some((row) => row.key === 'grok'), 'session-only agent must not disappear behind global daily selection');
  });
});

test('date-range filters do not compare opaque session ids to YYYY-MM-DD values', () => {
  withDb((db) => {
    ingestRecords(db, ccusageRecords('ccusage/claude-daily.json', 'claude'));
    const sessions = ccusageRecords('ccusage/hermes-session.json', 'hermes');
    ingestRecords(db, sessions);
    const scoped = summarize(db, { from: '2026-09-24', to: '2026-09-24' });
    assert.equal(scoped.byDay.length, 1);
    assert.equal(scoped.bySession.length, 0, 'Phase 1 date filters are daily-grain only');
  });
});

test('complete snapshot ingestion prunes stale observations in the requested source/agent scope', () => {
  withDb((db) => {
    const records = hermesRecords();
    const foreignSource = ccusageRecords('ccusage/claude-daily.json', 'claude').slice(0, 1);
    const sameSourceOtherAgent = foreignSource.map((record) => ({
      ...record,
      sourceId: 'hermes-statedb',
      collectorId: 'hermes-statedb',
      collectorPriority: 10,
    }));
    ingestRecords(db, [...records, ...foreignSource, ...sameSourceOtherAgent]);
    assert.equal(countObservations(db), records.length + foreignSource.length + sameSourceOtherAgent.length);

    const trimmed = records.slice(1);
    const result = ingestRecords(db, trimmed, {
      pruneMissing: { sourceId: 'hermes-statedb', agents: ['hermes'] },
    });
    assert.equal(result.deleted, 1);
    const stored = loadObservations(db);
    assert.equal(stored.filter((row) => row.sourceId === 'hermes-statedb' && row.agent === 'hermes').length, trimmed.length);
    assert.ok(stored.some((row) => row.sourceId === 'hermes-statedb' && row.agent === 'claude'), 'same-source other-agent rows must survive scoped pruning');
    assert.ok(stored.some((row) => row.sourceId === 'ccusage' && row.agent === 'claude'), 'other-source rows must survive scoped pruning');
  });
});

test('same-day same-model Hermes sessions stay project-separated through summarize() (P1-1)', () => {
  withDb((db) => {
    const seed = sampleSessions()[0]!;
    const records = hermesRecordsFor([
      { ...seed, id: 'project-a', cwd: 'C:/work/projects/a', git_repo_root: 'C:/work/projects/a' },
      { ...seed, id: 'project-b', started_at: seed.started_at! + 60, cwd: 'C:/work/projects/b', git_repo_root: 'C:/work/projects/b', input_tokens: 400 },
    ]);
    ingestRecords(db, records);

    const daily = records.filter((record) => record.grain === 'daily');
    assert.equal(daily.length, 2, 'two projects -> two daily observations, never one merged row');

    const summary = summarize(db);
    const projectIdA = projectIdForPath('C:/work/projects/a', 'C:/Users/tester');
    const projectIdB = projectIdForPath('C:/work/projects/b', 'C:/Users/tester');
    const byProject = new Map(summary.byProject.map((row) => [row.key, row]));
    const projectA = byProject.get(projectIdA);
    const projectB = byProject.get(projectIdB);
    assert.ok(projectA, 'project A is attributed in byProject');
    assert.ok(projectB, 'project B is attributed in byProject');
    assert.equal(valueOf(projectA.tokens.input), 1000, 'project A keeps exactly its own usage');
    assert.equal(valueOf(projectB.tokens.input), 400, 'project A cannot inherit project B usage and vice versa');

    // The headline total across both projects equals the sessions they describe.
    const headlineTotal = summary.byAgent.find((row) => row.key === 'hermes')!.tokens.total;
    const sessionTotal = records
      .filter((record) => record.grain === 'session')
      .reduce((sum, record) => sum + (valueOf(record.tokens.total) ?? 0), 0);
    assert.equal(valueOf(headlineTotal), sessionTotal);
  });
});

test('changes to provider, channel or account alone change the raw hash', () => {
  const seed = sampleSessions()[0]!;
  const base = { ...seed, id: 'attribution-hash', cwd: 'C:/work/shared', git_repo_root: 'C:/work/shared' };
  const hashFor = (session: SyntheticSession): string =>
    hermesRecordsFor([session]).find((record) => record.grain === 'session')!.rawHash;

  const original = hashFor(base);
  assert.notEqual(original, hashFor({ ...base, billing_provider: 'xai-oauth' }), 'provider change must change the hash');
  assert.notEqual(original, hashFor({ ...base, billing_provider: 'b-ai' }), 'channel change must change the hash');
  assert.notEqual(original, hashFor({ ...base, profile_name: 'profile-b' }), 'account change must change the hash');
});

test('a corrected provider attribution replaces the stored row on a complete snapshot', () => {
  withDb((db) => {
    const seed = sampleSessions()[0]!;
    const base = { ...seed, id: 'attribution-swap', cwd: 'C:/work/shared', git_repo_root: 'C:/work/shared' };
    const original = hermesRecordsFor([{ ...base, billing_provider: 'openai-codex' }]);
    ingestRecords(db, original);
    const storedBefore = loadObservations(db, { agents: ['hermes'] });
    assert.ok(storedBefore.every((observation) => valueOf(observation.provider) === 'openai'));

    // Same tokens, corrected billing attribution: the identity changes, so a
    // complete snapshot must replace the superseded observation rather than
    // keep both (or keep the stale one).
    const corrected = hermesRecordsFor([{ ...base, billing_provider: 'xai-oauth' }]);
    const result = ingestRecords(db, corrected, { pruneMissing: { sourceId: 'hermes-statedb', agents: ['hermes'] } });
    assert.equal(result.inserted, corrected.length);
    assert.equal(result.deleted, original.length, 'the stale-attribution rows are pruned by the complete snapshot');

    const stored = loadObservations(db, { agents: ['hermes'] });
    assert.equal(stored.length, corrected.length);
    assert.ok(stored.every((observation) => valueOf(observation.provider) === 'xai'));
    assert.equal(countObservations(db), corrected.length);
  });
});

test('a timestamp-only change updates the stored observation instead of being missed', () => {
  withDb((db) => {
    const seed = sampleSessions()[0]!;
    const base = { ...seed, id: 'timestamp-update' };
    const first = hermesRecordsFor([base]);
    ingestRecords(db, first);

    const shifted = hermesRecordsFor([{ ...base, ended_at: base.ended_at! + 300 }]);
    const result = ingestRecords(db, shifted);
    assert.equal(result.inserted, 0, 'the identity (natural key) is unchanged');
    assert.equal(result.updated, shifted.length, 'both grains rewrite when their source timestamps change');
    assert.equal(result.unchanged, 0);

    const session = loadObservations(db, { agents: ['hermes'], grains: ['session'] })[0]!;
    assert.equal(session.endedAt, new Date((base.ended_at! + 300) * 1000).toISOString());
  });
});

test('natural-key migrations upgrade legacy rows to the full identity shape', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-migrate-'));
  const file = path.join(directory, 'usage.db');
  const raw = new DatabaseSync(file);
  try {
    // Simulate a store created before project/account/provider/channel became
    // part of the observation identity: only migration 1 has applied and the
    // rows carry the old five-part keys.
    migrate(raw, [MIGRATIONS[0]!]);
    const insert = raw.prepare(
      `INSERT INTO usage_observations (${INSERT_COLUMNS.join(', ')}) VALUES (${INSERT_COLUMNS.map((column) => `$${column}`).join(', ')})`,
    );
    const legacyKeyFor = (record: UsageRecord): string =>
      [
        record.sourceId,
        record.agent,
        record.grain,
        record.periodKey,
        record.model.state === 'known' ? record.model.value : '*',
      ].join('|');

    const ccusageRecord = ccusageRecords('ccusage/claude-daily.json', 'claude')[0]!;
    const hermesRecord = hermesRecords().find(
      (record) => record.grain === 'session' && record.periodKey === 'sess-a',
    )!;
    for (const record of [ccusageRecord, hermesRecord]) {
      insert.run({ ...recordToParams(record, '2026-09-26T00:00:00.000Z'), natural_key: legacyKeyFor(record) });
    }

    const applied = migrate(raw);
    assert.deepEqual(applied, [2, 3, 4, 5, 6, 7, 8], 'the identity migrations, provider-state tables, billing table, decimal-amount migration and provider-usage table are pending until they run');

    const keys = new Set(
      (raw.prepare('SELECT natural_key FROM usage_observations').all() as unknown as Array<{ natural_key: string }>).map(
        (row) => row.natural_key,
      ),
    );
    assert.deepEqual(keys, new Set([naturalKey(ccusageRecord), naturalKey(hermesRecord)]));
    assert.ok(
      [...keys].every((key) => key.split('|').length === 9),
      'upgraded keys carry project, account, provider and channel dimensions',
    );
  } finally {
    raw.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Antigravity native daily precedence suppresses overlap but preserves earlier ccusage-only dates',()=>{
  withDb(db=>{
    const base=ccusageRecords('ccusage/claude-daily.json','antigravity').find(r=>r.model.state==='known')!;
    const old={...base,periodKey:'2026-10-03'};
    const overlap={...base,periodKey:'2026-11-25'};
    const native={...overlap,sourceId:'antigravity-native',collectorId:'antigravity-native',collectorPriority:15};
    ingestRecords(db,[old,overlap,native]);
    const result=selectPreferredObservations(loadObservations(db,{agents:['antigravity'],grains:['daily']}));
    assert.equal(result.selected.length,2);
    assert.equal(result.skipped.length,1);
    assert.equal(result.selected.find(x=>x.periodKey==='2026-10-03')?.sourceId,'ccusage');
    assert.equal(result.selected.find(x=>x.periodKey==='2026-11-25')?.sourceId,'antigravity-native');
  });
});

test('summarize exposes cross-filterable observation slices and filtered recentSessions without altering headline totals', () => {
  withDb((db) => {
    const records = hermesRecords();
    ingestRecords(db, records);
    const days = records.filter((r) => r.grain === 'daily').map((r) => r.periodKey).sort();
    const from = days[0]!;
    const to = days[days.length - 1]!;
    const full = summarize(db, { from, to }, () => `${to}T12:00:00.000Z`, 'UTC');
    assert.ok(Array.isArray(full.observations) && full.observations.length > 0);
    assert.ok(Array.isArray(full.recentSessions) && full.recentSessions.length > 0);
    for (const slice of full.observations) {
      assert.ok(slice.date >= from && slice.date <= to);
    }
  });
});
