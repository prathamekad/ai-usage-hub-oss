import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const hook = registerHooks({ load(url, context, nextLoad) {
  if (!url.endsWith('.tsx')) return nextLoad(url, context);
  const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
    fileName: new URL(url).pathname,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext },
  });
  return { format: 'module', source: outputText, shortCircuit: true };
} });
const { DataTable, MetricRibbon, SegmentedControl, ChartTooltip, ProviderBadge } = await import('../src/desktop/renderer/neon/primitives.tsx')
  .finally(() => hook.deregister());
const render = renderToStaticMarkup;

test('a model badge shows the model brand rather than its routing provider logo', () => {
  const routingProvider = { providerKey: 'xai', providerLabel: 'xAI', brandId: 'xai', isDark: false } as const;
  const routedModel = { ...routingProvider, modelKey: 'deepseek-v4.1-flash' };
  const html = render(createElement(ProviderBadge, routedModel));
  assert.match(html, /data-brand="deepseek"/);
  assert.doesNotMatch(html, /data-brand="xai"/);
  assert.match(html, /neon-provider-name">xAI</);
  assert.match(render(createElement(ProviderBadge, routingProvider)), /data-brand="xai"/);
  assert.match(render(createElement(ProviderBadge, { ...routedModel, modelKey: 'unknown' })), /data-brand="xai"/);
});

test('a known model can render a badge without a recognized routing provider', () => {
  const model = { providerKey: 'unknown', providerLabel: 'Unknown', modelKey: 'gemini-4-hydrogen-tiered-xhigh', isDark: false };
  assert.match(render(createElement(ProviderBadge, model)), /data-brand="gemini"/);
  assert.match(render(createElement(ProviderBadge, { ...model, modelKey: 'unknown' })), /neon-provider-dot/);
});

test('reporting range exposes the selected value to assistive technologies', () => {
  const html = render(createElement(SegmentedControl<string>, {
    options: [{ id: 'today', label: '24H' }, { id: '7d', label: '7D' }],
    value: '7d', isDark: true, onChange: () => {},
  }));
  assert.match(html, /<button[^>]*aria-pressed="false"[^>]*>24H<\/button>/);
  assert.match(html, /<button[^>]*aria-pressed="true"[^>]*>7D<\/button>/);
});

test('KPI actions can be reached by keyboard; non-actions stay static and provenance stays visible', () => {
  const html = render(createElement(MetricRibbon, { isDark: false, items: [
    { label: 'Estimated cost', value: '₹1.00', provenance: 'estimated', onClick: () => {} },
    { label: 'Quota', value: 'Unavailable', provenance: 'unavailable', provenanceTitle: 'Collector does not report quotas' },
  ] }));
  assert.match(html, /<button[^>]*type="button"[^>]*>.*Estimated cost.*₹1\.00.*<\/button>/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
  assert.match(html, /title="Collector does not report quotas"/);
  assert.match(html, /Unavailable/);
});

test('table empty state preserves the reason and does not render placeholder rows', () => {
  const html = render(createElement(DataTable<{ id: string }>, {
    columns: [{ key: 'id', label: 'Observation' }], rows: [], rowKey: (row) => row.id,
    emptyTitle: 'No activity in this range', isDark: true,
  }));
  assert.match(html, /class="[^"]*neon-empty-state[^"]*"/);
  assert.match(html, /No activity in this range/);
  assert.doesNotMatch(html, /<table|<tr[ >]/);
});

test('chart tooltip labels a missing value as unavailable, not zero, and preserves measured zero', () => {
  const html = render(createElement(ChartTooltip, { active: true, isDark: true, label: 'Today', payload: [
    { name: 'Missing series', value: null }, { name: 'Measured series', value: 0 },
  ] }));
  assert.match(html, /Missing series<\/span><span[^>]*>Unavailable<\/span>/);
  assert.match(html, /Measured series<\/span><span[^>]*>0<\/span>/);
});

test('chart formatters cannot turn a missing value into a reported zero', () => {
  const html = render(createElement(ChartTooltip, { active: true, isDark: true, label: 'Today', payload: [
    { name: 'Missing series', value: null }, { name: 'Measured series', value: 0 },
  ], formatter: (value) => `${Number(value)} units` }));
  assert.match(html, /Missing series<\/span><span[^>]*>Unavailable<\/span>/);
  assert.match(html, /Measured series<\/span><span[^>]*>0 units<\/span>/);
});
