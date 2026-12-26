import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { NeonViewModel } from '../src/desktop/shared/neon-adapter.ts';

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.tsx')) return nextLoad(url, context);
    const {outputText} = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      fileName: new URL(url).pathname, compilerOptions: {jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext},
    });
    return {format: 'module', source: outputText, shortCircuit: true};
  },
});
const {SubscriptionsWorkspace} = await import('../src/desktop/renderer/workspaces/SubscriptionsWorkspace.tsx')
  .finally(() => hooks.deregister());
const profile = {id: '00000000-0000-4000-8000-000000000001', provider: 'Synthetic provider', plan: 'Test plan', accountLabel: 'Test account'};
const vm = {
  subscriptions: {profiles: [{profile, displayAccount: profile.accountLabel, allReadings: []}], legacySnapshots: [], providerQuotas: [], alertThresholdPct: 80},
  range: {from: '2026-11-01', to: '2026-11-30'}, currency: 'USD', activeFilterCount: 0,
  costBilling: {apiEquivalent: {estimateUsd: null}},
} as unknown as NeonViewModel;
const action = async () => {};

test('subscription management is offered only by a capable frontend with a mutation callback', () => {
  const render = (desktopCapabilitiesAvailable: boolean, props: Partial<Parameters<typeof SubscriptionsWorkspace>[0]> = {}) =>
    renderToStaticMarkup(createElement(SubscriptionsWorkspace, {vm, desktopCapabilitiesAvailable, isDark: false, density: 'comfortable', ...props}));
  const fixture = render(true, {onCreateProfile: action, onAddReading: action});
  assert.match(fixture, /Add Subscription Profile/);
  assert.match(fixture, /\+ Reading/);
  assert.doesNotMatch(fixture, /Manage ledger/);
  assert.doesNotMatch(render(false, {onDeleteReading: action}), /Manage ledger/);
  assert.ok(/Manage ledger/.test(render(true, {onDeleteReading: action})), 'Management controls should be offered');
});
