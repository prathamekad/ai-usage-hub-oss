import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReport, parseReportText } from '../src/collectors/ccusage/parse.ts';
import { readFixture, readFixtureJson } from './helpers/fixtures.ts';

test('parses the unified daily shape with metadata agents', () => {
  const report = parseReport(readFixtureJson('ccusage/unified-daily.json'));
  assert.equal(report.kind, 'daily');
  assert.equal(report.rows.length, 2);
  assert.deepEqual(report.unpricedModels, ['union-alpha']);

  const first = report.rows[0]!;
  assert.equal(first.periodKey, '2026-09-24');
  assert.equal(first.agent, 'all');
  assert.deepEqual(first.metadataAgents, ['claude', 'codex']);
  assert.equal(first.models.length, 2);
  assert.equal(first.rowCacheWrite, 1000);
  assert.equal(first.rowCost, 5.75);
  assert.equal(first.models[0]!.model, 'claude-opus-5-5');
  assert.equal(first.models[0]!.cost, 4.5);
});

test('parses focused claude daily reports and keeps missingPricing', () => {
  const report = parseReport(readFixtureJson('ccusage/claude-daily.json'));
  assert.equal(report.rows.length, 2);
  const second = report.rows[1]!;
  assert.equal(second.models[0]!.model, 'claude-opus-5-5');
  assert.equal(second.models[0]!.missingPricing, true);
  assert.equal(second.models[0]!.cost, 0);
});

test('parses the codex models-map shape including reasoning counters', () => {
  const report = parseReport(readFixtureJson('ccusage/codex-daily.json'));
  const row = report.rows[0]!;
  assert.equal(row.models.length, 2);
  const astra = row.models.find((entry) => entry.model === 'gpt-6-astra');
  assert.ok(astra);
  assert.equal(astra.reasoning, 3000);
  assert.equal(astra.cacheWrite, 0);
  assert.equal(astra.cost, undefined, 'codex focused reports carry no per-model cost');
  assert.equal(row.rowCost, 8.25);
  assert.equal(row.rowReasoning, 3500);
});

test('parses hermes session reports with sessionId and messageCount', () => {
  const report = parseReport(readFixtureJson('ccusage/hermes-session.json'));
  assert.equal(report.kind, 'session');
  assert.equal(report.rows.length, 2);
  assert.equal(report.rows[0]!.periodKey, '20260923_135400_84e5bc');
  assert.equal(report.rows[0]!.messageCount, 2);
});

test('parses project-grouped (instances) reports and keeps the project label', () => {
  const report = parseReport(readFixtureJson('ccusage/projects-instances.json'));
  assert.equal(report.kind, 'daily');
  assert.deepEqual(
    report.rows.map((row) => row.projectLabel).sort(),
    ['ai-usage-hub', 'other-project'],
  );
  assert.equal(report.rows[0]!.rowCost, 1.5);
});

test('partial and malformed rows are skipped with diagnostics, not crashing', () => {
  const report = parseReportJson('ccusage/partial-data.json');
  assert.equal(report.kind, 'daily');
  assert.equal(report.rows.length, 1, 'only the row with a usable period key survives');
  const diagnostics = report.diagnostics.map((entry) => entry.code);
  assert.ok(diagnostics.includes('ccusage_invalid_numeric_field'));
  assert.ok(diagnostics.includes('ccusage_row_without_period'));
  assert.ok(diagnostics.includes('ccusage_row_not_object'));
  const row = report.rows[0]!;
  assert.equal(row.rowOutput, undefined, 'a non-numeric counter is treated as not provided');
  assert.equal(row.rowCacheRead, undefined);
  assert.equal(row.rowTotal, undefined, 'negative values are rejected');
});

test('unknown report shapes are reported instead of being guessed', () => {
  const report = parseReport({ something: 'else' });
  assert.equal(report.kind, 'unknown');
  assert.equal(report.rows.length, 0);
  assert.ok(report.diagnostics.some((entry) => entry.code === 'ccusage_unrecognized_shape'));
});

test('invalid JSON and empty output are classified explicitly', () => {
  const invalid = parseReportText('not json at all');
  assert.equal(invalid.jsonError, 'invalid');
  assert.ok(invalid.diagnostics.some((entry) => entry.code === 'ccusage_invalid_json'));

  const empty = parseReportText('   ');
  assert.equal(empty.jsonError, 'empty');
  assert.ok(empty.diagnostics.some((entry) => entry.code === 'ccusage_empty_output'));
});

test('a BOM-prefixed document still parses (Windows output)', () => {
  const report = parseReportText(`\uFEFF${readFixture('ccusage/codex-daily.json')}`);
  assert.equal(report.rows.length, 1);
});

test('legacy {type,data,summary} shape is accepted with a diagnostic', () => {
  const report = parseReport({
    type: 'daily',
    data: [{ date: '2026-09-01', inputTokens: 10, outputTokens: 5, totalTokens: 15, costUSD: 0.01, models: ['m1'] }],
    summary: { totalCostUSD: 0.01 },
  });
  assert.equal(report.legacyShape, true);
  assert.equal(report.rows.length, 1);
  assert.ok(report.diagnostics.some((entry) => entry.code === 'ccusage_legacy_shape'));
});

test('new unknown fields on rows are ignored (forward compatibility)', () => {
  const report = parseReport({
    daily: [
      {
        date: '2026-09-24',
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
        totalCost: 0.5,
        futureField: { nested: true },
        modelBreakdowns: [{ modelName: 'm-future', inputTokens: 100, outputTokens: 10, cost: 0.5, anotherFuture: 1 }],
      },
    ],
  });
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0]!.models[0]!.model, 'm-future');
});

// Local helper so a malformed fixture can be parsed from text as well.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fixturesRoot } from './helpers/fixtures.ts';

const parseReportJson = (relativePath: string) => parseReportText(readFileSync(path.join(fixturesRoot, relativePath), 'utf8'));
