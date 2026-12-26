import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AlertController,
  DEFAULT_QUOTA_COOLDOWN_MS,
  maskAlertText,
  notificationCooldownAllows,
  quotaAlertBody,
  quotaWindowFrom,
} from '../src/desktop/alerts.ts';
import type { AlertNotification, QuotaWindowObservation } from '../src/desktop/alerts.ts';

const sink = () => {
  const seen: AlertNotification[] = [];
  return { seen, notify: (notification: AlertNotification) => { seen.push(notification); } };
};

const window = (overrides: Partial<QuotaWindowObservation> = {}): QuotaWindowObservation => ({
  key: 'acct-1/weekly',
  label: 'Account-A weekly',
  measured: true,
  usedPct: 84,
  exhausted: false,
  ...overrides,
});

test('a measured window notifies once per crossing and re-arms below the threshold', () => {
  const output = sink();
  const controller = new AlertController(output);
  const now = Date.parse('2026-12-07T10:00:00.000Z');
  // Cooldown set to zero so this test proves crossing/re-arm semantics alone.
  const crossing = { thresholdPct: 80, privacy: false, cooldownMs: 0 } as const;

  const first = controller.observeQuota({ windows: [window()], ...crossing, now });
  assert.equal(first.length, 1);
  assert.equal(first[0]?.kind, 'quota_threshold');
  assert.match(first[0]?.body ?? '', /84%/);

  // Same window again while still over: no repeat.
  const second = controller.observeQuota({ windows: [window()], ...crossing, now: now + 60_000 });
  assert.equal(second.length, 0);

  // Drops below: re-arms.
  controller.observeQuota({ windows: [window({ usedPct: 40 })], ...crossing, now: now + 120_000 });

  const third = controller.observeQuota({ windows: [window()], ...crossing, now: now + 180_000 });
  assert.equal(third.length, 1);
  assert.equal(output.seen.length, 2);
});

test('unmeasured and unknown windows never notify and never read as zero', () => {
  const output = sink();
  const controller = new AlertController(output);
  const now = 1_000;
  const result = controller.observeQuota({
    windows: [
      window({ key: 'a', measured: false, usedPct: null }),
      window({ key: 'b', usedPct: null }),
    ],
    thresholdPct: 1,
    privacy: false,
    now,
  });
  assert.equal(result.length, 0);
  assert.equal(output.seen.length, 0);
});

test('cooldown suppresses a re-armed crossing until the gap elapses', () => {
  const output = sink();
  const controller = new AlertController(output);
  const now = Date.parse('2026-12-07T10:00:00.000Z');
  controller.observeQuota({ windows: [window()], thresholdPct: 80, privacy: false, now });
  controller.observeQuota({ windows: [window({ usedPct: 10 })], thresholdPct: 80, privacy: false, now: now + 1_000 });

  const blocked = controller.observeQuota({ windows: [window()], thresholdPct: 80, privacy: false, now: now + 2_000 });
  assert.equal(blocked.length, 0);

  const allowed = controller.observeQuota({
    windows: [window()],
    thresholdPct: 80,
    privacy: false,
    now: now + DEFAULT_QUOTA_COOLDOWN_MS,
  });
  assert.equal(allowed.length, 1);
});

test('exhausted windows notify even when the percentage is unreadable', () => {
  const output = sink();
  const controller = new AlertController(output);
  const result = controller.observeQuota({
    windows: [window({ usedPct: 99.6, exhausted: true })],
    thresholdPct: 95,
    privacy: false,
    now: 5,
  });
  assert.equal(result.length, 1);
  assert.match(result[0]?.body ?? '', /100%/);
});

test('privacy mode masks currency in the notification body only', () => {
  const output = sink();
  const controller = new AlertController(output);
  const masked = controller.observeQuota({
    windows: [window({ label: 'Account-A weekly ($120.00 remaining)' })],
    thresholdPct: 80,
    privacy: true,
    now: 7,
  });
  assert.equal(masked.length, 1);
  assert.match(masked[0]?.body ?? '', /••••/);
  assert.equal((masked[0]?.body ?? '').includes('120.00'), false);
  // The percentage is not money, so it survives masking.
  assert.match(masked[0]?.body ?? '', /84%/);

  const plain = sink();
  new AlertController(plain).observeQuota({
    windows: [window({ label: 'Account-A weekly ($120.00 remaining)' })],
    thresholdPct: 80,
    privacy: false,
    now: 7,
  });
  assert.match(plain.seen[0]?.body ?? '', /\$120\.00/);
});

test('quota window mapping refuses windows that cannot carry a percentage', () => {
  const base = { key: 'k', label: 'Desk · weekly', limitMode: 'limited', allowance: 100, consumed: 82, remaining: 18 };
  const window = quotaWindowFrom(base);
  assert.equal(window?.measured, true);
  assert.equal(Math.round(window?.usedPct ?? 0), 82);
  assert.equal(window?.exhausted, false);

  assert.equal(quotaWindowFrom({ ...base, limitMode: 'unlimited' }), null, 'unlimited has no threshold');
  assert.equal(quotaWindowFrom({ ...base, allowance: null }), null, 'unknown allowance is not zero');
  assert.equal(quotaWindowFrom({ ...base, allowance: 0 }), null);
  assert.equal(quotaWindowFrom({ ...base, consumed: null }), null, 'unknown consumed is not zero');
  assert.equal(quotaWindowFrom({ ...base, consumed: -1 }), null);

  const capped = quotaWindowFrom({ ...base, allowance: 10, consumed: 25, remaining: 0 });
  assert.equal(capped?.usedPct, 100, 'utilization is capped, never above 100');
  assert.equal(capped?.exhausted, true);
});

test('cooldown helper fails open on an unreadable timestamp and closed inside the gap', () => {
  assert.equal(notificationCooldownAllows(null, 10, 5), true);
  assert.equal(notificationCooldownAllows(Number.NaN, 10, 5), true);
  assert.equal(notificationCooldownAllows(10, 12, 5), false);
  assert.equal(notificationCooldownAllows(10, 15, 5), true);
});

test('body wording labels the window and never asserts routing status', () => {
  const body = quotaAlertBody('Account-A weekly', 91.4, 80);
  assert.match(body, /Account-A weekly/);
  assert.match(body, /91%/);
  assert.match(body, /independent window/);
  assert.equal(/rout|fallback|switch/i.test(body), false);
});
