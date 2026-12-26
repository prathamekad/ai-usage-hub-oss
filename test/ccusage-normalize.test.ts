import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReport } from '../src/collectors/ccusage/parse.ts';
import { normalizeReport } from '../src/collectors/ccusage/normalize.ts';
import { valueOf } from '../src/domain/availability.ts';
import { readFixtureJson } from './helpers/fixtures.ts';

const normalize = (fixture: string, agent: string) =>
  normalizeReport(parseReport(readFixtureJson(fixture)), { agent, recordedAt: '2026-09-26T00:00:00.000Z' });

test('unified daily: per-model records plus an aggregate record, no double counting', () => {
  const { records } = normalize('ccusage/unified-daily.json', 'all');
  const day = records.filter((record) => record.periodKey === '2026-09-24');
  const models = day.filter((record) => record.model.state === 'known');
  const aggregates = day.filter((record) => record.model.state === 'not_applicable');

  assert.equal(models.length, 2);
  assert.equal(aggregates.length, 1, 'the day has a row-level cost and therefore an aggregate record');

  const totalOf = (rows: typeof day) =>
    rows.reduce((sum, record) => sum + (record.tokens.total.state === 'known' ? record.tokens.total.value : 0), 0);
  assert.equal(totalOf(day), 971000, 'models + aggregate must equal the reported day total exactly');

  const aggregate = aggregates[0]!;
  assert.equal(valueOf(aggregate.tokens.total), 0, 'nothing is left unattributed in this fixture');
  assert.equal(valueOf(aggregate.estimatedCost!.amount), 5.75);
  assert.equal(aggregate.estimatedCost!.note, 'row_total');
});

test('the second day aggregate keeps unpriced row cost unknown rather than free', () => {
  const { records } = normalize('ccusage/unified-daily.json', 'all');
  const day = records.filter((record) => record.periodKey === '2026-09-25');
  const aggregate = day.find((record) => record.model.state === 'not_applicable');
  assert.ok(aggregate, 'aggregate exists because the row cost is reported');
  assert.equal(
    aggregate.estimatedCost!.amount.state,
    'unknown',
    'ccusage charges unpriced usage at 0; the stored cost must stay unknown, not zero',
  );
  assert.equal(aggregate.estimatedCost!.note, 'missing_pricing');
  const model = day.find((record) => record.model.state === 'known')!;
  assert.equal(model.estimatedCost!.amount.state, 'unknown');
  assert.equal(model.estimatedCost!.note, 'missing_pricing');
});

test('focused claude report: priced day keeps its cost, unpriced day stays unknown', () => {
  const { records } = normalize('ccusage/claude-daily.json', 'claude');
  const priced = records.find((record) => record.periodKey === '2026-09-24' && record.model.state === 'not_applicable')!;
  assert.equal(valueOf(priced.estimatedCost!.amount), 3.5);
  assert.equal(priced.estimatedCost!.confidence, 'medium');

  const unpriced = records.find((record) => record.periodKey === '2026-09-25' && record.model.state === 'known')!;
  assert.equal(unpriced.estimatedCost!.amount.state, 'unknown');
  assert.equal(unpriced.estimatedCost!.note, 'missing_pricing');
});

test('codex report: reasoning is attributed to models and the aggregate carries the row cost', () => {
  const { records } = normalize('ccusage/codex-daily.json', 'codex');
  const models = records.filter((record) => record.model.state === 'known');
  assert.equal(models.length, 2);
  const reasoning = models.reduce(
    (sum, record) => sum + (record.tokens.reasoning.state === 'known' ? record.tokens.reasoning.value : 0),
    0,
  );
  assert.equal(reasoning, 3500, 'per-model reasoning sums to the row reasoning total');

  const aggregate = records.find((record) => record.model.state === 'not_applicable')!;
  assert.equal(valueOf(aggregate.tokens.total), 0);
  assert.equal(valueOf(aggregate.estimatedCost!.amount), 8.25);
  assert.equal(
    aggregate.estimatedCost!.note,
    'row_total_includes_unpriced_models',
    'codex per-model entries carry no cost, so the row cost is flagged as not distributed',
  );
  const model = models[0]!;
  assert.equal(model.estimatedCost!.amount.state, 'unknown');
  assert.equal(model.estimatedCost!.note, 'per_model_cost_not_reported');
});

test('session grain carries the session id and no project attribution without a label', () => {
  const { records } = normalize('ccusage/hermes-session.json', 'hermes');
  const session = records.find((record) => record.periodKey === '20260924_090000_2ab7de' && record.model.state === 'known')!;
  assert.equal(session.grain, 'session');
  assert.equal(valueOf(session.sessionId), '20260924_090000_2ab7de');
  assert.equal(session.project, null);
  assert.equal(session.provenance, 'reconstructed_local');
  assert.equal(session.provider.state, 'unknown', 'ccusage does not report a provider; we must not invent one');
});

test('project-grouped reports produce project identities without raw paths', () => {
  const { records } = normalize('ccusage/projects-instances.json', 'claude');
  const withProject = records.filter((record) => record.project !== null);
  assert.equal(withProject.length, records.length);
  const labels = [...new Set(withProject.map((record) => record.project!.label))].sort();
  assert.deepEqual(labels, ['ai-usage-hub', 'other-project']);
  for (const record of withProject) {
    assert.match(record.project!.projectId, /^ccu_[0-9a-f]{16}$/);
    assert.equal(record.project!.basis, 'project_label', 'ccusage reports a project name, not a path');
  }
  assert.equal(JSON.stringify(records).includes('C:/'), false, 'no path-like strings leak into ccusage records');
});

test('negative remainders are reported and left unknown rather than clamped', () => {
  const { records, diagnostics } = normalizeReport(
    parseReport({
      daily: [
        {
          date: '2026-09-24',
          inputTokens: 100,
          outputTokens: 0,
          totalTokens: 100,
          totalCost: 0.1,
          modelBreakdowns: [{ modelName: 'm1', inputTokens: 500, outputTokens: 0, cost: 0.1 }],
        },
      ],
    }),
    { agent: 'codex' },
  );
  assert.ok(diagnostics.some((entry) => entry.code === 'ccusage_negative_remainder'));
  const aggregate = records.find((record) => record.model.state === 'not_applicable')!;
  assert.equal(aggregate.tokens.input.state, 'unknown');
  assert.equal(aggregate.tokens.total.state, 'unknown', 'an explicit unknown total remainder must not be recomputed as zero');
});

test('records are stable across repeated normalization (deterministic raw hash)', () => {
  const first = normalize('ccusage/unified-daily.json', 'all').records;
  const second = normalize('ccusage/unified-daily.json', 'all').records;
  assert.deepEqual(
    first.map((record) => record.rawHash),
    second.map((record) => record.rawHash),
  );
});

test("raw hash changes when a row's last-activity timestamp changes", () => {
  const report = (lastActivity: string) => ({
    sessions: [
      {
        sessionId: 'sess-1',
        totalTokens: 150,
        totalCost: 0.5,
        modelBreakdowns: [{ modelName: 'gpt-6-sol', inputTokens: 100, outputTokens: 50, totalTokens: 150, cost: 0.5 }],
        metadata: { lastActivity },
      },
    ],
  });
  const first = normalizeReport(parseReport(report('2026-09-24T10:00:00Z')), { agent: 'hermes', recordedAt: '2026-09-26T00:00:00.000Z' }).records;
  const second = normalizeReport(parseReport(report('2026-09-24T11:00:00Z')), { agent: 'hermes', recordedAt: '2026-09-26T00:00:00.000Z' }).records;
  const firstRecord = first.find((record) => record.grain === 'session')!;
  const secondRecord = second.find((record) => record.grain === 'session')!;
  assert.equal(firstRecord.timestamps.endedAt, '2026-09-24T10:00:00Z');
  assert.notEqual(firstRecord.rawHash, secondRecord.rawHash, 'the ended-at timestamp is part of change detection');
});

test('positive row total remainder is preserved even when component remainders are zero', () => {
  const { records, diagnostics } = normalizeReport(
    parseReport({
      daily: [
        {
          date: '2026-09-24',
          inputTokens: 100,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 150,
          totalCost: 0.1,
          modelBreakdowns: [
            {
              modelName: 'm1',
              inputTokens: 100,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
              cost: 0.1,
            },
          ],
        },
      ],
    }),
    { agent: 'opencode' },
  );

  const aggregate = records.find((record) => record.model.state === 'not_applicable')!;
  assert.equal(valueOf(aggregate.tokens.input), 0);
  assert.equal(valueOf(aggregate.tokens.output), 0);
  assert.equal(valueOf(aggregate.tokens.cacheRead), 0);
  assert.equal(valueOf(aggregate.tokens.cacheWrite), 0);
  assert.equal(valueOf(aggregate.tokens.total), 50);
  assert.ok(diagnostics.some((entry) => entry.code === 'ccusage_unattributed_total_remainder'));
});
