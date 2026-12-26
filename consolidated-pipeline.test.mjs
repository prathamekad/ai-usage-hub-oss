import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {createPipeline, plantHermesSessions, writeSettings, AUTH_MARKER, SETTINGS_FILE} from './v3-native/synthetic-pipeline.mjs';
import {dispatch} from './v3-native/synthetic-worker.mjs';

const authorize = (root) => {
  mkdirSync(root, {recursive: true});
  writeFileSync(path.join(root, AUTH_MARKER), JSON.stringify({version: 1, purpose: 'authorized-synthetic-home'}));
};
const tempHome = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'aiuh-synthetic-'));
  authorize(root);
  return root;
};

test('settings writes survive a crash-left temporary file', () => {
  const home = tempHome();
  try {
    const stale = path.join(home, SETTINGS_FILE + '.in-progress');
    writeFileSync(stale, 'partial');
    const settings = {version: 1, refreshIntervalMinutes: 30, runInBackground: false};
    assert.deepEqual(writeSettings(home, settings), settings);
    assert.deepEqual(createPipeline(home).settings(), settings);
    assert.equal(readFileSync(stale, 'utf8'), 'partial');
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});

test('worker valuation uses the admitted non-default range for subscription ROI', async () => {
  const home = tempHome();
  try {
    const range = {from: '2026-11-01', to: '2026-11-30'};
    const pipeline = createPipeline(home, {range, now: () => new Date('2026-12-01T12:00:00Z')});
    await pipeline.ledger.load();
    const {id} = await pipeline.ledger.createProfile({provider: 'OpenAI', plan: 'Team', accountLabel: 'desk'});
    for (const [windowLabel, fee, value] of [[`${range.from} to ${range.to}`, 10, 30], ['2026-12-06 to 2026-12-06', 10, 20]]) {
      for (const [metricLabel, amount] of [['Subscription fee', fee], ['Subscription API value', value]]) {
        await pipeline.ledger.addReading({subscriptionId: id, metricLabel, windowLabel, measure: 'used', unit: 'USD', value: amount});
      }
    }
    const reply = await dispatch(pipeline, range, {op: 'valuation', ...range});
    assert.equal(reply.status, 'ok');
    assert.equal(reply.view.roi.ratio, 3);
    assert.equal((await createPipeline(home).subscriptionView()).roi.ratio, 2);
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});

test('synthetic collectors publish without replaying a sealed fixture', async () => {
  const home = tempHome();
  try {
    const midnight = Date.parse('2026-12-05T18:30:00.000Z') / 1000;
    const before = Date.parse('2026-12-05T18:29:00.000Z') / 1000;
    plantHermesSessions(home, [
      {id: 'before-midnight', started_at: before, input: 3, output: 1},
      {id: 'after-midnight', started_at: midnight, input: 11, output: 5},
    ]);
    const pipeline = createPipeline(home, {now: () => new Date('2026-12-06T12:00:00.000Z'), range: {from: '2026-12-06', to: '2026-12-06'}});
    const first = pipeline.request('manual');
    const second = pipeline.request('timer');
    const [published, joined] = await Promise.all([first, second]);
    assert.equal(joined.status, 'join');
    assert.equal(published.status, 'published');
    assert.equal(published.generation, 1);
    const observations = published.snapshot.localUsage.observations ?? [];
    assert.equal(observations.length, 1);
    assert.equal(observations[0].date, '2026-12-06');
    assert.equal(published.snapshot.historicalValuation.coverage.priced, 0);
    assert.equal(published.snapshot.billing.records?.length ?? published.snapshot.billing.length ?? 0, 0);
    assert.deepEqual(pipeline.authentication, {
      officialAdminKey: 'unavailable', oauth: 'unavailable', browserLogin: 'unavailable', deviceCode: 'unavailable',
    });
    const page = pipeline.readPage(1, 'localUsage.observations', 0);
    assert.equal(page.generation, 1);
    assert.equal(page.value.length, 1);
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});

test('settings persist, overlap stays single, and an indeterminate commit is not retried', async () => {
  const home = tempHome();
  try {
    assert.throws(() => writeSettings(home, {refreshIntervalMinutes: 1, runInBackground: true}), /invalid operational settings/);
    writeSettings(home, {refreshIntervalMinutes: 15, runInBackground: false});
    const blocked = await createPipeline(home).request('timer');
    assert.equal(blocked.status, 'disabled');
    const uncertain = createPipeline(home, {publishOutcome: 'indeterminate', now: () => new Date('2026-12-06T12:00:00.000Z')});
    plantHermesSessions(home, [{id: 'one', started_at: Date.parse('2026-12-05T18:30:00.000Z') / 1000}]);
    const first = await uncertain.request('manual');
    assert.equal(first.status, 'indeterminate');
    assert.equal((await uncertain.request('manual')).status, 'unavailable');
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});

test('disconnect cancels outstanding work and accounts stay independent', async () => {
  const home = tempHome();
  try {
    let tick = Date.parse('2026-12-06T12:00:00.000Z');
    const pipeline = createPipeline(home, {now: () => new Date(tick)});
    await pipeline.accounts.load();
    const a = await pipeline.accounts.create({provider: 'openai', alias: 'desk'});
    const b = await pipeline.accounts.create({provider: 'openai', alias: 'lab'});
    assert.notEqual(a.id, b.id);
    plantHermesSessions(home, [{id: 'slow', started_at: Date.parse('2026-12-05T18:30:00.000Z') / 1000}]);
    const pending = pipeline.request('manual');
    const cancelled = await pipeline.disconnect(a.id);
    assert.equal(cancelled.profile.enabled, false);
    assert.equal(cancelled.outstanding, 'cancelled');
    const result = await pending;
    assert.equal(result.status, 'cancelled');
    assert.equal(pipeline.accounts.find(b.id).enabled, true);
    await pipeline.ledger.load();
    const left = await pipeline.ledger.createProfile({provider: 'OpenAI', plan: 'Team', accountLabel: 'desk'});
    const right = await pipeline.ledger.createProfile({provider: 'OpenAI', plan: 'Team', accountLabel: 'lab'});
    const reset = '2026-12-07T00:00:00.000Z';
    await pipeline.ledger.addReading({subscriptionId: left.id, metricLabel: 'Requests', windowLabel: '5h', measure: 'remaining', unit: 'requests', value: 80, limit: 100, resetAt: reset});
    tick += 120000;
    await pipeline.ledger.addReading({subscriptionId: left.id, metricLabel: 'Requests', windowLabel: '5h', measure: 'remaining', unit: 'requests', value: 60, limit: 100, resetAt: reset});
    tick += 120000;
    await pipeline.ledger.addReading({subscriptionId: right.id, metricLabel: 'Requests', windowLabel: '5h', measure: 'remaining', unit: 'requests', value: 10, limit: 100, resetAt: reset});
    const view = await pipeline.subscriptionView(tick);
    assert.equal(view.availability.providerWindows.total, 0);
    assert.equal(view.availability.manualWindows.total, 2);
    assert.equal(view.forecasts.find(row => row.account === 'lab').forecast, null);
    assert.notEqual(view.forecasts.find(row => row.account === 'desk').forecast, null);
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});

test('eighteen thousand synthetic sessions publish through bounded pages', async () => {
  const home = tempHome();
  try {
    const start = Date.parse('2026-12-05T18:30:00.000Z') / 1000;
    const sessions = Array.from({length: 18000}, (_, i) => ({id: 's' + i, started_at: start, input: 10 + (i % 7), output: 2}));
    plantHermesSessions(home, sessions);
    const before = process.memoryUsage().rss;
    const cpu = process.cpuUsage();
    const began = performance.now();
    const published = await createPipeline(home, {now: () => new Date('2026-12-06T12:00:00.000Z'), range: {from: '2026-12-06', to: '2026-12-06'}}).request('manual');
    const elapsed = performance.now() - began;
    const cpuAfter = process.cpuUsage(cpu);
    const rss = process.memoryUsage().rss - before;
    assert.equal(published.status, 'published');
    const full = Buffer.byteLength(JSON.stringify(published.snapshot));
    let pageBytes = 0;
    const observations = published.snapshot.localUsage.observations.length;
    assert.ok(observations > 0);
    const pages = Math.ceil(observations / 200);
    for (let i = 0; i < pages; i++) pageBytes += Buffer.byteLength(JSON.stringify(createPipeline(home).readPage(1, 'localUsage.observations', i)));
    assert.ok(pageBytes < full || pages > 1);
    assert.ok(elapsed < 120000);
    console.log(JSON.stringify({records: sessions.length, observations, elapsedMs: Math.round(elapsed), rssDelta: rss, cpuUserUs: cpuAfter.user, cpuSystemUs: cpuAfter.system, fullBytes: full, pageBytes, pages}));
  } finally {
    rmSync(home, {recursive: true, force: true});
  }
});
