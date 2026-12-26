import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import * as icons from 'lucide-react';
import {renderToStaticMarkup} from 'react-dom/server';
import * as jsxRuntime from 'react/jsx-runtime';
import postcss from 'postcss';
import ts from 'typescript';
import {quotaAvailability} from '../src/desktop/shared/overview-subscription-kpis.ts';

const entry = readFileSync(new URL('./monitor-renderer.tsx', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(entry, {fileName: 'monitor-renderer.tsx', compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
}});
const css = postcss.parse(readFileSync(new URL('./monitor-flyout.css', import.meta.url), 'utf8'));
const checkedAt = '2026-12-08T12:00:00.000Z';
const clock = class extends Date { static now() { return Date.parse(checkedAt); } };
const idleReport = {checkedAt, sources: [], quota: null};

// Run the real component/JSX against disposable state and an in-memory host,
// without mounting a window or writing the shared frontend bundle.
function boot({report = idleReport, initialMode = 'compact', themeSetting = 'light', prefersDark = false} = {}) {
  const states = [], refs = [], effects = [], calls = [], timers = [], writes = [];
  const window = new EventTarget(), document = new EventTarget();
  document.visibilityState = 'visible';
  document.getElementById = () => ({});
  window.localStorage = {getItem: () => initialMode, setItem: (...args) => writes.push(args)};
  window.setInterval = (callback, ms) => timers.push({callback, ms});
  let sample = report;
  window.__TAURI__ = {core: {invoke: async (...args) => {
    calls.push(args);
    if (args[0] === 'monitor_theme') return {theme: themeSetting};
    if (args[0] === 'monitor_sample') {
      if (sample instanceof Error) throw sample;
      return sample;
    }
    assert.ok(['close_live_monitor', 'open_hub'].includes(args[0]), `unexpected IPC ${args[0]}`);
  }}};
  let mounted, stateIndex, refIndex, effectIndex;
  const require = id => {
    if (id.endsWith('.css')) return {};
    if (id === 'react/jsx-runtime') return jsxRuntime;
    if (id === 'react-dom/client') return {createRoot: () => ({render: node => { mounted = node; }})};
    if (id === 'lucide-react') return icons;
    if (id === 'react') return {
      useState(initial) {
        const i = stateIndex++;
        if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial;
        return [states[i], next => { states[i] = next; }];
      },
      useRef(initial) { return refs[refIndex++] ??= {current: initial}; },
      useEffect(fn) { effects[effectIndex++] ??= fn; },
    };
    throw new Error(`Unexpected module ${id}`);
  };
  new Function('require', 'exports', 'window', 'document', 'Date', 'matchMedia', outputText)(
    require, {}, window, document, clock, () => ({matches: prefersDark}),
  );
  const tree = () => {
    stateIndex = refIndex = effectIndex = 0;
    return mounted.type(mounted.props);
  };
  tree();
  for (const fn of effects) fn();
  return {
    window, document, calls, timers, writes, tree, markup: () => renderToStaticMarkup(tree()),
    setSample: next => { sample = next; }, setTheme: next => { themeSetting = next; },
  };
}

const settle = () => new Promise(setImmediate);
const find = (node, predicate) => {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
  if (predicate(node)) return node;
  return find(node.props?.children, predicate);
};

function declaration(selector, prop) {
  let value;
  css.walkRules(selector, rule => {
    if (rule.parent.type !== 'root') return;
    rule.walkDecls(prop, decl => { value = decl.value; });
  });
  return value;
}

test('visible fixture monitor reports readiness after the sealed sample check in any display mode', async () => {
  const smoke = readFileSync(new URL('./src-tauri/src/smoke.rs', import.meta.url), 'utf8');
  const script = smoke.match(/pub const MONITOR: &str = r#"([\s\S]*?)"#;/)?.[1];
  assert.ok(script);
  for (const initialMode of ['compact', 'performance', 'quota']) {
    const monitor = boot({initialMode});
    const markup = monitor.markup();
    const calls = [];
    const window = new EventTarget();
    window.__TAURI__ = {core: {invoke: async name => {
      calls.push(name);
      return name === 'monitor_sample' ? {sources: [{id: 'hermes', stream: Array(8).fill(null)}]} : undefined;
    }}};
    const document = {
      visibilityState: 'hidden',
      querySelector: selector => selector === 'h1' ? {textContent: markup.match(/<h1>([^<]+)<\/h1>/)?.[1]} :
        selector === '#root > main[data-monitor-ready="true"]' && /<main[^>]*data-monitor-ready="true"/.test(markup) ? {} : null,
    };
    let poll;
    new Function('window', 'document', 'setInterval', 'clearInterval', script)(window, document, fn => { poll = fn; return 1; }, () => {});
    window.dispatchEvent(new Event('DOMContentLoaded'));
    await poll();
    assert.deepEqual(calls, []);
    document.visibilityState = 'visible';
    await poll();
    assert.deepEqual(calls, ['monitor_sample', 'smoke_observe'], initialMode);
  }
});

test('compact mode keeps missing observations explicit in a themed, independently scrollable monitor panel', async () => {
  const monitor = boot();
  await settle();
  const markup = monitor.markup();
  assert.match(markup, /<h1>Live Monitor<\/h1>/);
  assert.match(markup, /data-theme="light"/);
  assert.match(markup, /aria-pressed="true"[^>]*>Compact<\/button>/);
  assert.match(markup, /aria-pressed="true"[^>]*>Latest<\/button>/);
  assert.match(markup, /No sample/i);
  assert.match(markup, /No observation available/);
  assert.doesNotMatch(markup, /0(?:\.0)? t\/s/);
  assert.equal(declaration('.monitor-body', 'overflow-y'), 'auto');
  assert.match(declaration('.monitor-flyout', 'font-family'), /Segoe UI/);
  assert.equal(declaration('.monitor-flyout', 'color-scheme'), 'dark');
  assert.equal(declaration('.monitor-flyout[data-theme="light"]', 'color-scheme'), 'light');
});

test('focus refreshes theme and data; hidden polling, mode preference and dismiss controls keep their contracts', async () => {
  const monitor = boot({themeSetting: 'system', prefersDark: true});
  await settle();
  assert.match(monitor.markup(), /data-theme="dark"/);
  assert.deepEqual(monitor.calls, [['monitor_theme'], ['monitor_sample']]);
  monitor.setTheme('light');
  monitor.window.dispatchEvent(new Event('focus'));
  await settle();
  assert.match(monitor.markup(), /data-theme="light"/);
  assert.deepEqual(monitor.calls.slice(2), [['monitor_theme'], ['monitor_sample']]);
  assert.equal(monitor.timers[0].ms, 20_000);
  monitor.document.visibilityState = 'hidden';
  monitor.timers[0].callback();
  assert.equal(monitor.calls.length, 4);
  monitor.document.visibilityState = 'visible';
  monitor.document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  assert.deepEqual(monitor.calls.slice(4), [['monitor_sample']]);
  const refresh = find(monitor.tree(), node => node.type === 'button' && /^Refresh/.test(node.props['aria-label']));
  refresh.props.onClick();
  await settle();
  assert.deepEqual(monitor.calls.slice(5), [['monitor_sample']]);
  const performance = find(monitor.tree(), node => node.type === 'button' && node.props.children === 'Performance');
  performance.props.onClick();
  assert.deepEqual(monitor.writes, [['aiuh-monitor-display-v1', 'performance']]);
  const key = Object.assign(new Event('keydown'), {key: 'Escape'});
  monitor.window.dispatchEvent(key);
  const close = find(monitor.tree(), node => node.type === 'button' && /^Close/.test(node.props['aria-label']));
  close.props.onClick();
  const hub = find(monitor.tree(), node => node.type === 'button' && Array.isArray(node.props.children) && node.props.children.some(child => typeof child === 'string' && child.trim() === 'Open Hub'));
  hub.props.onClick();
  assert.deepEqual(monitor.calls.slice(-3), [['close_live_monitor'], ['close_live_monitor'], ['open_hub']]);
});

test('performance keeps observed durations in scale and identifies missing timings', async () => {
  const event = {model: 'local-model', completedAt: checkedAt, kind: 'completed-generation', tps: 31.4, ttftMs: null, reasoningMs: null, contextPct: null};
  const events = [1000, 900, null].map((e2eMs, i) => ({...event, completedAt: new Date(Date.parse(checkedAt) - i * 1000).toISOString(), e2eMs}));
  const monitor = boot({initialMode: 'performance', report: {...idleReport, sources: [{id: 'antigravity', label: 'Antigravity', state: 'observed', detail: 'Measured completed generation', events}]}});
  await settle();
  const markup = monitor.markup();
  assert.match(markup, /Antigravity · Recent completion/);
  assert.match(markup, /Output TPS<\/dt><dd[^>]*>31\.4 t\/s/);
  assert.match(markup, /TTFT<\/dt><dd data-unavailable="true">—/);
  assert.match(markup, /Measured completed generation/);
  const trend = find(monitor.tree(), node => node.props?.['aria-label']?.startsWith('Recent completion latency'));
  const bars = trend.props.children;
  assert.deepEqual(bars.map(bar => [bar.props.title, bar.props['data-unavailable'], bar.props.style?.height]), [
    ['Timing unavailable', true, undefined], ['900ms', false, '90%'], ['1.00s', false, '100%'],
  ]);
  assert.match(markup, /<figcaption>Recent completion latency<\/figcaption>/);
  monitor.setSample(new Error('test failure'));
  monitor.timers[0].callback();
  await settle();
  assert.match(monitor.markup(), /role="alert"[^>]*>Local sample unavailable; last observation retained/);
  assert.match(monitor.markup(), /31\.4 t\/s/);
});

test('quota displays the producer’s manual and provider lanes separately without fabricating readings or check times', async () => {
  const empty = boot({initialMode: 'quota'});
  await settle();
  assert.match(empty.markup(), /No measured quota window/);
  const manual = {subscriptionId: 'desk', metricLabel: 'Requests', windowLabel: 'Weekly', unit: 'requests', measure: 'remaining', value: 0, limit: 10, observedAt: checkedAt};
  const availability = quotaAvailability([], [{profile: {id: 'desk'}, allReadings: [manual]}], 80, Date.parse(checkedAt));
  assert.equal(availability.manualWindows.exhausted, 1);
  const monitor = boot({initialMode: 'quota', report: {...idleReport, checkedAt: 'synthetic', quota: {availability, roi: [], forecasts: []}}});
  await settle();
  const markup = monitor.markup();
  assert.match(markup, /Provider windows[\s\S]*?No windows reported/);
  assert.match(markup, /Manual windows[\s\S]*?Exhausted<\/dt><dd>1<\/dd>/);
  assert.match(markup, /Reset not reported/);
  assert.match(markup, /Check time unavailable/);
  assert.doesNotMatch(markup, /NaN|No measured quota window|Telemetry source/);
});
