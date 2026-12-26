import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HermesStateDbCollector } from '../src/collectors/hermes/collector.ts';
import { createSyntheticHermesDb, sampleSessions } from './helpers/hermes-db.ts';
import { valueOf } from '../src/domain/availability.ts';
import { openDatabase } from '../src/storage/db.ts';
import { ingestRecords, snapshotPruneOptions } from '../src/storage/ingest.ts';
import { loadObservations } from '../src/storage/query.ts';
import { normalizeHermesSessions } from '../src/collectors/hermes/normalize.ts';
import { readSessionRows } from '../src/collectors/hermes/reader.ts';
import { parseReport } from '../src/collectors/ccusage/parse.ts';
import { normalizeReport } from '../src/collectors/ccusage/normalize.ts';
import { readFixtureJson } from './helpers/fixtures.ts';

test('collector dedup preserves same-day/model rows from different projects', async () => {
  const seed = sampleSessions()[0]!;
  const fixture = createSyntheticHermesDb([
    { ...seed, id: 'project-a', cwd: 'C:/work/a', git_repo_root: 'C:/work/a' },
    { ...seed, id: 'project-b', started_at: seed.started_at! + 60, cwd: 'C:/work/b', git_repo_root: 'C:/work/b' },
  ]);
  try {
    const subject = new HermesStateDbCollector({
      discovery: {
        env: { HERMES_HOME: fixture.directory },
        home: 'C:/Users/tester',
        platform: process.platform,
      },
    });
    const result = await subject.collect({ timeZone: 'UTC', home: 'C:/Users/tester' });
    assert.equal(result.status, 'ok');
    const daily = result.data.filter((record) => record.grain === 'daily');
    assert.equal(daily.length, 2);
    assert.deepEqual(new Set(daily.map((record) => record.project?.label)), new Set(['a', 'b']));
  } finally {
    fixture.cleanup();
  }
});

test('multi-home collection deduplicates sessions before daily aggregation', async () => {
  const seed = sampleSessions()[0]!;
  const first = createSyntheticHermesDb([
    { ...seed, id: 'shared', input_tokens: 1000, cwd: 'C:/work/shared', git_repo_root: 'C:/work/shared' },
  ]);
  const second = createSyntheticHermesDb([
    { ...seed, id: 'shared', input_tokens: 999999, cwd: 'C:/work/other', git_repo_root: 'C:/work/other' },
    { ...seed, id: 'second-only', started_at: seed.started_at! + 60, input_tokens: 400, cwd: 'C:/work/shared', git_repo_root: 'C:/work/shared' },
  ]);
  try {
    const subject = new HermesStateDbCollector({
      discovery: {
        env: { HERMES_HOME: [first.directory, second.directory].join(',') },
        home: 'C:/Users/tester',
        platform: process.platform,
      },
    });
    const result = await subject.collect({ timeZone: 'UTC', home: 'C:/Users/tester' });
    const sessions = result.data.filter((record) => record.grain === 'session');
    const shared = sessions.find((record) => record.periodKey === 'shared')!;
    assert.equal(valueOf(shared.tokens.input), 1000, 'first discovered copy of duplicate session wins');
    assert.equal(sessions.length, 2);
    const daily = result.data.filter((record) => record.grain === 'daily' && record.project?.label === 'shared');
    assert.equal(daily.length, 1);
    assert.equal(valueOf(daily[0]!.tokens.input), 1400);
    assert.ok(result.diagnostics.some((entry) => entry.code === 'hermes_duplicate_sessions_skipped'));
  } finally {
    first.cleanup();
    second.cleanup();
  }
});

const hermesRecordsFromDb = (dbPath: string) =>
  normalizeHermesSessions(readSessionRows(dbPath).rows, {
    timeZone: 'UTC',
    recordedAt: '2026-09-26T00:00:00.000Z',
    home: 'C:/Users/tester',
  });

test('a failed home among successes is partial and does not prune the unread home (P2-2)', async () => {
  const seed = sampleSessions()[0]!;
  const homeA = createSyntheticHermesDb([
    { ...seed, id: 'home-a', cwd: 'C:/work/a', git_repo_root: 'C:/work/a' },
  ]);
  const homeB = createSyntheticHermesDb([
    { ...seed, id: 'home-b', cwd: 'C:/work/b', git_repo_root: 'C:/work/b', input_tokens: 400 },
  ]);
  const unreadableB = createSyntheticHermesDb([], { omitSessionsTable: true });
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-partial-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    const priorA = hermesRecordsFromDb(homeA.dbPath);
    const priorB = hermesRecordsFromDb(homeB.dbPath);
    const unrelated = normalizeReport(parseReport(readFixtureJson('ccusage/claude-daily.json')), {
      agent: 'claude',
      recordedAt: '2026-09-26T00:00:00.000Z',
    }).records;
    ingestRecords(handle.db, [...priorA, ...priorB, ...unrelated]);
    const storedBefore = loadObservations(handle.db);
    assert.ok(storedBefore.some((row) => row.periodKey === 'home-a'));
    assert.ok(storedBefore.some((row) => row.periodKey === 'home-b'));
    assert.ok(storedBefore.some((row) => row.agent === 'claude'));

    const subject = new HermesStateDbCollector({
      discovery: {
        env: { HERMES_HOME: [homeA.directory, unreadableB.directory].join(',') },
        home: 'C:/Users/tester',
        platform: process.platform,
      },
    });
    const result = await subject.collect({ timeZone: 'UTC', home: 'C:/Users/tester' });
    assert.equal(result.status, 'partial', 'an unread discovered home must not look like a complete snapshot');
    assert.ok(result.data.some((record) => record.periodKey === 'home-a'));
    assert.equal(
      result.data.some((record) => record.periodKey === 'home-b'),
      false,
      'home B was unreadable this run, so it cannot emit fresh rows',
    );

    const pruneMissing = snapshotPruneOptions(result.status, result.data);
    assert.equal(pruneMissing, undefined, 'partial collections are not authorized to prune');
    ingestRecords(handle.db, result.data, pruneMissing ? { pruneMissing } : {});

    const stored = loadObservations(handle.db);
    assert.ok(
      stored.some((row) => row.sourceId === 'hermes-statedb' && row.periodKey === 'home-a'),
      'home A observations remain available',
    );
    assert.ok(
      stored.some((row) => row.sourceId === 'hermes-statedb' && row.periodKey === 'home-b'),
      'cached home B observations must survive a partial read',
    );
    assert.ok(stored.some((row) => row.agent === 'claude'), 'unrelated sources must not be touched');
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
    homeA.cleanup();
    homeB.cleanup();
    unreadableB.cleanup();
  }
});

test('complete two-home success still prunes stale rows for that source (P2-2)', async () => {
  const seed = sampleSessions()[0]!;
  const homeA = createSyntheticHermesDb([
    { ...seed, id: 'home-a', cwd: 'C:/work/a', git_repo_root: 'C:/work/a' },
  ]);
  const homeB = createSyntheticHermesDb([
    { ...seed, id: 'home-b', cwd: 'C:/work/b', git_repo_root: 'C:/work/b', input_tokens: 400 },
  ]);
  const stale = createSyntheticHermesDb([
    { ...seed, id: 'stale-home', cwd: 'C:/work/stale', git_repo_root: 'C:/work/stale' },
  ]);
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-complete-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    ingestRecords(handle.db, [
      ...hermesRecordsFromDb(homeA.dbPath),
      ...hermesRecordsFromDb(homeB.dbPath),
      ...hermesRecordsFromDb(stale.dbPath),
    ]);

    const subject = new HermesStateDbCollector({
      discovery: {
        env: { HERMES_HOME: [homeA.directory, homeB.directory].join(',') },
        home: 'C:/Users/tester',
        platform: process.platform,
      },
    });
    const result = await subject.collect({ timeZone: 'UTC', home: 'C:/Users/tester' });
    assert.equal(result.status, 'ok');
    const pruneMissing = snapshotPruneOptions(result.status, result.data);
    assert.ok(pruneMissing, 'a complete successful snapshot may prune');
    const ingested = ingestRecords(handle.db, result.data, { pruneMissing });
    assert.ok(ingested.deleted > 0, 'stale rows from the same source/agent are removed');

    const stored = loadObservations(handle.db, { agents: ['hermes'] });
    assert.ok(stored.some((row) => row.periodKey === 'home-a'));
    assert.ok(stored.some((row) => row.periodKey === 'home-b'));
    assert.equal(
      stored.some((row) => row.periodKey === 'stale-home'),
      false,
      'a complete two-home snapshot still deletes rows the source no longer emits',
    );
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
    homeA.cleanup();
    homeB.cleanup();
    stale.cleanup();
  }
});

test('every discovered home failing is an error, not a false empty success (P2-2)', async () => {
  const first = createSyntheticHermesDb([], { omitSessionsTable: true });
  const second = createSyntheticHermesDb([], { omitSessionsTable: true });
  try {
    const subject = new HermesStateDbCollector({
      discovery: {
        env: { HERMES_HOME: [first.directory, second.directory].join(',') },
        home: 'C:/Users/tester',
        platform: process.platform,
      },
    });
    const result = await subject.collect({ timeZone: 'UTC', home: 'C:/Users/tester' });
    assert.equal(result.status, 'error');
    assert.equal(result.data.length, 0);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
