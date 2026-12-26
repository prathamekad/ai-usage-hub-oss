import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/storage/db.ts';
import { ingestRecords, countObservations } from '../src/storage/ingest.ts';
import { summarize } from '../src/storage/query.ts';
import { ingestProviderUsageRecords } from '../src/storage/provider-usage-ingest.ts';
import { countProviderUsageRecords, loadProviderUsageRecords } from '../src/storage/provider-usage-query.ts';
import { known, notProvided, valueOf } from '../src/domain/availability.ts';
import { withProviderUsageHash } from '../src/domain/records.ts';
import type { ProviderUsageRecord } from '../src/domain/records.ts';
import { tokenCounts } from '../src/domain/tokens.ts';
import { parseReport } from '../src/collectors/ccusage/parse.ts';
import { normalizeReport } from '../src/collectors/ccusage/normalize.ts';
import { readFixtureJson } from './helpers/fixtures.ts';
import { ANTHROPIC_USAGE_SECTION, OPENAI_USAGE_SECTION, formatProviderUsageLine } from '../src/cli/format-provider-state.ts';

const withDb = <T>(run: (db: DatabaseSync) => T): T => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-provider-usage-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    return run(handle.db);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
};

const usageRecord = (overrides: Partial<ProviderUsageRecord> = {}): ProviderUsageRecord =>
  withProviderUsageHash({
    sourceId: 'openai-org-usage',
    collectorId: 'openai-org-usage',
    provider: 'OpenAI',
    account: notProvided<string>(),
    usageKind: 'model_tokens',
    periodStart: '2026-09-20T00:00:00.000Z',
    periodEnd: '2026-09-21T00:00:00.000Z',
    model: known('gpt-4.1'),
    serviceTier: known('default'),
    tokens: tokenCounts({
      input: known(10),
      output: known(4),
      cacheRead: known(2),
      cacheWrite: known(1),
      reasoning: notProvided<number>(),
      total: known(17),
    }),
    providerInputTotal: known(12),
    modelRequests: known(3),
    webSearchRequests: notProvided<number>(),
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt: '2026-09-27T00:00:00.000Z',
    ...overrides,
  });

test('first observation inserts; corrected counters update; identical and observedAt-only recollection are unchanged', () => {
  withDb((db) => {
    const first = ingestProviderUsageRecords(db, [usageRecord()]);
    assert.deepEqual(first, { inserted: 1, updated: 0, unchanged: 0 });

    const identical = ingestProviderUsageRecords(db, [usageRecord({ observedAt: '2026-09-28T00:00:00.000Z' })]);
    assert.deepEqual(identical, { inserted: 0, updated: 0, unchanged: 1 });
    assert.equal(loadProviderUsageRecords(db)[0]!.observedAt, '2026-09-27T00:00:00.000Z');

    const corrected = usageRecord({
      tokens: tokenCounts({
        input: known(11),
        output: known(4),
        cacheRead: known(2),
        cacheWrite: known(1),
        reasoning: notProvided<number>(),
        total: known(18),
      }),
      providerInputTotal: known(13),
    });
    const updated = ingestProviderUsageRecords(db, [corrected]);
    assert.deepEqual(updated, { inserted: 0, updated: 1, unchanged: 0 });
    assert.equal(countProviderUsageRecords(db), 1);
    assert.equal(valueOf(loadProviderUsageRecords(db)[0]!.tokens.input), 11);
  });
});

test('known zero is stored as known zero and MAX_SAFE_INTEGER is accepted', () => {
  withDb((db) => {
    ingestProviderUsageRecords(db, [
      usageRecord({
        tokens: tokenCounts({
          input: known(0),
          output: known(0),
          cacheRead: known(0),
          cacheWrite: known(0),
          total: known(0),
        }),
        providerInputTotal: known(0),
        modelRequests: known(Number.MAX_SAFE_INTEGER),
      }),
    ]);
    const stored = loadProviderUsageRecords(db)[0]!;
    assert.equal(stored.tokens.input.state, 'known');
    assert.equal(valueOf(stored.tokens.input), 0);
    assert.equal(valueOf(stored.modelRequests), Number.MAX_SAFE_INTEGER);
  });
});

test('storage rejects negative and fractional known counters', () => {
  withDb((db) => {
    assert.throws(() => ingestProviderUsageRecords(db, [usageRecord({ modelRequests: known(-1) })]));
    assert.throws(() => ingestProviderUsageRecords(db, [usageRecord({ modelRequests: known(1.5) })]));
    assert.equal(countProviderUsageRecords(db), 0);
  });
});

test('provider-usage batch ingest is transactional', () => {
  withDb((db) => {
    const valid = usageRecord();
    const invalid = usageRecord({
      model: known('other'),
      modelRequests: known(-5),
    });
    assert.throws(() => ingestProviderUsageRecords(db, [valid, invalid]));
    assert.equal(countProviderUsageRecords(db), 0);
  });
});

test('provider usage never enters usage_observations and does not change local summarize()', () => {
  withDb((db) => {
    const local = normalizeReport(parseReport(readFixtureJson('ccusage/unified-daily.json')), {
      agent: 'claude',
      recordedAt: '2026-09-26T00:00:00.000Z',
    }).records;
    ingestRecords(db, local);
    const beforeCount = countObservations(db);
    const beforeSummary = summarize(db);

    ingestProviderUsageRecords(db, [usageRecord()]);
    assert.equal(countObservations(db), beforeCount);
    const afterSummary = summarize(db);
    assert.deepEqual(afterSummary.byAgent, beforeSummary.byAgent);
    assert.deepEqual(afterSummary.byDay, beforeSummary.byDay);
    assert.equal(afterSummary.skippedObservations, beforeSummary.skippedObservations);
    assert.equal(countProviderUsageRecords(db), 1);
    const json = {
      summary: afterSummary,
      providerUsage: loadProviderUsageRecords(db),
    };
    assert.equal('providerUsage' in json, true);
    assert.equal(JSON.stringify(json.summary).includes('openai-org-usage'), false);
    assert.equal('combinedTotal' in json, false);
    assert.equal('universalTotal' in json, false);
    assert.equal('coveragePercent' in json, false);
  });
});

test('CLI sections say provider usage is not additive to local agent history', () => {
  assert.match(OPENAI_USAGE_SECTION, /not additive to local agent history/);
  assert.match(ANTHROPIC_USAGE_SECTION, /not additive to local agent history/);
  const line = formatProviderUsageLine(usageRecord());
  assert.match(line, /model=gpt-4.1/);
  assert.match(line, /tier=default/);
  assert.match(line, /uncached=10/);
});
