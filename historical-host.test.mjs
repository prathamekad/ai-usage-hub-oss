import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import path from 'node:path';
import {openDatabase} from './src/storage/db.ts';
import {ingestRecords} from './src/storage/ingest.ts';
import {normalizeHermesSessions} from './src/collectors/hermes/normalize.ts';
import {loadDashboardSnapshot} from './src/application/dashboard.ts';
import {ApplicationRuntime} from './src/application/runtime.ts';
import {loadConfig} from './src/config.ts';
import {openHistoricalValuation, verifyHostValuationEvidence} from './src/metrics/historical-valuation.ts';
import {attributeProvenance, observationFromUsageRecord, COLLECTOR_PARSER_PINS} from './src/desktop/shared/model-provenance.ts';
import {buildNeonViewModel, DEFAULT_GLOBAL_FILTERS} from './src/desktop/shared/neon-adapter.ts';
import {defaultDesktopSettings} from './src/desktop/settings.ts';
import {known} from './src/domain/availability.ts';
import {tokenCounts} from './src/domain/tokens.ts';

const now = new Date('2026-12-05T00:00:00.000Z');
const sku = {provider:'openai', product:'api', model:'fixture-model', tier:'standard', region:'global', mode:'text', contextBand:'short', cacheTtl:'5m'};
const from = '2026-12-01T00:00:00.000Z';
const to = '2026-12-02T00:00:00.000Z';
const rates = {input:'2', cacheRead:'0', cacheWrite:'0', output:'4', reasoning:'0'};
const session = {sessionId:'fixture', profileName:'fixture', model:'fixture-model', startedAtEpochSeconds:Date.parse('2026-12-01T10:00:00Z')/1000, endedAtEpochSeconds:Date.parse('2026-12-01T11:00:00Z')/1000, inputTokens:1000000, outputTokens:1000000, reasoningTokens:0, cacheReadTokens:0, cacheWriteTokens:0, estimatedCostUsd:null, actualCostUsd:null, costStatus:'unknown', missingColumns:[]};

test('host snapshot prices a pinned interval without an injected quote and replays', () => {
  const handle = openDatabase({file:':memory:', createDirectories:false});
  try {
    ingestRecords(handle.db, normalizeHermesSessions([session], {timeZone:'UTC', recordedAt:now.toISOString()}));
    const registry = openHistoricalValuation(handle.db);
    registry.addRate({sku, effectiveFrom:from, effectiveTo:to, recordedAt:from, sourceKind:'manual_attested', sourceRef:'synthetic reviewed evidence', sourceDigest:'a'.repeat(64), rates});
    registry.addFx({effectiveDate:'2026-12-01', recordedAt:from, inrPerUsd:'80', sourceRef:'synthetic FX', sourceDigest:'b'.repeat(64)});
    registry.addSku({sourceId:'hermes-statedb', model:'fixture-model', sku, effectiveFrom:from, effectiveTo:to, recordedAt:from, sourceKind:'manual_attested', sourceRef:'synthetic assignment', sourceDigest:'c'.repeat(64)});
    const snapshot = loadDashboardSnapshot(handle.db, {from:'2026-12-01', to:'2026-12-01'}, {now:() => now, timeZone:'UTC', applyDefaultRange:false});
    assert.equal(snapshot.historicalValuation.coverage.priced, 1);
    assert.equal(snapshot.historicalValuation.usd.numerator, '6000000000000');
    assert.equal(snapshot.historicalValuation.inr.numerator, '480000000000000000000');
    const again = openHistoricalValuation(handle.db).project(snapshot.localUsage.observations.map(row => ({sourceId:row.sourceId, model:row.model.value, date:row.date, tokens:row.tokens})), now.toISOString());
    assert.deepEqual(again.evidence, snapshot.historicalValuation.evidence);
    const view = buildNeonViewModel({
      snapshot, settings:defaultDesktopSettings({offline:true}), range:{from:'2026-12-01', to:'2026-12-01'}, filters:DEFAULT_GLOBAL_FILTERS,
      refreshState:{status:'ok'}, credentials:[], apiAccounts:[], subscriptionLedger:{subscriptions:[], readings:[]}, legacySubscriptions:[],
      modelPricing:null, chatGptActivity:null, t3CodeGrok:null, appInfo:null, desktopCapabilitiesAvailable:true,
    });
    assert.equal(view.costBilling.historicalValuation.usdNumerator, '6000000000000');
    assert.equal(view.costBilling.historicalValuation.inrNumerator, '480000000000000000000');
    assert.equal(view.costBilling.apiEquivalent.estimateUsd === 6, false);
    assert.notEqual(view.costBilling.costReports.knownUsdTotal, 6);
    const evidence = snapshot.historicalValuation.evidence[0];
    const observation = {id:evidence.observationId, sourceId:evidence.sourceId, model:evidence.model, date:evidence.date, tokens:evidence.tokens, assignedSku:evidence.sku, usageFrom:evidence.effectiveFrom, usageTo:evidence.effectiveTo};
    assert.equal(verifyHostValuationEvidence(observation, {...evidence, usdNumerator:'1'}).reason, 'fabricated_amount');
    assert.equal(verifyHostValuationEvidence(observation, {...evidence, sku:{...sku, tier:'priority'}}).reason, 'wrong_sku');
    assert.equal(verifyHostValuationEvidence(observation, {...evidence, effectiveFrom:'2026-11-01T00:00:00.000Z'}).reason, 'wrong_dates');
    assert.equal(verifyHostValuationEvidence(observation, {...evidence, fxDate:'2026-12-02'}).reason, 'mismatched_fx');
    assert.equal(verifyHostValuationEvidence(observation, {...evidence, tokens:{...evidence.tokens, total:evidence.tokens.total+1}}).reason, 'quote_substitution');
  } finally {
    handle.close();
  }
});

test('Grok valuation stays withheld without verified semantics and a replacement vector cannot be attached', () => {
  const handle = openDatabase({file:':memory:', createDirectories:false});
  try {
    const registry = openHistoricalValuation(handle.db);
    const grokSku = {...sku, provider:'xai', model:'grok-fixture'};
    registry.addRate({sku:grokSku, effectiveFrom:from, effectiveTo:to, recordedAt:from, sourceKind:'official_reviewed', sourceRef:'synthetic reviewed evidence', sourceDigest:'d'.repeat(64), rates:{input:'2.5', cacheRead:'0.1', cacheWrite:'5', output:'10', reasoning:'10'}});
    registry.addSku({sourceId:'t3code-grok-usage', model:'grok-fixture', sku:grokSku, effectiveFrom:from, effectiveTo:to, recordedAt:from, sourceKind:'manual_attested', sourceRef:'synthetic assignment', sourceDigest:'e'.repeat(64)});
    const tokens = tokenCounts({input:known(1000000), cacheRead:known(2000000), cacheWrite:known(0), output:known(100000), reasoning:known(100000), total:known(3100000)});
    const lane = registry.project([{sourceId:'t3code-grok-usage', model:'grok-fixture', date:'2026-12-01', tokens}], now.toISOString());
    assert.equal(lane.evidence.length, 0);
    assert.equal(lane.withheld[0].reason, 'grok_token_semantics_unverified');
    const observed = observationFromUsageRecord({sourceId:'t3code-grok-usage', collectorId:'t3code-grok-usage', grain:'daily', periodKey:'2026-12-01', model:{state:'known', value:'grok-fixture'}, provider:{state:'known', value:'xai'}, tokens, timestamps:{recordedAt:now.toISOString()}});
    const replacement = tokenCounts({input:known(1000000), cacheRead:known(2000000), cacheWrite:known(0), output:known(100000), reasoning:known(100000), total:known(3200000)});
    const valued = registry.value(registry.resolveRate(grokSku, from, to, now.toISOString()), grokSku, from, to, replacement);
    const report = attributeProvenance([observed], COLLECTOR_PARSER_PINS, [], [], [{observationId:observed.id, rateId:valued.rateId, usdNumerator:valued.usdNumerator, usdDenominator:valued.usdDenominator, tokens:replacement}]);
    assert.equal(report.historicalEstimates.length, 0);
    assert.equal(report.actualExpenditure.length, 0);
    assert.equal(report.withheld.some(row => row.reason === 'quote_substitution'), true);
    assert.equal(report.roles.delegated.rows, 0);
    assert.equal(report.evidenceClasses.model_usage.knownEffortRows, 0);
  } finally {
    handle.close();
  }
});

test('manual host pin is the rate-management path and model names do not assign effort or role', async () => {
  const directory = mkdtempSync(path.join(process.cwd(), 'temp', 'historical-host-'));
  const file = path.join(directory, 'usage.db');
  const runtime = new ApplicationRuntime({config:loadConfig({}, {dbPath:file, dataDir:directory, hermesEnabled:false, ccusageEnabled:false}), now:() => now});
  runtime.open();
  try {
    const added = runtime.addHistoricalPin({kind:'rate', sku, effectiveFrom:from, effectiveTo:to, rates, sourceRef:'operator pin', sourceDigest:'f'.repeat(64)});
    assert.equal(added.kind, 'rate');
    assert.equal(runtime.listHistoricalPins().rates.length, 1);
    assert.equal(runtime.addHistoricalPin({kind:'rate', sku, sourceKind:'official_reviewed', effectiveFrom:from, effectiveTo:to, rates, sourceRef:'forged', sourceDigest:'f'.repeat(64)}), undefined);
  } catch (error) {
    assert.match(String(error), /invalid historical pin/);
  } finally {
    runtime.close();
    rmSync(directory, {recursive:true, force:true});
  }
  const unnamed = attributeProvenance([{
    id:'name-is-not-evidence', provider:'xai', model:'grok-high-delegated', recordedEffort:null, reasoningTokens:9000, tokens:20,
    evidenceClass:'model_usage', role:null, parserId:'t3code-grok-usage', parserVersion:'1.2.0', observedAt:now.toISOString(),
  }], COLLECTOR_PARSER_PINS);
  assert.equal(unnamed.roles.delegated.rows, 0);
  assert.equal(unnamed.roles.main.rows, 0);
  assert.equal(unnamed.evidenceClasses.model_usage.knownEffortRows, 0);
  assert.equal(unnamed.evidenceClasses.effective_request.rows, 0);
});
