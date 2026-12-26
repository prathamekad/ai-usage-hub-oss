/**
 * D4 alerts: the pure controller with an injected sink. Every rule from the
 * contract is exercised directly — scheduled-only failure counting, dedupe and
 * re-arming, the unavailable edge case, low-balance crossings in native units,
 * and the guarantee that a disabled alert never notifies.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AlertController,
  COLLECTION_FAILURE_TITLE,
  collectionFailureBody,
  LOW_BALANCE_TITLE,
  lowBalanceBody,
} from '../src/desktop/alerts.ts';
import type { AlertNotification, AlertRunObservation, AlertSettingsInput, BalanceObservation } from '../src/desktop/alerts.ts';

const COLLECTOR = 'bai-usage';
const KEY = 'bai|provider|account|credit';

const collectSink = (): { notifications: AlertNotification[]; sink: { notify: (notification: AlertNotification) => void } } => {
  const notifications: AlertNotification[] = [];
  return { notifications, sink: { notify: (notification) => notifications.push(notification) } };
};

const settings = (overrides: Partial<AlertSettingsInput> = {}): AlertSettingsInput => ({
  collectionFailure: true,
  lowBalance: false,
  lowBalanceThresholds: {},
  ...overrides,
});

const run = (
  controller: AlertController,
  input: {
    trigger?: string;
    statuses?: readonly string[];
    balances?: readonly BalanceObservation[];
    alertSettings?: AlertSettingsInput;
  },
) =>
  controller.observeRun({
    trigger: input.trigger ?? 'scheduled',
    rows: (input.statuses ?? []).map((status) => ({ collector: COLLECTOR, status })),
    balances: input.balances ?? [],
    settings: input.alertSettings ?? settings(),
  } satisfies AlertRunObservation);

const balance = (overrides: Partial<BalanceObservation> = {}): BalanceObservation => ({
  naturalKey: KEY,
  collectorId: 'bai-balance',
  provider: 'bai',
  balanceKind: 'credit',
  unit: 'BAI_CREDIT',
  state: 'known',
  value: 100,
  ...overrides,
});

test('the first scheduled error does not notify; the second does, once', () => {
  const { notifications, sink } = collectSink();
  const controller = new AlertController(sink);
  assert.deepEqual(run(controller, { statuses: ['error'] }), []);
  const second = run(controller, { statuses: ['error'] });
  assert.equal(second.length, 1);
  assert.deepEqual(notifications[0], {
    kind: 'collection_failure',
    title: COLLECTION_FAILURE_TITLE,
    body: collectionFailureBody(COLLECTOR),
  });
  assert.equal(notifications[0].body, 'bai-usage failed on two consecutive scheduled refreshes.');
  assert.equal(run(controller, { statuses: ['error'] }).length, 0, 'the third consecutive error is deduped');
  assert.equal(run(controller, { statuses: ['error'] }).length, 0);
  assert.equal(notifications.length, 1);
});

test('ok, empty and partial each reset the streak and re-arm the notification', () => {
  for (const healthy of ['ok', 'empty', 'partial']) {
    const { sink } = collectSink();
    const controller = new AlertController(sink);
    run(controller, { statuses: ['error'] });
    run(controller, { statuses: ['error'] });
    assert.equal(run(controller, { statuses: ['error'] }).length, 0, `${healthy}: deduped before the reset`);
    assert.deepEqual(run(controller, { statuses: [healthy] }), [], `${healthy}: a healthy run is silent`);
    assert.deepEqual(run(controller, { statuses: ['error'] }), [], `${healthy}: the streak restarted`);
    assert.equal(run(controller, { statuses: ['error'] }).length, 1, `${healthy}: the alert re-armed`);
  }
});

test('unavailable breaks consecutiveness without counting and without re-arming', () => {
  const { sink } = collectSink();
  const controller = new AlertController(sink);
  run(controller, { statuses: ['error'] });
  run(controller, { statuses: ['unavailable'] });
  run(controller, { statuses: ['error'] });
  assert.equal(run(controller, { statuses: ['error'] }).length, 1, 'two consecutive errors after the break notify');

  // Once fired, an unavailable outcome must not re-arm it.
  run(controller, { statuses: ['unavailable'] });
  run(controller, { statuses: ['error'] });
  assert.equal(run(controller, { statuses: ['error'] }).length, 0, 'no second notification while still in error');
  // A healthy outcome does re-arm it.
  run(controller, { statuses: ['ok'] });
  run(controller, { statuses: ['error'] });
  assert.equal(run(controller, { statuses: ['error'] }).length, 1);
});

test('only scheduled refreshes count: manual, startup and resume runs are ignored', () => {
  const { notifications, sink } = collectSink();
  const controller = new AlertController(sink);
  for (const trigger of ['manual', 'startup', 'resume']) {
    assert.deepEqual(run(controller, { trigger, statuses: ['error'] }), [], `${trigger} must not notify`);
  }
  // None of those touched the scheduled counter, so one scheduled error is still the first.
  assert.deepEqual(run(controller, { statuses: ['error'] }), []);
  assert.equal(run(controller, { statuses: ['error'] }).length, 1);
  assert.equal(notifications.length, 1);
});

test('a disabled collection-failure alert never notifies', () => {
  const { notifications, sink } = collectSink();
  const controller = new AlertController(sink);
  const disabled = settings({ collectionFailure: false });
  run(controller, { statuses: ['error'], alertSettings: disabled });
  run(controller, { statuses: ['error'], alertSettings: disabled });
  assert.deepEqual(notifications, []);
  // Enabling later starts from a clean state rather than an invisible streak.
  assert.deepEqual(run(controller, { statuses: ['error'] }), []);
  assert.equal(run(controller, { statuses: ['error'] }).length, 1);
});

test('per-collector streaks are independent', () => {
  const { sink } = collectSink();
  const controller = new AlertController(sink);
  const twoCollectors = (statuses: readonly (readonly [string, string])[]): readonly AlertNotification[] =>
    controller.observeRun({
      trigger: 'scheduled',
      rows: statuses.map(([collector, status]) => ({ collector, status })),
      balances: [],
      settings: settings(),
    });
  twoCollectors([['bai-usage', 'error'], ['openai-admin', 'ok']]);
  const firstNotification = twoCollectors([['bai-usage', 'error'], ['openai-admin', 'error']]);
  assert.deepEqual(firstNotification.map((entry) => entry.body), [
    'bai-usage failed on two consecutive scheduled refreshes.',
  ]);
  const secondNotification = twoCollectors([['bai-usage', 'error'], ['openai-admin', 'error']]);
  assert.deepEqual(secondNotification.map((entry) => entry.body), [
    'openai-admin failed on two consecutive scheduled refreshes.',
  ]);
  assert.deepEqual(twoCollectors([['bai-usage', 'error'], ['openai-admin', 'error']]), [], 'both alerts deduped');
});

test('a known balance at or below the threshold notifies once, with native units', () => {
  const { notifications, sink } = collectSink();
  const controller = new AlertController(sink);
  const alertSettings = settings({ lowBalance: true, lowBalanceThresholds: { [KEY]: '100' } });
  const first = run(controller, { balances: [balance({ value: 100 })], alertSettings });
  assert.equal(first.length, 1);
  assert.equal(first[0]?.title, LOW_BALANCE_TITLE);
  assert.equal(
    first[0]?.body,
    lowBalanceBody({ provider: 'bai', balanceKind: 'credit', unit: 'BAI_CREDIT', value: 100, threshold: 100 }),
  );
  assert.equal(first[0]?.body.includes('BAI_CREDIT'), true, 'the native unit is preserved verbatim');
  assert.deepEqual(run(controller, { balances: [balance({ value: 90 })], alertSettings }), [], 'still low: no repeat');
  assert.deepEqual(run(controller, { balances: [balance({ value: 100 })], alertSettings }), [], 'exactly at the threshold: no repeat');
  assert.deepEqual(run(controller, { balances: [balance({ value: 1000 })], alertSettings }), [], 'recovery is silent');
  // After recovering above the threshold a new crossing notifies again.
  const crossing = run(controller, { balances: [balance({ value: 5 })], alertSettings });
  assert.equal(crossing.length, 1);
  assert.equal(crossing[0]?.body.includes('5 BAI_CREDIT'), true);
  assert.equal(notifications.length, 2);
});

test('a threshold of "0" is valid and means only a zero balance alerts', () => {
  const { sink } = collectSink();
  const controller = new AlertController(sink);
  const alertSettings = settings({ lowBalance: true, lowBalanceThresholds: { [KEY]: '0' } });
  assert.deepEqual(run(controller, { balances: [balance({ value: 1 })], alertSettings }), []);
  assert.equal(run(controller, { balances: [balance({ value: 0 })], alertSettings }).length, 1);
});

test('unknown, unavailable and missing states never become zero and never re-arm', () => {
  const { sink } = collectSink();
  const controller = new AlertController(sink);
  const alertSettings = settings({ lowBalance: true, lowBalanceThresholds: { [KEY]: '500' } });
  for (const state of ['unknown', 'unavailable', 'not_provided', 'not_applicable']) {
    assert.deepEqual(run(controller, { balances: [balance({ state, value: undefined })], alertSettings }), [], state);
  }
  assert.equal(run(controller, { balances: [balance({ value: 100 })], alertSettings }).length, 1, 'a known low after unknown states notifies: unknown never armed or disarmed anything');
  const controller2 = new AlertController(sink);
  assert.equal(run(controller2, { balances: [balance({ value: 100 })], alertSettings }).length, 1);
  assert.deepEqual(run(controller2, { balances: [balance({ state: 'unknown', value: undefined })], alertSettings }), []);
  assert.deepEqual(run(controller2, { balances: [balance({ value: 50 })], alertSettings }), [], 'unknown did not re-arm');
});

test('a balance without a configured threshold, or without a usable unit, is skipped', () => {
  const { sink } = collectSink();
  const controller = new AlertController(sink);
  assert.deepEqual(run(controller, { balances: [balance({ value: 1 })], alertSettings: settings({ lowBalance: true }) }), []);
  const alertSettings = settings({ lowBalance: true, lowBalanceThresholds: { [KEY]: '500' } });
  assert.deepEqual(run(controller, { balances: [balance({ value: 1, unit: undefined })], alertSettings }), [], 'unlabeled units never notify');
  assert.deepEqual(run(controller, { balances: [balance({ value: 1, unit: '   ' })], alertSettings }), []);
  assert.deepEqual(run(controller, { balances: [balance({ value: 1, provider: undefined })], alertSettings }).length, 1);
  // A different natural key with no threshold is ignored entirely.
  assert.deepEqual(
    run(controller, { balances: [balance({ naturalKey: 'xai|provider|account|usd', unit: 'USD_CENT', value: 1 })], alertSettings }),
    [],
  );
  // ...and the controller still tracks the original key normally.
  assert.deepEqual(run(controller, { balances: [balance({ value: 1 })], alertSettings }), []);
});

test('disabled low-balance alerts never notify and never track', () => {
  const { notifications, sink } = collectSink();
  const controller = new AlertController(sink);
  const off = settings({ lowBalance: false, lowBalanceThresholds: { [KEY]: '500' } });
  run(controller, { balances: [balance({ value: 1 })], alertSettings: off });
  assert.deepEqual(notifications, []);
  const on = settings({ lowBalance: true, lowBalanceThresholds: { [KEY]: '500' } });
  assert.equal(run(controller, { balances: [balance({ value: 1 })], alertSettings: on }).length, 1, 'enabling starts armed');
  run(controller, { balances: [balance({ value: 1 })], alertSettings: off });
  run(controller, { balances: [balance({ value: 1 })], alertSettings: off });
  assert.equal(notifications.length, 1);
});

test('USD_CENT thresholds stay in USD_CENT: no conversion anywhere', () => {
  const { sink } = collectSink();
  const controller = new AlertController(sink);
  const key = 'xai|provider|account|usd';
  const alertSettings = settings({ lowBalance: true, lowBalanceThresholds: { [key]: '2500' } });
  const notified = run(controller, {
    balances: [balance({ naturalKey: key, provider: 'xai', balanceKind: 'prepaid', unit: 'USD_CENT', value: 2500 })],
    alertSettings,
  });
  assert.equal(notified.length, 1);
  assert.equal(notified[0]?.body, 'xai prepaid balance is 2500 USD_CENT; the configured threshold is 2500 USD_CENT.');
});

test('an invalid stored threshold is ignored rather than applied', () => {
  const { notifications, sink } = collectSink();
  const controller = new AlertController(sink);
  for (const bad of ['-1', '1.5', '1e3', ' 5', 'nonsense']) {
    run(controller, {
      balances: [balance({ value: 1 })],
      alertSettings: settings({ lowBalance: true, lowBalanceThresholds: { [KEY]: bad } }),
    });
  }
  assert.deepEqual(notifications, []);
});

test('low balance is evaluated after any completed collection, failure alerts stay scheduled-only', () => {
  const { sink } = collectSink();
  const controller = new AlertController(sink);
  const alertSettings = settings({ lowBalance: true, lowBalanceThresholds: { [KEY]: '500' } });
  const notified = run(controller, { trigger: 'manual', statuses: ['error'], balances: [balance({ value: 1 })], alertSettings });
  assert.equal(notified.length, 1);
  assert.equal(notified[0]?.kind, 'low_balance', 'a manual run may still raise the balance alert');
});
