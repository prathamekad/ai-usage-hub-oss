import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeCollectorHealth } from '../src/desktop/shared/collector-health.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts: string[]): string => readFileSync(path.join(appRoot, ...parts), 'utf8');

test('collector health uses only recorded runs and does not treat unknown as nominal', () => {
  assert.deepEqual(summarizeCollectorHealth([]), {
    sources: 0,
    nominal: 0,
    attention: 0,
    latest: [],
    evidence: 'none',
  });
  const health = summarizeCollectorHealth([
    { sourceId: 'hermes', status: 'ok', startedAt: '2026-11-27T01:00:00.000Z', finishedAt: '2026-11-27T01:01:00.000Z', records: 4 },
    { sourceId: 'hermes', status: 'error', startedAt: '2026-11-27T02:00:00.000Z', finishedAt: '2026-11-27T02:01:00.000Z', records: 0 },
    { sourceId: 'xai', status: 'unavailable', startedAt: '2026-11-27T02:00:00.000Z', finishedAt: null, records: 0 },
    { sourceId: 'ccusage', status: 'empty', startedAt: '2026-11-27T02:00:00.000Z', finishedAt: '2026-11-27T02:00:01.000Z', records: 0 },
  ]);
  assert.equal(health.evidence, 'recorded');
  assert.equal(health.sources, 3);
  assert.equal(health.nominal, 1);
  assert.equal(health.attention, 2);
  assert.equal(health.latest.find((row) => row.sourceId === 'hermes')?.status, 'error');
});

test('Neon V2 shell stays local, persistent, and honest about missing streaming telemetry', () => {
  const app = read('src', 'desktop', 'renderer', 'App.tsx');
  const css = read('src', 'desktop', 'renderer', 'styles', 'neon.css');
  const perf = read('src', 'desktop', 'renderer', 'workspaces', 'PerformanceWorkspace.tsx');
  assert.match(app, /data-density=\{density\}/);
  assert.match(app, /data-privacy=\{settings\.privacyRedaction \? 'on' : 'off'\}/);
  assert.match(app, /patchSettings\(\{ theme: isDark \? 'light' : 'dark' \}\)/);
  assert.match(app, /BrandMark/);
  assert.match(app, /CommandPalette/);
  assert.match(app, /InspectorDrawer/);
  assert.equal(/https?:\/\//i.test(css), false);
  assert.match(css, /IBM Plex Sans/);
  assert.match(css, /IBM Plex Mono/);
  assert.match(perf, /Streaming Performance Telemetry Unavailable/);
  assert.equal(perf.includes('0ms'), false);
});
