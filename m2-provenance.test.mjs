import {test} from 'node:test';
import assert from 'node:assert/strict';
import {attributeProvenance} from './src/desktop/shared/model-provenance.ts';

const pin = [{parserId: 'codex-segment', currentVersion: '2.0.0'}, {parserId: 'hermes-session', currentVersion: '1.4.0'}];
const at = '2026-09-28T12:00:00.000Z';
const row = (over = {}) => ({
  id: 'r1',
  provider: 'openai',
  model: 'gpt-test',
  recordedEffort: 'high',
  reasoningTokens: 9000,
  tokens: 100,
  evidenceClass: 'effective_request',
  role: 'main',
  parserId: 'codex-segment',
  parserVersion: '2.0.0',
  observedAt: at,
  ...over,
});
const card = (over = {}) => ({
  rateId: 'rate-high',
  provider: 'openai',
  model: 'gpt-test',
  effort: 'high',
  kind: 'api_equivalent',
  currency: 'USD',
  usdPerMillion: '3.000000',
  billingArrangement: 'blended_total',
  effectiveFrom: '2026-09-01T00:00:00.000Z',
  effectiveTo: '2026-10-01T00:00:00.000Z',
  ...over,
});

test('legacy parser output cannot change the current effort leader or measured tokens', () => {
  const report = attributeProvenance([
    row({id: 'legacy', parserVersion: '1.9.0', recordedEffort: 'high', tokens: 1_000_000, reasoningTokens: 1}),
    row({id: 'current', recordedEffort: 'low', tokens: 10, reasoningTokens: 1_000_000}),
  ], pin, []);
  assert.equal(report.contract, 'model-provenance-v1');
  assert.equal(report.current.rows, 1);
  assert.equal(report.current.measuredTokens, 10);
  assert.equal(report.legacyIsolated.rows, 1);
  assert.equal(report.legacyIsolated.measuredTokens, 1_000_000);
  assert.equal(report.evidenceClasses.effective_request.rows, 1);
  assert.equal(report.combinations.find(c => c.effort === 'high'), undefined);
  assert.equal(report.combinations.find(c => c.effort === 'low')?.count, 1);
});

test('reasoning token counts never select effort, including when the recorded setting is absent', () => {
  const absent = attributeProvenance([row({recordedEffort: null, reasoningTokens: 50_000})], pin, [card()]);
  const zero = attributeProvenance([row({recordedEffort: null, reasoningTokens: 0})], pin, [card()]);
  assert.equal(absent.current.knownEffortRows, 0);
  assert.equal(absent.current.unknownEffortRows, 1);
  assert.equal(absent.effortSpecificEstimates.length, 0);
  assert.equal(zero.effortSpecificEstimates.length, 0);
  assert.deepEqual(absent.withheld.map(w => w.reason), zero.withheld.map(w => w.reason));
  assert.equal(absent.withheld.some(w => w.reason === 'effort_unknown'), true);
});

test('session and segment settings stay out of effective-request cost and are not pooled', () => {
  const report = attributeProvenance([
    row({id: 'session', evidenceClass: 'session_setting', parserId: 'hermes-session', parserVersion: '1.4.0', role: null, tokens: 40}),
    row({id: 'segment', evidenceClass: 'segment_setting', recordedEffort: 'low', tokens: 60, role: null}),
    row({id: 'request', evidenceClass: 'effective_request', recordedEffort: 'high', tokens: 20}),
  ], pin, [card(), card({rateId: 'rate-low', effort: 'low', usdPerMillion: '1.000000'})]);
  assert.equal(report.evidenceClasses.session_setting.measuredTokens, 40);
  assert.equal(report.evidenceClasses.segment_setting.measuredTokens, 60);
  assert.equal(report.evidenceClasses.effective_request.measuredTokens, 20);
  assert.deepEqual(report.effortSpecificEstimates.map(c => c.id), ['request']);
  assert.equal(report.effortSpecificEstimates[0].numerator, '60000000');
  assert.equal(report.effortSpecificEstimates[0].denominator, '1000000000000');
  assert.equal(report.withheld.find(w => w.id === 'session')?.reason, 'evidence_class_not_effective_request');
  assert.equal(report.withheld.find(w => w.id === 'segment')?.reason, 'evidence_class_not_effective_request');
});

test('roles are separate only when explicit; model names and unlabeled rows do not become main', () => {
  const report = attributeProvenance([
    row({id: 'main', role: 'main', tokens: 5}),
    row({id: 'aux', role: 'auxiliary', model: 'gpt-test', tokens: 7}),
    row({id: 'delegated', role: 'delegated', tokens: 9}),
    row({id: 'named', role: null, model: 'auxiliary-worker', tokens: 11}),
    row({id: 'bad-role', role: 'primary', tokens: 13}),
  ], pin, []);
  assert.equal(report.roles.main.measuredTokens, 5);
  assert.equal(report.roles.auxiliary.measuredTokens, 7);
  assert.equal(report.roles.delegated.measuredTokens, 9);
  assert.equal(report.roles.unlabeled.measuredTokens, 11);
  assert.equal(report.rejected.some(r => r.id === 'bad-role' && r.reason === 'role_not_explicit'), true);
  assert.equal(report.current.measuredTokens, 5 + 7 + 9 + 11);
});

test('effort-specific price is withheld unless one covering card matches; actual spend is not an estimate', () => {
  const actual = {
    rateId: 'bill-1',
    currency: 'INR',
    numerator: '1250000',
    denominator: '100',
  };
  const report = attributeProvenance([
    row({id: 'unique'}),
    row({id: 'overlap', recordedEffort: 'low'}),
    row({id: 'spent', billingEvidenceId: 'invoice-9'}),
  ], pin, [
    card(),
    card({rateId: 'a', effort: 'low'}),
    card({rateId: 'b', effort: 'low', usdPerMillion: '9.000000'}),
    card({rateId: 'bill-1', kind: 'actual_expenditure', currency: 'INR', effort: 'effort_independent'}),
  ], [{id: 'invoice-9', currency: 'INR', numerator: '1250000', denominator: '100'}]);
  assert.deepEqual(report.effortSpecificEstimates.map(c => c.id).sort(), ['spent', 'unique']);
  assert.equal(report.effortSpecificEstimates.every(c => c.kind === 'api_equivalent' && c.currency === 'USD'), true);
  assert.equal(report.withheld.find(w => w.id === 'overlap')?.reason, 'price_not_unique');
  assert.equal(report.actualExpenditure.length, 1);
  assert.equal(report.actualExpenditure[0].currency, 'INR');
  assert.equal(report.actualExpenditure[0].numerator, '1250000');
  assert.equal(report.actualExpenditure[0].effortSpecific, false);
  assert.equal(report.effortSpecificEstimates.some(c => c.id === 'spent'), true);
  assert.notEqual(report.actualExpenditure[0].numerator, report.effortSpecificEstimates.find(c => c.id === 'spent')?.numerator);
});

test('duplicate identities and cross-class totals are not additive', () => {
  const report = attributeProvenance([
    row({id: 'dup', tokens: 10, recordedEffort: 'high'}),
    row({id: 'dup', tokens: 10, recordedEffort: 'low'}),
    row({id: 'session', evidenceClass: 'session_setting', parserId: 'hermes-session', parserVersion: '1.4.0', tokens: 40}),
    row({id: 'request', evidenceClass: 'effective_request', tokens: 20}),
  ], pin, []);
  assert.equal(report.rejected.some(r => r.id === 'dup' && r.reason === 'conflicting_duplicate'), true);
  assert.equal(report.current.rows, 2);
  assert.equal(report.current.measuredTokens, null);
  assert.equal(report.evidenceClasses.session_setting.measuredTokens, 40);
  assert.equal(report.evidenceClasses.effective_request.measuredTokens, 20);
});
test('conflicting parser pins and unsafe totals admit nothing current', () => {
  const conflict = attributeProvenance([row()], [pin[0], {parserId: 'codex-segment', currentVersion: '2.0.1'}], []);
  assert.equal(conflict.current.rows, 0);
  assert.equal(conflict.rejected.some(r => r.reason === 'conflicting_parser_pin'), true);
  const overflow = attributeProvenance([
    row({id: 'a', tokens: Number.MAX_SAFE_INTEGER}),
    row({id: 'b', tokens: 1}),
  ], pin, []);
  assert.equal(overflow.rejected.some(r => r.reason === 'token_overflow'), true);
  assert.equal(overflow.current.measuredTokens, Number.MAX_SAFE_INTEGER);
});
test('a generic blended rate and a price-card match are not effort-specific or actual spend', () => {
  const generic = attributeProvenance([row({id: 'plain'})], pin, [card({billingArrangement: undefined})]);
  assert.equal(generic.effortSpecificEstimates.length, 0);
  assert.equal(generic.withheld.find(w => w.id === 'plain')?.reason, 'blended_rate_not_established');
  const priced = attributeProvenance([row({id: 'spent', actualExpenditure: {rateId: 'bill-1', currency: 'INR', numerator: '10', denominator: '1'}})], pin, [card({rateId: 'bill-1', kind: 'actual_expenditure', currency: 'INR', effort: 'effort_independent'})]);
  assert.equal(priced.actualExpenditure.length, 0);
  assert.equal(priced.withheld.some(w => w.id === 'spent' && w.reason === 'actual_not_independent'), true);
});
test('ahead-of-pin and unknown parsers stay out of the current population', () => {
  const report = attributeProvenance([
    row({id: 'ahead', parserVersion: '2.1.0'}),
    row({id: 'foreign', parserId: 'guessed', parserVersion: '2.0.0'}),
    row({id: 'bad-effort', recordedEffort: 'from-tokens'}),
  ], pin, []);
  assert.equal(report.current.rows, 0);
  assert.equal(report.aheadOfPin.rows, 1);
  assert.equal(report.unrecognized.rows, 1);
  assert.equal(report.rejected.find(r => r.id === 'bad-effort')?.reason, 'effort_not_recorded');
});
