import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readSessionRows } from '../src/collectors/hermes/reader.ts';
import { createSyntheticHermesDb, sampleSessions } from './helpers/hermes-db.ts';

test('reads telemetry rows from a synthetic state database', () => {
  const fixture = createSyntheticHermesDb(sampleSessions());
  try {
    const result = readSessionRows(fixture.dbPath);
    assert.equal(result.diagnostics.filter((entry) => entry.level === 'error').length, 0);
    assert.equal(result.rows.length, 2);
    const first = result.rows[0]!;
    assert.equal(first.sessionId, 'sess-a');
    assert.equal(first.model, 'gpt-6-sol');
    assert.equal(first.inputTokens, 1000);
    assert.equal(first.estimatedCostUsd, 0.75);
    assert.equal(first.workingDirectory, 'C:/work/projects/alpha');
  } finally {
    fixture.cleanup();
  }
});

test('NULL counters stay NULL (unknown) and are never converted to zero', () => {
  const fixture = createSyntheticHermesDb(sampleSessions());
  try {
    const second = readSessionRows(fixture.dbPath).rows.find((row) => row.sessionId === 'sess-b')!;
    assert.equal(second.inputTokens, null, 'unknown input must not become 0');
    assert.equal(second.reasoningTokens, null);
    assert.equal(second.cacheReadTokens, 0, 'an explicit zero is preserved as zero');
    assert.equal(second.actualCostUsd, 1.25);
    assert.equal(second.estimatedCostUsd, null);
  } finally {
    fixture.cleanup();
  }
});

test('missing database file yields a diagnostic, not an exception', () => {
  const result = readSessionRows('C:/definitely/not/here/state.db');
  assert.equal(result.rows.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'hermes_db_open_failed'));
});

test('a database without a sessions table is reported as missing schema', () => {
  const fixture = createSyntheticHermesDb([], { omitSessionsTable: true });
  try {
    const result = readSessionRows(fixture.dbPath);
    assert.equal(result.rows.length, 0);
    assert.ok(result.diagnostics.some((entry) => entry.code === 'hermes_schema_missing_sessions'));
  } finally {
    fixture.cleanup();
  }
});

test('missing required columns are reported as an incompatible schema', () => {
  const fixture = createSyntheticHermesDb(sampleSessions(), { omitColumns: ['model'] });
  try {
    const result = readSessionRows(fixture.dbPath);
    assert.equal(result.rows.length, 0);
    const diagnostic = result.diagnostics.find((entry) => entry.code === 'hermes_schema_incompatible');
    assert.ok(diagnostic);
    assert.match(diagnostic.message, /model/);
  } finally {
    fixture.cleanup();
  }
});

test('missing optional columns degrade to not provided with a warning', () => {
  const fixture = createSyntheticHermesDb(sampleSessions(), {
    omitColumns: ['cache_write_tokens', 'reasoning_tokens'],
  });
  try {
    const result = readSessionRows(fixture.dbPath);
    assert.equal(result.rows.length, 2);
    assert.ok(result.diagnostics.some((entry) => entry.code === 'hermes_optional_columns_missing'));
    assert.equal(result.rows[0]!.cacheWriteTokens, null);
    assert.deepEqual(
      [...result.rows[0]!.missingColumns].sort(),
      ['cache_write_tokens', 'reasoning_tokens'],
    );
  } finally {
    fixture.cleanup();
  }
});

test('sessions with entirely zero usage are skipped and counted', () => {
  const sessions = sampleSessions();
  sessions.push({
    id: 'sess-empty',
    source: 'cli',
    model: 'gpt-6-sol',
    started_at: 1_756_100_000,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    estimated_cost_usd: 0,
    actual_cost_usd: 0,
  });
  const fixture = createSyntheticHermesDb(sessions);
  try {
    const result = readSessionRows(fixture.dbPath);
    assert.equal(result.rows.length, 2);
    assert.equal(result.skippedZeroUsage, 1);
    assert.equal(result.rows.some((row) => row.sessionId === 'sess-empty'), false);
  } finally {
    fixture.cleanup();
  }
});

test('rows with a NULL model are skipped', () => {
  const sessions = sampleSessions();
  sessions.push({
    id: 'sess-nomodel',
    source: 'cli',
    model: null,
    started_at: 1_756_100_000,
    input_tokens: 5,
    output_tokens: 5,
  });
  const fixture = createSyntheticHermesDb(sessions);
  try {
    const result = readSessionRows(fixture.dbPath);
    assert.equal(result.rows.length, 2);
    assert.equal(result.rows.some((row) => row.sessionId === 'sess-nomodel'), false);
  } finally {
    fixture.cleanup();
  }
});

test('content-bearing columns are never read, even when present', () => {
  const fixture = createSyntheticHermesDb(sampleSessions(), { withContentColumns: true });
  try {
    const result = readSessionRows(fixture.dbPath);
    assert.equal(result.rows.length, 2);
    const serialized = JSON.stringify(result.rows);
    for (const forbidden of ['system_prompt', 'title', 'last_activity_description']) {
      assert.equal(serialized.includes(forbidden), false);
    }
  } finally {
    fixture.cleanup();
  }
});

test('the reader never writes to the source database', () => {
  const fixture = createSyntheticHermesDb(sampleSessions());
  try {
    // Opening the same file for writing after the reader ran must still work,
    // which would fail if the reader had left a stale lock or partial WAL state.
    readSessionRows(fixture.dbPath);
    const db = new DatabaseSync(fixture.dbPath);
    const count = db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number };
    assert.equal(count.n, 2, 'the reader must not have modified rows');
    db.exec('BEGIN IMMEDIATE; COMMIT;');
    db.close();
  } finally {
    fixture.cleanup();
  }
});
