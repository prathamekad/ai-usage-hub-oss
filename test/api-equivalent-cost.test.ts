import assert from 'node:assert/strict';
import test from 'node:test';
import { known, notProvided } from '../src/domain/availability.ts';
import { tokenCounts } from '../src/domain/tokens.ts';
import { estimateApiEquivalentCost, estimateApiEquivalentModelCost } from '../src/metrics/api-equivalent-cost.ts';

test('API-equivalent estimator prices cache reads separately and keeps DeepSeek peak/off-peak as a range', () => {
  const estimate = estimateApiEquivalentCost([
    {
      label: 'deepseek-v4.1-flash',
      tokens: tokenCounts({
        input: known(1_000_000),
        cacheRead: known(1_000_000),
        cacheWrite: known(0),
        output: known(1_000_000),
        reasoning: known(0),
        total: known(3_000_000),
      }),
    },
  ]);

  assert.equal(estimate.complete, true);
  assert.equal(estimate.estimatedUsd.state, 'known');
  assert.equal(estimate.minimumUsd.state, 'known');
  assert.equal(estimate.maximumUsd.state, 'known');
  assert.equal(estimate.estimateBasis, 'midpoint_of_unresolved_tiers');
  if (estimate.estimatedUsd.state === 'known') assert.equal(estimate.estimatedUsd.value, 1.1295);
  if (estimate.minimumUsd.state === 'known') assert.equal(estimate.minimumUsd.value, 0.753);
  if (estimate.maximumUsd.state === 'known') assert.equal(estimate.maximumUsd.value, 1.506);
  assert.deepEqual(estimate.unpricedModels, []);
});

test('API-equivalent estimator never turns an unpriced model into a free total', () => {
  const estimate = estimateApiEquivalentCost([
    {
      label: 'unknown-model',
      tokens: tokenCounts({
        input: known(10),
        cacheRead: known(0),
        cacheWrite: known(0),
        output: known(1),
        reasoning: notProvided<number>(),
        total: known(11),
      }),
    },
  ]);

  assert.equal(estimate.complete, false);
  assert.equal(estimate.estimatedUsd.state, 'not_provided');
  assert.equal(estimate.minimumUsd.state, 'not_provided');
  assert.deepEqual(estimate.unpricedModels, ['unknown-model']);
});


test('per-model estimator preserves published context-tier ranges for Astra and Grok', () => {
  const astra = estimateApiEquivalentModelCost({
    label: 'gpt-6-astra',
    tokens: tokenCounts({
      input: known(1_000_000),
      cacheRead: known(1_000_000),
      cacheWrite: known(1_000_000),
      output: known(1_000_000),
      reasoning: known(0),
      total: known(4_000_000),
    }),
  });
  assert.equal(astra.priced, true);
  assert.equal(astra.estimateBasis, 'midpoint_of_unresolved_tiers');
  assert.equal(astra.estimatedUsd.state, 'known');
  assert.equal(astra.minimumUsd.state, 'known');
  assert.equal(astra.maximumUsd.state, 'known');
  if (astra.estimatedUsd.state === 'known') assert.equal(astra.estimatedUsd.value, 48.875);
  if (astra.minimumUsd.state === 'known') assert.equal(astra.minimumUsd.value, 36.75);
  if (astra.maximumUsd.state === 'known') assert.equal(astra.maximumUsd.value, 61);

  const grok = estimateApiEquivalentModelCost({
    label: 'grok-4.7',
    tokens: tokenCounts({
      input: known(1_000_000),
      cacheRead: known(1_000_000),
      cacheWrite: known(0),
      output: known(1_000_000),
      reasoning: known(0),
      total: known(3_000_000),
    }),
  });
  assert.equal(grok.estimateBasis, 'midpoint_of_unresolved_tiers');
  assert.equal(grok.estimatedUsd.state, 'known');
  assert.equal(grok.minimumUsd.state, 'known');
  assert.equal(grok.maximumUsd.state, 'known');
  if (grok.estimatedUsd.state === 'known') assert.equal(grok.estimatedUsd.value, 12.75);
  if (grok.minimumUsd.state === 'known') assert.equal(grok.minimumUsd.value, 8.5);
  if (grok.maximumUsd.state === 'known') assert.equal(grok.maximumUsd.value, 17);
});


test('all model aliases currently observed in local usage resolve to an API price entry', () => {
  const observedLabels = [
    'deepseek-v4.1-flash',
    'claude-opus-5-5',
    'grok-4.6',
    'gpt-6-astra',
    'gpt-6.1-sol',
    'grok-4.7',
    'mimo-v2.6-flash',
    'glm-5.3-flash',
    'gpt-5.6-sol',
    'claude-sonnet-5',
    'claude-sonnet-5-5',
    'gpt-5.6-luna',
    'claude-fable-5.1',
    'claude-opus-5.5',
  ] as const;

  for (const label of observedLabels) {
    const estimate = estimateApiEquivalentModelCost({
      label,
      tokens: tokenCounts({
        input: known(1_000),
        cacheRead: known(1_000),
        cacheWrite: known(0),
        output: known(1_000),
        reasoning: known(0),
        total: known(3_000),
      }),
    });
    assert.equal(estimate.priced, true, label);
    assert.equal(estimate.estimatedUsd.state, 'known', label);
    assert.equal(estimate.minimumUsd.state, 'known', label);
    assert.equal(estimate.maximumUsd.state, 'known', label);
  }
});


test('fixed-rate models keep an exact estimate while tiered models stay approximate', () => {
  const fixedModel = estimateApiEquivalentModelCost({
    label: 'gpt-6.1-sol',
    tokens: tokenCounts({
      input: known(1_000_000),
      cacheRead: known(1_000_000),
      cacheWrite: known(1_000_000),
      output: known(1_000_000),
      reasoning: known(0),
      total: known(4_000_000),
    }),
  });

  assert.equal(fixedModel.estimateBasis, 'fixed_rates');
  assert.equal(fixedModel.estimatedUsd.state, 'known');
  assert.equal(fixedModel.minimumUsd.state, 'known');
  assert.equal(fixedModel.maximumUsd.state, 'known');
  if (
    fixedModel.estimatedUsd.state === 'known' &&
    fixedModel.minimumUsd.state === 'known' &&
    fixedModel.maximumUsd.state === 'known'
  ) {
    assert.equal(fixedModel.estimatedUsd.value, 14.6);
    assert.equal(fixedModel.minimumUsd.value, 14.6);
    assert.equal(fixedModel.maximumUsd.value, 14.6);
  }
});

test('Grok Build models use measured token counts and xAI standard API-equivalent reference rates, not T3Code costs',()=>{
  const mk=(input:number,cacheRead:number,output:number,reasoning:number,total:number)=>
    tokenCounts({input:known(input),cacheRead:known(cacheRead),cacheWrite:known(0),
      output:known(output),reasoning:known(reasoning),total:known(total)});
  const rows=[
    {label:'grok-4.6-build',tokens:mk(2446187,26492416,471675,122333,29410278)},
    {label:'grok-4.7-build',tokens:mk(2105191,25900544,356610,41351,28362345)},
  ];
  const near=(got:number,expected:number)=>assert.ok(Math.abs(got-expected)<1e-7,
    `got ${got}, expected ${expected}`);
  const values=rows.map(row=>estimateApiEquivalentModelCost(row));
  assert.deepEqual(values.map(x=>x.priced),[true,true]);
  assert.ok(values.every(x=>x.source?.includes('API-equivalent reference for Grok Build')));
  assert.ok(values.every(x=>x.pricingDate==='2026-11-23'));
  if(values[0]!.minimumUsd.state==='known')near(values[0]!.minimumUsd.value,20.968632);
  if(values[0]!.maximumUsd.state==='known')near(values[0]!.maximumUsd.value,41.937264);
  if(values[1]!.minimumUsd.state==='known')near(values[1]!.minimumUsd.value,19.300314);
  if(values[1]!.maximumUsd.state==='known')near(values[1]!.maximumUsd.value,38.600628);
  const aggregate=estimateApiEquivalentCost(rows);
  assert.equal(aggregate.complete,true);
  if(aggregate.minimumUsd.state==='known')near(aggregate.minimumUsd.value,40.268946);
  if(aggregate.maximumUsd.state==='known')near(aggregate.maximumUsd.value,80.537892);
  if(aggregate.estimatedUsd.state==='known')near(aggregate.estimatedUsd.value,60.403419);
  // xAI defines reasoning_tokens as a subset of output_tokens. A different
  // reporting magnitude must not create an additional billable output charge.
  const again=estimateApiEquivalentModelCost({
    label:rows[0]!.label,tokens:mk(2446187,26492416,471675,0,29410278),
  });
  assert.deepEqual(again.estimatedUsd,values[0]!.estimatedUsd);
  const unmatched=estimateApiEquivalentModelCost({
    label:'grok-4.7-build-preview',tokens:rows[1]!.tokens,
  });
  assert.equal(unmatched.priced,false);
});
