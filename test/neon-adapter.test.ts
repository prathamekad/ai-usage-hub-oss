import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ingestPerformanceEvents, loadPerformanceEvents } from '../src/storage/perf-store.ts';
import { known, notProvided, unknown } from '../src/domain/availability.ts';
import { defaultDesktopSettings } from '../src/desktop/settings.ts';
import { PRODUCTION_COLLECTORS_CATALOG } from '../src/desktop/shared/collectors-catalog.ts';
import {
  DEFAULT_GLOBAL_FILTERS,
  buildNeonViewModel,
  isWorkspaceFilterEmpty,
  redactIdentifier,
} from '../src/desktop/shared/neon-adapter.ts';
import type { NeonSourceData } from '../src/desktop/shared/neon-adapter.ts';
import { billingRecord, collectRun, dashboardSnapshot, providerUsageRecord, tokens, usageSummary } from './helpers/dashboard.ts';

const baseInput = (over: Partial<NeonSourceData> = {}): NeonSourceData => ({
  snapshot: dashboardSnapshot(),
  settings: defaultDesktopSettings({ offline: false }),
  range: { from: '2026-09-22', to: '2026-09-28' },
  refreshState: { status: 'ok', startedAt: '2026-09-28T09:00:00.000Z', finishedAt: '2026-09-28T09:00:02.000Z' },
  credentials: [],
  apiAccounts: [],
  subscriptionLedger: { subscriptions: [], readings: [] },
  legacySubscriptions: [],
  modelPricing: null,
  chatGptActivity: null,
  t3CodeGrok: null,
  appInfo: null,
  desktopCapabilitiesAvailable: true,
  filters: DEFAULT_GLOBAL_FILTERS,
  ...over,
});

test('collector health shows missing T3 inputs as inactive and includes direct Codex usage', () => {
  const missing = (sourceId: string, code: string) => collectRun({ sourceId, status: 'unavailable', records: 0,
    diagnostics: [{ level: 'info', code, message: 'Local telemetry not found.' }] });
  const vm = buildNeonViewModel(baseInput({ snapshot: dashboardSnapshot({ collection: { runs: [
    missing('t3code-antigravity', 't3code_db_missing'),
    missing('t3code-grok-usage', 't3_grok_cache_absent'),
    collectRun({ sourceId: 'codex-usage', status: 'ok' }),
    collectRun({ sourceId: 'antigravity-native', status: 'partial' }),
  ] } }) }));
  const status = (id: string) => vm.collectors.items.find(item => item.catalog.id === id)?.status;
  assert.equal(status('t3code-antigravity'), 'inactive');
  assert.equal(status('t3code-grok-usage'), 'inactive');
  assert.equal(status('codex-usage'), 'ok');
  assert.equal(vm.collectors.degradedCount, 1);
});

test('collector health does not downgrade T3 failures or unrelated unavailable results', () => {
  const vm = buildNeonViewModel(baseInput({ snapshot: dashboardSnapshot({ collection: { runs: [
    collectRun({ sourceId: 't3code-antigravity', status: 'error', records: 0,
      diagnostics: [{ level: 'error', code: 't3code_db_refused', message: 'Local source refused.' }] }),
    collectRun({ sourceId: 't3code-grok-usage', status: 'unavailable', records: 0 }),
  ] } }) }));
  assert.equal(vm.collectors.items.find(item => item.catalog.id === 't3code-antigravity')?.status, 'error');
  assert.equal(vm.collectors.items.find(item => item.catalog.id === 't3code-grok-usage')?.status, 'unavailable');
  assert.equal(vm.collectors.degradedCount, 1);
});

test('rolling view keeps cross-day usage out of daily charts and excludes partial provider totals', () => {
  const range = { from: '2026-09-27', to: '2026-09-28' };
  const start = '2026-09-27T12:00:00.000Z', end = '2026-09-28T12:00:00.000Z';
  const buckets = [
    { periodStart: '2026-09-27T00:00:00Z', periodEnd: '2026-09-28T00:00:00Z', naturalKey: 'partial' },
    { periodStart: start, periodEnd: end, naturalKey: 'whole' },
  ];
  const vm = buildNeonViewModel(baseInput({ range, snapshot: dashboardSnapshot({
    metadata: { generatedAt: end, range, rolling24h: { start, end }, defaultRangeApplied: false },
    localUsage: usageSummary({ observations: [{
      date: range.from, interval: { start: '2026-09-27T23:00:00Z', end: '2026-09-28T01:00:00Z' }, unallocatedByDay: true,
      agent: 'hermes', sourceId: 'hermes-statedb', provider: known('anthropic'), channel: notProvided(),
      account: notProvided(), model: known('claude-sonnet-4'), tokens: tokens({ total: known(7) }),
      actualCostUsd: notProvided(), estimatedCostUsd: notProvided(),
    }] }),
    providerUsage: buckets.map(b => providerUsageRecord(b)),
    billing: buckets.map(b => billingRecord({ ...b, periodStart: known(b.periodStart), periodEnd: known(b.periodEnd), amount: known('5') })),
  }) }));
  assert.deepEqual(vm.totals.total, known(7));
  assert.deepEqual(vm.dailySeries.map(day => day.total), [null, null]);
  assert.deepEqual(vm.providerCards.flatMap(card => card.orgUsageRows).map(row => row.naturalKey), ['whole']);
  assert.equal(vm.costBilling.costReports.partialPeriodCount, 1);
  assert.equal(vm.costBilling.costReports.containedCount, 1);
});

test('model coverage and versioned performance evidence respect the same project search as measured TPS', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const fixture = {
      sourceId: 'codex-perf', agent: 'codex', provider: 'openai', account: null, projectId: 'opaque-workspace-id',
      sessionKey: 's', eventSeq: 'seg:1', model: 'gpt-test', reasoningEffort: 'high', periodKey: '2026-09-28',
      startedAt: '2026-09-28T12:00:00.000Z', completedAt: '2026-09-28T12:00:02.000Z', measurementKind: 'streaming_generation',
      ttftMs: 10, reasoningDurationMs: null, generationDurationMs: 1000, e2eLatencyMs: 2000,
      visibleOutputTokens: 40, reasoningTokens: 12, inputTokens: 3, cacheReadTokens: 0,
      contextUsedTokens: null, contextWindowTokens: null, compactedCount: null, apiCallCount: 1,
      provenance: 'local_jsonl', confidence: 'high',
      attribution: { parserId: 'codex-segment', parserVersion: '2.0.0', evidenceClass: 'segment_setting', role: null },
    } as const;
    ingestPerformanceEvents(db, [fixture, { ...fixture, eventSeq: 'seg:2', projectId: 'other-workspace', reasoningEffort: 'low' }]);
    const snapshot = dashboardSnapshot({ localUsage: usageSummary({
      performanceEvents: loadPerformanceEvents(db),
      observations: [{
        date: fixture.periodKey, agent: 'codex', sourceId: 'codex-usage', provider: known('openai'), channel: notProvided(),
        account: notProvided(), model: known(fixture.model), projectId: fixture.projectId, projectLabel: 'Synthetic Workspace',
        tokens: tokens({ total: known(55), reasoning: known(12) }), actualCostUsd: notProvided(), estimatedCostUsd: notProvided(),
      }],
    }) });
    const vm = buildNeonViewModel(baseInput({ snapshot, filters: { ...DEFAULT_GLOBAL_FILTERS, search: 'synthetic workspace' } }));
    assert.equal(vm.filterOptions.projects.find(p=>p.value===fixture.projectId)?.label, 'Synthetic Workspace');
    assert.equal(vm.performance.totalEvents, 1);
    assert.equal(vm.performance.tokensPerSecond.text, '40.0 tok/s');
    assert.equal(vm.provenance.evidenceClasses.segment_setting.rows, 1);
    assert.equal(vm.models[0]?.performanceCoverage, 'available');
    assert.deepEqual(vm.totals.total, known(55), 'performance evidence is not added to usage');
    const excluded = buildNeonViewModel(baseInput({ snapshot, filters: { ...DEFAULT_GLOBAL_FILTERS, search: 'synthetic workspace', project: 'other-workspace' } }));
    assert.equal(excluded.performance.totalEvents, 0);
    assert.equal(excluded.provenance.evidenceClasses.segment_setting.rows, 0);
    const onlyPerf = buildNeonViewModel(baseInput({
      snapshot: { ...snapshot, localUsage: usageSummary({ performanceEvents: loadPerformanceEvents(db) }) },
      filters: { ...DEFAULT_GLOBAL_FILTERS, model: fixture.model },
    }));
    assert.equal(onlyPerf.totals.observations, 0);
    assert.equal(onlyPerf.performance.totalEvents, 2);
    assert.equal(isWorkspaceFilterEmpty('performance', onlyPerf), false);
    assert.equal(isWorkspaceFilterEmpty('models', onlyPerf), false);
    assert.equal(isWorkspaceFilterEmpty('usage', onlyPerf), true);
  } finally { db.close(); }
});

test('explicit Hermes session cohorts can be scoped by model and agent, not unsupported provider dimensions', () => {
  const range = { from: '2026-09-27', to: '2026-09-28' };
  const start = '2026-09-27T12:00:00.000Z', end = '2026-09-28T12:00:00.000Z';
  const snapshot = dashboardSnapshot({
    metadata: { generatedAt: end, range, rolling24h: { start, end }, defaultRangeApplied: false },
    reasoningConfig: [{ model: 'm1', effort: 'high', sessions: 2 }, { model: 'm2', effort: 'low', sessions: 3 }],
  });
  const filters = { ...DEFAULT_GLOBAL_FILTERS, agent: 'hermes', model: 'm1' };
  const vm = buildNeonViewModel(baseInput({ snapshot, range, filters }));
  assert.equal(vm.hermesSessionEffort?.known, 2);
  assert.equal(vm.hermesSessionEffort?.leaders[0]?.effort, 'high');
  assert.equal(vm.provenance.evidenceClasses.session_setting.rows, 1);
  assert.equal(isWorkspaceFilterEmpty('models', vm), false);
  for (const filter of [{ ...filters, provider: 'openai' }, { ...filters, agent: 'codex' }]) {
    const withheld = buildNeonViewModel(baseInput({ snapshot, range, filters: filter }));
    assert.equal(withheld.hermesSessionEffort, null);
    assert.equal(withheld.provenance.evidenceClasses.session_setting.rows, 0);
  }
});

test('neon adapter preserves unknown != 0 and marks streaming performance metrics unavailable', () => {
  const vm = buildNeonViewModel(
    baseInput({
      snapshot: dashboardSnapshot({
        localUsage: usageSummary({
          observations: [
            {
              date: '2026-09-27',
              agent: 'hermes',
              sourceId: 'hermes-statedb',
              provider: known('anthropic'),
              channel: notProvided<string>(),
              model: known('unknown-custom-model-2026'),
              account: known('personal-work'),
              tokens: tokens({ input: known(1_000_000), output: known(200_000), total: known(1_200_000) }),
              estimatedCostUsd: unknown<number>(),
              actualCostUsd: notProvided<number>(),
            },
          ],
        }),
      }),
    }),
  );

  assert.equal(vm.performance.streamingMetricsAvailable, false);
  assert.equal(vm.performance.tokensPerSecond.text, 'Unavailable');
  assert.equal(vm.performance.timeToFirstToken.text, 'Unavailable');
  assert.equal(vm.models.length, 1);
  assert.equal(vm.models[0]?.pricingKnown, false);
  assert.equal(vm.models[0]?.apiEquivUsd, null, 'unpriced model must stay null, never 0');
  assert.deepEqual(vm.costBilling.apiEquivalent.unpricedModels, ['unknown-custom-model-2026']);
});

test('neon adapter separates cost reports, invoices, provider usage, and API-equivalent estimates', () => {
  const vm = buildNeonViewModel(
    baseInput({
      snapshot: dashboardSnapshot({
        localUsage: usageSummary({
          byAgent: [
            {
              key: 'codex',
              label: 'codex',
              agents: ['codex'],
              tokens: tokens({ input: known(1_000_000), output: known(1_000_000), total: known(2_000_000) }),
              estimatedCostUsd: known(5.0),
              actualCostUsd: notProvided<number>(),
              credits: notProvided<number>(),
              observations: 1,
            },
          ],
          observations: [
            {
              date: '2026-09-28',
              agent: 'codex',
              sourceId: 'ccusage',
              provider: known('openai'),
              channel: notProvided<string>(),
              model: known('gpt-6.2-sol'),
              account: notProvided<string>(),
              tokens: tokens({ input: known(1_000_000), cacheRead: known(500_000), cacheWrite: known(0), output: known(1_000_000), total: known(2_500_000) }),
              estimatedCostUsd: known(5.0),
              actualCostUsd: notProvided<number>(),
            },
          ],
        }),
        providerUsage: [providerUsageRecord({ naturalKey: 'org-u-1', tokens: tokens({ total: known(999_999) }) })],
        billing: [
          billingRecord({ naturalKey: 'inv-1', billingKind: 'invoice', amount: known('42.50'), currency: known('USD') }),
          billingRecord({ naturalKey: 'rep-1', billingKind: 'cost_report', amount: known('18.25'), currency: known('USD') }),
        ],
      }),
      settings: { ...defaultDesktopSettings({ offline: false }), currency: 'INR' },
    }),
  );

  assert.equal(vm.currency, 'INR');
  assert.equal(vm.currencyProvenance.status, 'unavailable');
  assert.equal(vm.currencyProvenance.rate, null);
  assert.equal(vm.totals.total.state === 'known' ? vm.totals.total.value : 0, 2_000_000, 'providerUsage must not inflate local total');
  assert.equal(vm.costBilling.invoices.knownUsdTotal, 42.5);
  assert.equal(vm.costBilling.costReports.knownUsdTotal, 18.25);
  assert.equal(vm.costBilling.apiEquivalent.estimateUsd, null, 'inclusive output without a measured reasoning split is not fully priceable');
});

test('global filters and privacy redaction apply cleanly across models, projects, and sessions', () => {
  const vm = buildNeonViewModel(
    baseInput({
      settings: { ...defaultDesktopSettings({ offline: false }), privacyRedaction: true },
      filters: { ...DEFAULT_GLOBAL_FILTERS, provider: 'anthropic' },
      snapshot: dashboardSnapshot({
        localUsage: usageSummary({
          observations: [
            {
              date: '2026-09-28',
              agent: 'hermes',
              sourceId: 'hermes-statedb',
              provider: known('anthropic'),
              channel: notProvided<string>(),
              model: known('claude-opus-4-6'),
              account: known('alice@acme.test'),
              projectId: 'proj-alpha',
              projectLabel: 'SecretAlphaRepo',
              tokens: tokens({ input: known(1000), output: known(500), cacheRead: known(9000), total: known(10500) }),
              estimatedCostUsd: notProvided<number>(),
              actualCostUsd: notProvided<number>(),
            },
            {
              date: '2026-09-28',
              agent: 'codex',
              sourceId: 'ccusage',
              provider: known('openai'),
              channel: notProvided<string>(),
              model: known('gpt-5.4'),
              account: known('bob@acme.test'),
              tokens: tokens({ input: known(5000), output: known(1000), total: known(6000) }),
              estimatedCostUsd: notProvided<number>(),
              actualCostUsd: notProvided<number>(),
            },
          ],
        }),
      }),
    }),
  );

  assert.equal(vm.models.length, 1);
  assert.equal(vm.models[0]?.model, 'claude-opus-4-6');
  assert.equal(vm.totals.total.state === 'known' ? vm.totals.total.value : 0, 10500);
  assert.equal(vm.projects[0]?.label, redactIdentifier('SecretAlphaRepo', 'project', true));
  assert.equal(JSON.stringify(vm.projects).includes('SecretAlphaRepo'), false);
  assert.equal(JSON.stringify(vm.accounts.detectedCliAccounts).includes('alice@acme.test'), false);
});

test('all 25 production collectors appear in CollectorHealthOverview and classify stale/partial/error honestly', () => {
  const vm = buildNeonViewModel(
    baseInput({
      snapshot: dashboardSnapshot({
        collection: {
          runs: [
            collectRun({ sourceId: 'hermes-statedb', status: 'ok', records: 120, finishedAt: '2026-09-28T08:50:00.000Z' }),
            collectRun({ sourceId: 'openai-org-costs', status: 'partial', records: 0, finishedAt: '2026-09-28T08:50:00.000Z' }),
            collectRun({ sourceId: 'antigravity-native', status: 'ok', records: 5, finishedAt: '2026-09-20T00:00:00.000Z' }),
          ],
        },
        metadata: { generatedAt: '2026-09-28T09:00:00.000Z', range: { from: '2026-09-22', to: '2026-09-28' }, defaultRangeApplied: true },
      }),
    }),
  );

  assert.equal(vm.collectors.total, PRODUCTION_COLLECTORS_CATALOG.length);
  assert.equal(vm.collectors.total, 25);
  assert.ok(vm.collectors.items.some(c => c.catalog.id === 'antigravity-quota-statusline'));
  assert.ok(vm.collectors.items.some(c => c.catalog.id === 'hermes-auth-pool'));
  assert.equal(vm.collectors.items.find((c) => c.catalog.id === 'hermes-statedb')?.status, 'ok');
  assert.equal(vm.collectors.items.find((c) => c.catalog.id === 'openai-org-costs')?.status, 'partial');
  assert.equal(vm.collectors.items.find((c) => c.catalog.id === 'antigravity-native')?.status, 'stale');
});

test('complete measured inclusive token split is priceable without FX',()=>{
  const vm=buildNeonViewModel(baseInput({snapshot:dashboardSnapshot({localUsage:usageSummary({observations:[{
    date:'2026-09-28',agent:'codex',sourceId:'ccusage',provider:known('openai'),channel:notProvided<string>(),
    model:known('gpt-6.2-sol'),account:notProvided<string>(),
    tokens:tokens({input:known(1000000),cacheRead:known(500000),cacheWrite:known(0),output:known(1000000),reasoning:known(0),total:known(2500000)}),
    estimatedCostUsd:unknown<number>(),actualCostUsd:notProvided<number>()
  }]})})}));
  assert.notEqual(vm.costBilling.apiEquivalent.estimateUsd,null);
});
test('observed performance adapter failure appears in collector health',()=>{
 const vm=buildNeonViewModel(baseInput({snapshot:dashboardSnapshot({collection:{runs:[{
   sourceId:'hermes-perf',startedAt:'2026-09-28T09:00:00Z',finishedAt:'2026-09-28T09:00:01Z',status:'error',records:0,
   diagnostics:[{level:'error',code:'perf_source_incomplete',message:'Synthetic failure'}]
 }]}})}));
 const row=vm.collectors.items.find(x=>x.catalog.id==='hermes-perf');
 assert.equal(row?.status,'error');
 assert.equal(row?.diagnostics[0]?.code,'perf_source_incomplete');
});
test('FIN-011 unattributed model mass remains in valuation coverage denominator',()=>{
 const slice={date:'2026-09-28',agent:'hermes',sourceId:'hermes-statedb',provider:known('openai'),channel:notProvided<string>(),account:notProvided<string>(),estimatedCostUsd:unknown<number>(),actualCostUsd:notProvided<number>()};
 const vm=buildNeonViewModel(baseInput({snapshot:dashboardSnapshot({localUsage:usageSummary({observations:[
 {...slice,model:known('gpt-6.2-sol'),tokens:tokens({input:known(40000),output:known(0),cacheRead:known(0),cacheWrite:known(0),reasoning:known(0),total:known(40000)})},
 {...slice,model:unknown<string>(),tokens:tokens({total:known(60000)})}
 ]})})}));
 assert.equal(vm.costBilling.apiEquivalent.coverageShare,0.4);
 assert.equal(vm.costBilling.apiEquivalent.complete,false);
 assert.ok(vm.costBilling.apiEquivalent.unpricedModels.includes('Unattributed model usage'));
 assert.match(vm.costBilling.apiEquivalent.coverageText,/40%/);
});
test('FIN-007 contained billing only: preserve partial and unknown evidence without summing',()=>{
 const record=(key:string,start:string,end:string,amount:string,kind:'cost_report'|'invoice'='cost_report')=>billingRecord({naturalKey:key,billingKind:kind,periodStart:known(start),periodEnd:known(end),amount:known(amount)});
 const vm=buildNeonViewModel(baseInput({snapshot:dashboardSnapshot({billing:[
 record('contained','2026-09-22T00:00:00.000Z','2026-09-29T00:00:00.000Z','10.10'),
 record('partial','2026-09-21T00:00:00.000Z','2026-09-23T00:00:00.000Z','100'),
 record('outside','2026-09-21T00:00:00.000Z','2026-09-22T00:00:00.000Z','200'),
 record('invalid','2026-09-24','2026-09-23','300'),
 billingRecord({naturalKey:'open',periodEnd:notProvided<string>(),amount:known('400')}),
 billingRecord({naturalKey:'undated',periodStart:notProvided<string>(),periodEnd:notProvided<string>(),amount:known('500')}),
 record('monthly','2026-09-01','2026-09-30','600','invoice'),
 record('valid-invoice','2026-09-25','2026-09-25','2.25','invoice'),
 ]})}));
 const r=vm.costBilling.costReports;
 assert.equal(r.knownUsdTotal,10.1);assert.deepEqual(r.currencyTotals,[{currency:'USD',exactText:'10.1'}]);
 assert.equal(r.containedCount,1);assert.equal(r.partialPeriodCount,1);assert.equal(r.unknownPeriodCount,3);assert.equal(r.outsideRangeCount,1);assert.equal(r.rows.length,5);
 assert.equal(vm.costBilling.invoices.knownUsdTotal,2.25);assert.equal(vm.costBilling.invoices.partialPeriodCount,1);
});
test('FIN-007 no eligible amount is not a measured zero; known zero remains zero',()=>{
 const vm=(amount:string,periodEnd:string)=>buildNeonViewModel(baseInput({snapshot:dashboardSnapshot({billing:[billingRecord({naturalKey:'row',periodStart:known('2026-09-25'),periodEnd:known(periodEnd),amount:known(amount)})]})}));
 assert.equal(vm('0','2026-09-25').costBilling.costReports.knownUsdTotal,0);
 assert.equal(vm('0','2026-10-01').costBilling.costReports.knownUsdTotal,null);
});
test('FIN-007 local usage filters do not silently imply allocated provider billing',()=>{
 const vm=buildNeonViewModel(baseInput({filters:{...DEFAULT_GLOBAL_FILTERS,model:'some-model'},snapshot:dashboardSnapshot({billing:[billingRecord({naturalKey:'row',amount:known('12')})]})}));
 assert.equal(vm.costBilling.costReports.knownUsdTotal,null);
 assert.equal(vm.costBilling.costReports.scopeRestricted,true);
 assert.equal(vm.costBilling.costReports.rows.length,1);
});
test('M2 model and recorded session settings stay separate under workspace filters',()=>{
 const base={date:'2026-09-28',agent:'hermes',sourceId:'hermes-statedb',provider:known('openai'),channel:notProvided<string>(),account:notProvided<string>(),estimatedCostUsd:unknown<number>(),actualCostUsd:notProvided<number>()};
 const snapshot=dashboardSnapshot({localUsage:usageSummary({observations:[
 {...base,model:known('m'),tokens:tokens({total:known(40)})},
 {...base,model:unknown<string>(),tokens:tokens({total:known(60)})}
 ]}),reasoningConfig:[{model:'m',effort:'high',sessions:3},{model:'m',effort:'unknown',sessions:7}]});
 const v=buildNeonViewModel(baseInput({snapshot}));
 assert.equal(v.modelIntelligence.modelCoverage,.4);
 assert.equal(v.modelIntelligence.complete,false);
 assert.equal(v.hermesSessionEffort?.coverage,.3);
 assert.equal(v.performance.effortLanes.length,0);
 const filtered=buildNeonViewModel(baseInput({snapshot,filters:{...DEFAULT_GLOBAL_FILTERS,model:'m'}}));
 assert.equal(filtered.hermesSessionEffort?.coverage,.3);
 assert.equal(filtered.modelIntelligence.measuredTokens,40);
 const byProvider=buildNeonViewModel(baseInput({snapshot,filters:{...DEFAULT_GLOBAL_FILTERS,model:'m',provider:'openai'}}));
 assert.equal(byProvider.hermesSessionEffort,null,'cohort did not report a provider');
 assert.equal(byProvider.modelIntelligence.measuredTokens,40);
 const mismatched=buildNeonViewModel(baseInput({snapshot,range:{from:'2026-09-23',to:'2026-09-28'}}));
 assert.equal(mismatched.hermesSessionEffort,null);
 });
 test('M2 versioned provenance is not inferred from session settings',()=>{
 const snapshot=dashboardSnapshot({reasoningConfig:[{model:'m',effort:'high',sessions:3}]});
 const v=buildNeonViewModel(baseInput({snapshot}));
 assert.equal(v.provenance.contract,'model-provenance-v1');
 assert.equal(v.provenance.evidenceClasses.session_setting.rows,1);
 assert.equal(v.provenance.evidenceClasses.effective_request.rows,0);
 assert.equal(v.provenance.evidenceClasses.session_setting.knownEffortRows,1);
 assert.equal(v.hermesSessionEffort?.known,3);
 const admitted=buildNeonViewModel(baseInput({snapshot,provenanceObservations:[{
 id:'req',provider:'openai',model:'m',recordedEffort:'low',reasoningTokens:9000,tokens:20,
 evidenceClass:'effective_request',role:'auxiliary',parserId:'codex-segment',parserVersion:'2.0.0',observedAt:'2026-09-28T12:00:00.000Z',
 }],provenanceParsers:[{parserId:'codex-segment',currentVersion:'2.0.0'}]}));
 assert.equal(admitted.provenance.evidenceClasses.effective_request.rows,1);
 assert.equal(admitted.provenance.evidenceClasses.session_setting.rows,1);
 assert.equal(admitted.provenance.current.measuredTokens,null);
 assert.equal(admitted.provenance.roles.auxiliary.measuredTokens,20);
 assert.equal(admitted.provenance.roles.main.rows,0);
 assert.equal(admitted.hermesSessionEffort?.leaders[0]?.effort,'high');
 assert.equal(admitted.provenance.combinations[0]?.effort,'low');
 });