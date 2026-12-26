import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeHermesSessions } from '../src/collectors/hermes/normalize.ts';
import { readSessionRows } from '../src/collectors/hermes/reader.ts';
import { createSyntheticHermesDb, sampleSessions } from './helpers/hermes-db.ts';
import { valueOf } from '../src/domain/availability.ts';
import { projectIdForPath } from '../src/attribution/project.ts';

const normalize = (sessions = sampleSessions(), options: Parameters<typeof normalizeHermesSessions>[1] = {}) => {
  const fixture = createSyntheticHermesDb(sessions);
  try {
    const { rows } = readSessionRows(fixture.dbPath);
    return normalizeHermesSessions(rows, { timeZone: 'UTC', recordedAt: '2026-09-26T00:00:00.000Z', ...options });
  } finally {
    fixture.cleanup();
  }
};

test('produces one session record per session plus daily model aggregates', () => {
  const records = normalize();
  const sessions = records.filter((record) => record.grain === 'session');
  const daily = records.filter((record) => record.grain === 'daily');
  assert.equal(sessions.length, 2);
  // Two sessions started on different UTC days -> two daily model buckets.
  assert.equal(daily.length, 2);

  const sessionA = sessions.find((record) => record.periodKey === 'sess-a')!;
  assert.equal(valueOf(sessionA.tokens.input), 1000);
  assert.equal(valueOf(sessionA.tokens.output), 200);
  assert.equal(valueOf(sessionA.tokens.cacheRead), 5000);
  assert.equal(valueOf(sessionA.tokens.cacheWrite), 100);
  assert.equal(valueOf(sessionA.tokens.reasoning), 50);
  assert.equal(valueOf(sessionA.tokens.total), 6350, 'total is the sum of the known counters');
  assert.equal(sessionA.provenance, 'exact_local');
  assert.equal(sessionA.confidence, 'high');
});

test('unknown counters propagate into an unknown total instead of a fabricated number', () => {
  const records = normalize();
  const sessionB = records.find((record) => record.grain === 'session' && record.periodKey === 'sess-b')!;
  assert.equal(sessionB.tokens.input.state, 'unknown');
  assert.equal(valueOf(sessionB.tokens.cacheRead), 0, 'explicit zero is preserved');
  assert.equal(sessionB.tokens.total.state, 'unknown', 'a gap in any counter keeps the total unknown');
});

test('estimated and actual costs stay separate and cost_status drives estimate confidence', () => {
  const records = normalize();
  const sessionA = records.find((record) => record.grain === 'session' && record.periodKey === 'sess-a')!;
  assert.equal(valueOf(sessionA.estimatedCost!.amount), 0.75);
  assert.equal(sessionA.estimatedCost!.provenance, 'estimated');
  assert.equal(sessionA.estimatedCost!.confidence, 'medium');
  assert.equal(sessionA.estimatedCost!.note, 'cost_status=estimated');
  assert.equal(sessionA.actualCost, null, 'a locally estimated cost must never be stored as actual');

  const sessionB = records.find((record) => record.grain === 'session' && record.periodKey === 'sess-b')!;
  assert.equal(sessionB.estimatedCost!.amount.state, 'unknown', 'a null estimate with unknown status is unknown, not absent');
  assert.equal(sessionB.estimatedCost!.note, 'cost_status=unknown');
  assert.equal(valueOf(sessionB.actualCost!.amount), 1.25, 'a locally recorded actual charge is preserved');
  assert.equal(sessionB.actualCost!.kind, 'actual');
  assert.equal(sessionB.actualCost!.provenance, 'exact_local');
});

test('unknown cost_status with estimated 0 is an unknown estimate, never a known free $0 (P2-1)', () => {
  const session = {
    ...sampleSessions()[0]!,
    id: 'unknown-zero',
    estimated_cost_usd: 0,
    actual_cost_usd: 2.5,
    cost_status: 'unknown',
    cost_source: 'none',
  };
  const records = normalize([session]);
  const record = records.find((entry) => entry.grain === 'session')!;
  assert.ok(record.estimatedCost, 'the estimate remains present so provenance is not discarded');
  assert.equal(record.estimatedCost!.kind, 'estimated');
  assert.equal(record.estimatedCost!.amount.state, 'unknown');
  assert.equal(valueOf(record.estimatedCost!.amount), undefined);
  assert.equal(record.estimatedCost!.note, 'cost_status=unknown');
  assert.equal(record.estimatedCost!.provenance, 'estimated');
  assert.equal(record.estimatedCost!.confidence, 'low');
  assert.equal(valueOf(record.actualCost!.amount), 2.5, 'actual cost stays independent of the unknown estimate');
  assert.equal(record.actualCost!.kind, 'actual');
});

test('unknown or absent cost_status with a null estimate is unknown, not not_provided (P2-1)', () => {
  for (const status of ['unknown', 'none', null, '']) {
    const session = {
      ...sampleSessions()[0]!,
      id: `unknown-null-${String(status)}`,
      estimated_cost_usd: null,
      actual_cost_usd: null,
      cost_status: status,
      cost_source: 'none',
    };
    const records = normalize([session]);
    const record = records.find((entry) => entry.grain === 'session')!;
    assert.equal(
      record.estimatedCost!.amount.state,
      'unknown',
      `cost_status=${String(status)} + null estimate must be unknown, not a missing cost`,
    );
    assert.equal(record.estimatedCost!.note, 'cost_status=unknown');
    assert.equal(record.actualCost, null, 'a missing actual is not invented from the estimate');
  }
});

test('included_in_subscription zero remains a known zero estimate and is not treated as unknown (P2-1)', () => {
  const session = {
    ...sampleSessions()[0]!,
    id: 'included-zero',
    estimated_cost_usd: 0,
    actual_cost_usd: null,
    cost_status: 'included',
    cost_source: 'subscription',
  };
  const records = normalize([session]);
  const record = records.find((entry) => entry.grain === 'session')!;
  assert.equal(record.estimatedCost!.amount.state, 'known');
  assert.equal(valueOf(record.estimatedCost!.amount), 0, 'included usage may legitimately be a known $0 estimate');
  assert.equal(record.estimatedCost!.note, 'included_in_subscription');
  assert.equal(record.estimatedCost!.confidence, 'high');
  assert.equal(record.actualCost, null, 'included estimates must never be copied into actual cost');
});

test('a proven estimated zero stays a known zero (P2-1)', () => {
  const session = {
    ...sampleSessions()[0]!,
    id: 'estimated-zero',
    estimated_cost_usd: 0,
    actual_cost_usd: null,
    cost_status: 'estimated',
    cost_source: 'official_docs_snapshot',
  };
  const records = normalize([session]);
  const record = records.find((entry) => entry.grain === 'session')!;
  assert.equal(record.estimatedCost!.amount.state, 'known');
  assert.equal(valueOf(record.estimatedCost!.amount), 0);
  assert.equal(record.estimatedCost!.note, 'cost_status=estimated');
  assert.equal(record.estimatedCost!.confidence, 'medium');
});

test('a session carrying both actual and estimated costs keeps both, never copying one into the other', () => {
  const session = {
    ...sampleSessions()[0]!,
    id: 'both-costs',
    estimated_cost_usd: 0.75,
    cost_status: 'estimated',
    actual_cost_usd: 1.25,
  };
  const records = normalize([session]);
  const record = records.find((entry) => entry.grain === 'session')!;
  assert.equal(valueOf(record.actualCost!.amount), 1.25);
  assert.equal(record.actualCost!.kind, 'actual');
  assert.equal(record.actualCost!.provenance, 'exact_local');
  assert.equal(valueOf(record.estimatedCost!.amount), 0.75);
  assert.equal(record.estimatedCost!.kind, 'estimated');
  assert.equal(record.estimatedCost!.provenance, 'estimated');
  assert.notEqual(valueOf(record.actualCost!.amount), valueOf(record.estimatedCost!.amount));
});

test('daily buckets aggregate tokens per model and day', () => {
  const sessions = sampleSessions();
  sessions.push({
    id: 'sess-c',
    source: 'cli',
    model: 'gpt-6-sol',
    started_at: 1_756_000_100,
    input_tokens: 500,
    output_tokens: 100,
    cache_read_tokens: 1000,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    estimated_cost_usd: 0.25,
    cost_status: 'estimated',
    cwd: 'C:/work/projects/alpha',
    profile_name: 'default',
    billing_provider: 'openai-codex',
  });
  const records = normalize(sessions);
  const daily = records.filter(
    (record) => record.grain === 'daily' && record.model.state === 'known' && record.model.value === 'gpt-6-sol',
  );
  assert.equal(daily.length, 1);
  assert.equal(valueOf(daily[0]!.tokens.input), 1500);
  assert.equal(valueOf(daily[0]!.tokens.cacheRead), 6000);
  assert.equal(valueOf(daily[0]!.estimatedCost!.amount), 1.0, 'daily estimates are summed');
  assert.equal(daily[0]!.sessionId.state, 'not_provided', 'a daily aggregate has no single session id');
});

test('duplicate sessions from overlapping state databases are ingested once', () => {
  const session = sampleSessions()[0]!;
  const fixture = createSyntheticHermesDb([session]);
  try {
    const { rows } = readSessionRows(fixture.dbPath);
    const duplicated = [...rows, { ...rows[0]!, inputTokens: 999_999 }];
    const records = normalizeHermesSessions(duplicated, {
      timeZone: 'UTC',
      recordedAt: '2026-09-26T00:00:00.000Z',
    });
    const sessionRecords = records.filter((record) => record.grain === 'session');
    assert.equal(sessionRecords.length, 1);
    assert.equal(valueOf(sessionRecords[0]!.tokens.input), 1000, 'the first occurrence wins');
  } finally {
    fixture.cleanup();
  }
});

test('provider and channel are recorded separately and never invented', () => {
  const records = normalize();
  const sessionA = records.find((record) => record.grain === 'session' && record.periodKey === 'sess-a')!;
  assert.equal(valueOf(sessionA.provider), 'openai');
  assert.equal(sessionA.channel.state, 'not_provided');

  const sessionB = records.find((record) => record.grain === 'session' && record.periodKey === 'sess-b')!;
  assert.equal(sessionB.provider.state, 'unknown', 'a billing channel is not a provider');
  assert.equal(valueOf(sessionB.channel), 'b-ai');
  assert.equal(valueOf(sessionB.account), 'default', 'the Hermes profile is the account');
});

test('project identity is hashed, labelled, and prefers the git repo root', () => {
  const records = normalize(undefined, { home: 'C:/Users/tester' });
  const sessionA = records.find((record) => record.grain === 'session' && record.periodKey === 'sess-a')!;
  assert.equal(sessionA.project!.basis, 'working_directory');
  assert.equal(sessionA.project!.label, 'alpha');
  assert.equal(sessionA.project!.projectId, projectIdForPath('C:/work/projects/alpha', 'C:/Users/tester'));
  assert.equal(JSON.stringify(records).includes('C:/work/projects'), false, 'raw paths never reach records');

  const sessionB = records.find((record) => record.grain === 'session' && record.periodKey === 'sess-b')!;
  assert.equal(sessionB.project!.basis, 'git_repo_root');
  assert.equal(sessionB.project!.label, 'beta');
});

test('user aliases replace the display label without changing the identity', () => {
  const base = normalize(undefined, { home: 'C:/Users/tester' });
  const identity = base.find((record) => record.grain === 'session' && record.periodKey === 'sess-a')!.project!;
  const aliased = normalize(undefined, {
    home: 'C:/Users/tester',
    projectAliases: { [identity.projectId]: 'Alpha (client work)' },
  });
  const record = aliased.find((entry) => entry.grain === 'session' && entry.periodKey === 'sess-a')!;
  assert.equal(record.project!.label, 'Alpha (client work)');
  assert.equal(record.project!.projectId, identity.projectId);
  assert.equal(record.project!.basis, 'user_alias');
});

test('records are timestamped from the source session, with no ended_at invented', () => {
  const records = normalize();
  const sessionA = records.find((record) => record.grain === 'session' && record.periodKey === 'sess-a')!;
  assert.equal(sessionA.timestamps.startedAt, '2025-08-24T01:46:40.000Z');
  assert.equal(sessionA.timestamps.endedAt, '2025-08-24T01:56:40.000Z');
  assert.equal(sessionA.timestamps.recordedAt, '2026-09-26T00:00:00.000Z');

  const sessionB = records.find((record) => record.grain === 'session' && record.periodKey === 'sess-b')!;
  assert.equal(sessionB.timestamps.endedAt, undefined, 'a missing end time stays missing');
});

test('day bucketing follows the requested time zone', () => {
  // 2025-08-24T02:26:40Z is 2025-08-24 07:56 in Asia/Kolkata and 2025-08-23 in UTC-5.
  const utc = normalize(undefined, { timeZone: 'UTC' });
  const kolkata = normalize(undefined, { timeZone: 'Asia/Kolkata' });
  const chicago = normalize(undefined, { timeZone: 'America/Chicago' });
  const dayOf = (records: ReturnType<typeof normalize>, id: string) =>
    records.find((record) => record.grain === 'session' && record.periodKey === id) !== undefined;

  assert.ok(dayOf(utc, 'sess-a'));
  const utcDays = new Set(utc.filter((record) => record.grain === 'daily').map((record) => record.periodKey));
  const chicagoDays = new Set(chicago.filter((record) => record.grain === 'daily').map((record) => record.periodKey));
  const kolkataDays = new Set(kolkata.filter((record) => record.grain === 'daily').map((record) => record.periodKey));
  assert.ok(utcDays.has('2025-08-24'));
  assert.ok(chicagoDays.has('2025-08-23'));
  assert.ok(kolkataDays.has('2025-08-24'));
});

test('raw hashes are deterministic and change only when telemetry changes', () => {
  const first = normalize();
  const second = normalize();
  const hashOf = (records: typeof first, id: string) =>
    records.find((record) => record.grain === 'session' && record.periodKey === id)!.rawHash;
  assert.equal(hashOf(first, 'sess-a'), hashOf(second, 'sess-a'));
  assert.notEqual(hashOf(first, 'sess-a'), hashOf(first, 'sess-b'));
});

test('daily buckets preserve project boundaries for the same day and model (P1-1)', () => {
  const sessions = sampleSessions();
  const first = { ...sessions[0]!, id: 'project-a', git_repo_root: 'C:/work/projects/a', cwd: 'C:/work/projects/a' };
  const second = {
    ...sessions[0]!,
    id: 'project-b',
    started_at: sessions[0]!.started_at! + 60,
    git_repo_root: 'C:/work/projects/b',
    cwd: 'C:/work/projects/b',
    input_tokens: 400,
  };
  const records = normalize([first, second], { home: 'C:/Users/tester' });
  const daily = records.filter((record) => record.grain === 'daily' && record.model.state === 'known' && record.model.value === 'gpt-6-sol');

  // Two source sessions on the same local day, same model and same source, in
  // different projects. The pre-repair identical (date|model) bucket collapsed
  // them into one row that inherited the first project's identity.
  assert.equal(daily.length, 2, 'same-day/same-model sessions in different projects must not collapse');

  const projectIdA = projectIdForPath('C:/work/projects/a', 'C:/Users/tester');
  const projectIdB = projectIdForPath('C:/work/projects/b', 'C:/Users/tester');
  assert.deepEqual(new Set(daily.map((record) => record.project?.projectId)), new Set([projectIdA, projectIdB]));
  assert.deepEqual(new Set(daily.map((record) => record.project?.label)), new Set(['a', 'b']));
  assert.equal(valueOf(daily.find((record) => record.project?.projectId === projectIdA)!.tokens.input), 1000);
  assert.equal(
    valueOf(daily.find((record) => record.project?.projectId === projectIdB)!.tokens.input),
    400,
    'project B holds only its own usage and cannot inherit project A tokens',
  );

  // The daily rows sum to exactly the sessions they aggregate at the same grain.
  const sessionTotal = records
    .filter((record) => record.grain === 'session')
    .reduce((sum, record) => sum + (valueOf(record.tokens.total) ?? 0), 0);
  const dailyTotal = daily.reduce((sum, record) => sum + (valueOf(record.tokens.total) ?? 0), 0);
  assert.equal(dailyTotal, sessionTotal, 'daily rows sum to the corresponding sessions');
  assert.equal(dailyTotal, 12_100, '6350 (project A) + 5750 (project B)');
});

test('xai oauth billing labels normalize to provider xai', () => {
  for (const label of ['xai-oauth', 'xai_oauth']) {
    const session = { ...sampleSessions()[0]!, id: `xai-${label}`, billing_provider: label };
    const records = normalize([session]);
    const record = records.find((entry) => entry.grain === 'session')!;
    assert.equal(valueOf(record.provider), 'xai', `${label} must canonicalize to xai`);
    assert.equal(record.channel.state, 'not_provided', 'an oauth label is a provider form, not a billing channel');
  }
});

test('missing optional token columns stay not_provided through normalization', () => {
  const fixture = createSyntheticHermesDb([sampleSessions()[0]!], { omitColumns: ['cache_write_tokens'] });
  try {
    const { rows } = readSessionRows(fixture.dbPath);
    const records = normalizeHermesSessions(rows, { timeZone: 'UTC', recordedAt: '2026-09-26T00:00:00.000Z' });
    const session = records.find((record) => record.grain === 'session')!;
    assert.equal(session.tokens.cacheWrite.state, 'not_provided');
    assert.equal(session.tokens.total.state, 'known', 'a schema-absent dimension does not poison a derived total');
  } finally {
    fixture.cleanup();
  }
});

test('home-directory sessions use a non-identifying project label', () => {
  const session = {
    ...sampleSessions()[0]!,
    id: 'home-session',
    git_repo_root: null,
    cwd: 'C:/Users/tester',
  };
  const records = normalize([session], { home: 'C:/Users/tester' });
  const record = records.find((entry) => entry.grain === 'session')!;
  assert.equal(record.project!.label, 'Home');
  assert.equal(JSON.stringify(record).includes('tester'), false);
});

test('raw hash changes when provider attribution changes', () => {
  const base = { ...sampleSessions()[0]!, id: 'provider-hash', billing_provider: 'openai-codex' };
  const changed = { ...base, billing_provider: 'xai-oauth' };
  const first = normalize([base]).find((entry) => entry.grain === 'session')!;
  const second = normalize([changed]).find((entry) => entry.grain === 'session')!;
  assert.notEqual(first.rawHash, second.rawHash);
});

test('raw hash changes when session timestamps change', () => {
  const seed = sampleSessions()[0]!;
  const base = { ...seed, id: 'timestamp-hash' };
  const shifted = { ...base, started_at: base.started_at! + 600, ended_at: base.ended_at! + 600 };
  const first = normalize([base]).find((entry) => entry.grain === 'session')!;
  const second = normalize([shifted]).find((entry) => entry.grain === 'session')!;
  assert.notEqual(first.rawHash, second.rawHash, 'a source timestamp change must rewrite the stored row');
});

test('daily buckets preserve account/profile boundaries', () => {
  const seed = sampleSessions()[0]!;
  const sessions = [
    { ...seed, id: 'profile-a', profile_name: 'profile-a', cwd: 'C:/work/shared', git_repo_root: 'C:/work/shared' },
    { ...seed, id: 'profile-b', profile_name: 'profile-b', started_at: seed.started_at! + 60, cwd: 'C:/work/shared', git_repo_root: 'C:/work/shared' },
  ];
  const records = normalize(sessions, { home: 'C:/Users/tester' });
  const daily = records.filter((record) => record.grain === 'daily');
  assert.equal(daily.length, 2);
  assert.deepEqual(new Set(daily.map((record) => valueOf(record.account))), new Set(['profile-a', 'profile-b']));
});

test('daily buckets preserve provider and billing-channel boundaries', () => {
  const seed = sampleSessions()[0]!;
  const sessions = [
    { ...seed, id: 'provider-a', billing_provider: 'openai-codex', cwd: 'C:/work/shared', git_repo_root: 'C:/work/shared' },
    { ...seed, id: 'provider-b', billing_provider: 'xai-oauth', started_at: seed.started_at! + 60, cwd: 'C:/work/shared', git_repo_root: 'C:/work/shared' },
    { ...seed, id: 'channel-a', billing_provider: 'b-ai', started_at: seed.started_at! + 120, cwd: 'C:/work/shared', git_repo_root: 'C:/work/shared' },
  ];
  const records = normalize(sessions, { home: 'C:/Users/tester' });
  const daily = records.filter((record) => record.grain === 'daily');
  assert.equal(daily.length, 3);
  assert.deepEqual(new Set(daily.map((record) => valueOf(record.provider)).filter(Boolean)), new Set(['openai', 'xai']));
  assert.ok(daily.some((record) => valueOf(record.channel) === 'b-ai'));
});
