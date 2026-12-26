/**
 * D4 settings: the versioned file, its strict parsing, the strict patch
 * validation, the threshold rules and the atomic write behaviour.
 *
 * The filesystem is a deterministic in-memory double, so the failure paths
 * (invalid file, unknown version, interrupted write) are exercised directly
 * instead of being hoped for.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  defaultDesktopSettings,
  DESKTOP_SETTINGS_INVALID_DIAGNOSTIC,
  DESKTOP_SETTINGS_VERSION,
  INVALID_SETTINGS_PATCH,
  isValidThresholdKey,
  isValidThresholdValue,
  MAX_LOW_BALANCE_THRESHOLDS,
  parseDesktopSettingsFile,
  parseDesktopSettingsPatch,
  parseDesktopSettingsText,
} from '../src/desktop/settings.ts';
import type { DesktopSettingsV1 } from '../src/desktop/settings.ts';
import { createDesktopSettingsStore, DESKTOP_SETTINGS_FILE_NAME } from '../src/desktop/settings-store.ts';
import { temporaryPathFor } from '../src/desktop/atomic-file.ts';
import type { FileIo } from '../src/desktop/atomic-file.ts';
import { DESKTOP_D3_DEFAULTS } from '../src/desktop/lifecycle.ts';

const DATA_DIR = path.join('C:', 'scratch', 'd4-settings');
const SETTINGS_FILE = path.join(DATA_DIR, DESKTOP_SETTINGS_FILE_NAME);

const createMemoryIo = (): { io: FileIo; files: Map<string, Buffer>; ops: string[] } => {
  const files = new Map<string, Buffer>();
  const ops: string[] = [];
  const io: FileIo = {
    async readText(file) {
      return files.get(file)?.toString('utf8');
    },
    async readBytes(file) {
      return files.get(file);
    },
    async writeBytes(file, data) {
      ops.push(`write ${path.basename(file)}`);
      files.set(file, Buffer.from(data));
    },
    async rename(from, to) {
      ops.push(`rename ${path.basename(from)} -> ${path.basename(to)}`);
      const data = files.get(from);
      if (data === undefined) throw new Error('ENOENT: no such file');
      files.delete(from);
      files.set(to, data);
    },
    async mkdir(directory) {
      ops.push(`mkdir ${path.basename(directory)}`);
    },
    async remove(file) {
      ops.push(`remove ${path.basename(file)}`);
      files.delete(file);
    },
  };
  return { io, files, ops };
};

const validFile = (overrides: Partial<DesktopSettingsV1> = {}): DesktopSettingsV1 => ({
  ...defaultDesktopSettings({ offline: false }),
  ...overrides,
});

test('the v1 defaults are exact and inherit the backend offline value', () => {
  assert.deepEqual(defaultDesktopSettings({ offline: false }), {
    version: 1,
    refreshIntervalMinutes: 15,
    refreshOnLaunch: true,
    runInBackground: true,
    startAtLogin: false,
    offline: false,
    minimizeToTray: true,
    theme: 'auto',
    displayDensity: 'comfortable',
    privacyRedaction: false,
    navigationCollapsed: false,
    currency: 'USD',
    quotaAlertThreshold: 80,
    includeLocalElectricity: false,
    alerts: { collectionFailure: true, lowBalance: false, lowBalanceThresholds: {} },
  });
  // The D4 defaults agree with the D3 lifecycle defaults the tray used.
  const defaults = defaultDesktopSettings({ offline: true });
  assert.equal(defaults.runInBackground, DESKTOP_D3_DEFAULTS.runInBackground);
  assert.equal(defaults.minimizeToTray, DESKTOP_D3_DEFAULTS.minimizeToTray);
  // offline inherits the existing configuration value when no file exists.
  assert.equal(defaults.offline, true);
  assert.equal(DESKTOP_SETTINGS_VERSION, 1);
});

test('appearance keys are optional so an existing v1 file keeps its theme', () => {
  const legacy = validFile({ theme: 'dark' });
  const {
    displayDensity: _density,
    privacyRedaction: _privacy,
    navigationCollapsed: _nav,
    currency: _currency,
    quotaAlertThreshold: _quotaThreshold,
    includeLocalElectricity: _electricity,
    ...withoutAppearance
  } = legacy;
  const result = parseDesktopSettingsFile(withoutAppearance, { offline: false });
  assert.equal(result.usedDefaults, false);
  assert.equal(result.settings.theme, 'dark');
  assert.equal(result.settings.offline, false);
  assert.equal(result.settings.displayDensity, 'comfortable');
  assert.equal(result.settings.privacyRedaction, false);
  assert.equal(result.settings.navigationCollapsed, false);
  assert.equal(result.settings.currency, 'USD');
  assert.equal(result.settings.quotaAlertThreshold, 80);
  assert.equal(result.settings.includeLocalElectricity, false);
  assert.throws(
    () => parseDesktopSettingsPatch({ displayDensity: 'compact' }, validFile()),
    new RegExp(INVALID_SETTINGS_PATCH),
  );
  assert.throws(
    () => parseDesktopSettingsPatch({ currency: 'EUR' }, validFile()),
    new RegExp(INVALID_SETTINGS_PATCH),
  );
  assert.throws(
    () => parseDesktopSettingsPatch({ quotaAlertThreshold: 120 }, validFile()),
    new RegExp(INVALID_SETTINGS_PATCH),
  );
});

test('a valid file round-trips through the store', async () => {
  const { io, files, ops } = createMemoryIo();
  const stored = validFile({
    refreshIntervalMinutes: 60,
    startAtLogin: false,
    theme: 'dark',
    offline: true,
    alerts: { collectionFailure: false, lowBalance: true, lowBalanceThresholds: { 'bai|provider|acct|credit': '500' } },
  });
  files.set(SETTINGS_FILE, Buffer.from(`${JSON.stringify(stored)}\n`, 'utf8'));
  const store = createDesktopSettingsStore({ dataDir: DATA_DIR, io, defaults: { offline: false }, onApplied: () => undefined });
  const loaded = await store.load();
  assert.equal(loaded.usedDefaults, false);
  assert.equal(loaded.diagnostic, undefined);
  assert.deepEqual(loaded.settings, stored);
  assert.deepEqual(store.current, stored);
  assert.deepEqual(ops, [], 'loading never writes');
});

test('corrupt JSON falls back to documented defaults with a fixed diagnostic', () => {
  const result = parseDesktopSettingsText('{"version": 1, "refreshOnLaunch":', { offline: true });
  assert.equal(result.usedDefaults, true);
  assert.deepEqual(result.settings, defaultDesktopSettings({ offline: true }));
  assert.equal(result.diagnostic, DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
  // The diagnostic is fixed text: raw file content never appears.
  assert.equal(result.diagnostic?.includes('refreshOnLaunch'), false);
});

test('an unknown version falls back to documented defaults', () => {
  const nextVersion = { ...validFile(), version: 2 };
  const result = parseDesktopSettingsFile(nextVersion, { offline: false });
  assert.equal(result.usedDefaults, true);
  assert.equal(result.settings.version, 1);
  assert.equal(result.diagnostic, DESKTOP_SETTINGS_INVALID_DIAGNOSTIC);
});

test('the whole file is validated strictly: no partial trust', () => {
  const invalidCases: Array<[string, unknown]> = [
    ['not an object', [1, 2, 3]],
    ['missing field', (() => { const { theme: _theme, ...rest } = validFile(); return rest; })()],
    ['wrong boolean type', { ...validFile(), refreshOnLaunch: 'yes' }],
    ['unknown key', { ...validFile(), extra: true }],
    ['bad interval', { ...validFile(), refreshIntervalMinutes: 10 }],
    ['bad theme', { ...validFile(), theme: 'solarized' }],
    ['alerts not an object', { ...validFile(), alerts: 'on' }],
    ['alerts unknown key', { ...validFile(), alerts: { ...validFile().alerts, extra: 1 } }],
    ['threshold fraction', { ...validFile(), alerts: { ...validFile().alerts, lowBalanceThresholds: { key: '1.5' } } }],
    ['threshold negative', { ...validFile(), alerts: { ...validFile().alerts, lowBalanceThresholds: { key: '-5' } } }],
    ['threshold exponent', { ...validFile(), alerts: { ...validFile().alerts, lowBalanceThresholds: { key: '1e3' } } }],
    ['threshold whitespace', { ...validFile(), alerts: { ...validFile().alerts, lowBalanceThresholds: { key: ' 5 ' } } }],
    ['threshold empty', { ...validFile(), alerts: { ...validFile().alerts, lowBalanceThresholds: { key: '' } } }],
    ['threshold unsafe integer', { ...validFile(), alerts: { ...validFile().alerts, lowBalanceThresholds: { key: '9007199254740993' } } }],
    ['threshold null', { ...validFile(), alerts: { ...validFile().alerts, lowBalanceThresholds: { key: null } } }],
  ];
  for (const [label, input] of invalidCases) {
    const result = parseDesktopSettingsFile(input, { offline: false });
    assert.equal(result.usedDefaults, true, `${label} must fall back`);
    assert.deepEqual(result.settings, defaultDesktopSettings({ offline: false }), label);
  }
});

test('threshold values and keys are validated by the documented rules', () => {
  assert.equal(isValidThresholdValue('0'), true, '"0" is valid');
  assert.equal(isValidThresholdValue('500'), true);
  assert.equal(isValidThresholdValue('9007199254740991'), true, 'the largest safe integer is valid');
  for (const bad of ['-1', '1.5', '1e3', '0x10', 'abc', '', ' ', '5 ', ' 5', '05', '+5', '9007199254740992', '500\n']) {
    assert.equal(isValidThresholdValue(bad), false, `${JSON.stringify(bad)} must be rejected`);
  }
  assert.equal(isValidThresholdKey('bai|provider|acct|credit'), true);
  assert.equal(isValidThresholdKey(''), false);
  assert.equal(isValidThresholdKey(' leading'), false);
  assert.equal(isValidThresholdKey('trailing '), false);
  assert.equal(isValidThresholdKey('nul\u0000byte'), false);
  assert.equal(isValidThresholdKey('x'.repeat(201)), false);
});

test('patches are narrow: unknown keys, wrong types and junk thresholds all throw', () => {
  const current = defaultDesktopSettings({ offline: false });
  assert.deepEqual(parseDesktopSettingsPatch({}, current), current, 'an empty patch is a no-op');
  const merged = parseDesktopSettingsPatch(
    { refreshIntervalMinutes: 5, runInBackground: false, alerts: { lowBalance: true, lowBalanceThresholds: { key: '0' } } },
    current,
  );
  assert.equal(merged.refreshIntervalMinutes, 5);
  assert.equal(merged.runInBackground, false);
  assert.equal(merged.alerts.lowBalance, true);
  assert.equal(merged.alerts.lowBalanceThresholds['key'], '0');
  assert.equal(merged.theme, current.theme, 'unspecified fields keep their value');

  const rejected: unknown[] = [
    null,
    'patch',
    { version: 1 },
    { unknownKey: true },
    { refreshIntervalMinutes: 10 },
    { theme: 'blue' },
    { offline: 'yes' },
    { alerts: 'on' },
    { alerts: { unknownKey: true } },
    { alerts: { collectionFailure: 1 } },
    { alerts: { lowBalanceThresholds: { key: '-1' } } },
    { alerts: { lowBalanceThresholds: { key: '1.25' } } },
    { alerts: { lowBalanceThresholds: { key: '7e1' } } },
    { alerts: { lowBalanceThresholds: { key: ' 7' } } },
    { alerts: { lowBalanceThresholds: { ' bad ': '7' } } },
  ];
  for (const patch of rejected) {
    assert.throws(() => parseDesktopSettingsPatch(patch, current), new RegExp(INVALID_SETTINGS_PATCH), JSON.stringify(patch));
  }
});

test('deleting a threshold removes that key and nothing else', () => {
  const current: DesktopSettingsV1 = defaultDesktopSettings({ offline: false });
  const withTwo = parseDesktopSettingsPatch(
    { alerts: { lowBalanceThresholds: { a: '1', b: '2' } } },
    current,
  );
  assert.deepEqual(withTwo.alerts.lowBalanceThresholds, { a: '1', b: '2' });
  const removed = parseDesktopSettingsPatch({ alerts: { lowBalanceThresholds: { a: null } } }, withTwo);
  assert.deepEqual(removed.alerts.lowBalanceThresholds, { b: '2' });
  assert.equal(Object.hasOwn(removed.alerts.lowBalanceThresholds, 'a'), false);
});

test('updates write a complete valid v1 object atomically', async () => {
  const { io, files, ops } = createMemoryIo();
  const applied: DesktopSettingsV1[] = [];
  const store = createDesktopSettingsStore({
    dataDir: DATA_DIR,
    io,
    defaults: { offline: true },
    onApplied: (settings) => applied.push(settings),
  });
  await store.load();
  const updated = await store.update({ refreshIntervalMinutes: 30, alerts: { lowBalance: true } });
  assert.equal(updated.refreshIntervalMinutes, 30);
  assert.equal(updated.alerts.lowBalance, true);
  assert.equal(updated.offline, true, 'the inherited offline default is part of the written file');
  // Atomic: a temporary file in the same directory is renamed over the target.
  assert.deepEqual(ops, [`mkdir ${path.basename(DATA_DIR)}`, `write ${path.basename(temporaryPathFor(SETTINGS_FILE))}`, `rename ${path.basename(temporaryPathFor(SETTINGS_FILE))} -> ${path.basename(SETTINGS_FILE)}`]);
  const written = files.get(SETTINGS_FILE)?.toString('utf8') ?? '';
  const parsed = JSON.parse(written) as unknown;
  assert.deepEqual(parsed, updated, 'the file holds the complete new object');
  assert.deepEqual(parsed, parseDesktopSettingsFile(parsed, { offline: false }).settings, 'and it re-parses cleanly');
  assert.equal(applied.length, 1, 'applied only after a successful write');
  assert.deepEqual(applied[0], updated);
});

test('a failed write leaves the previous file intact and no temporary behind', async () => {
  const { io, files, ops } = createMemoryIo();
  const store = createDesktopSettingsStore({ dataDir: DATA_DIR, io, defaults: { offline: false }, onApplied: () => undefined });
  await store.load();
  const first = await store.update({ theme: 'dark' });
  const original = files.get(SETTINGS_FILE)?.toString('utf8');
  const failing: FileIo = {
    ...io,
    async rename() {
      throw new Error('EPERM: rename refused');
    },
  };
  const failingStore = createDesktopSettingsStore({ dataDir: DATA_DIR, io: failing, defaults: { offline: false } });
  await failingStore.load();
  await assert.rejects(() => failingStore.update({ theme: 'light' }));
  assert.equal(files.get(SETTINGS_FILE)?.toString('utf8'), original, 'the old complete file survives');
  assert.equal(files.has(temporaryPathFor(SETTINGS_FILE)), false, 'the temporary file was cleaned up');
  assert.equal(failingStore.current.theme, 'dark', 'the in-memory value only changes after a successful write');
  assert.deepEqual(first.theme, 'dark');
  assert.equal(ops.includes(`remove ${path.basename(temporaryPathFor(SETTINGS_FILE))}`), true);
});

test('an absent file is a first start: defaults, no write, no diagnostic', async () => {
  const { io, ops } = createMemoryIo();
  const store = createDesktopSettingsStore({ dataDir: DATA_DIR, io, defaults: { offline: true }, onApplied: () => undefined });
  const loaded = await store.load();
  assert.equal(loaded.usedDefaults, true);
  assert.equal(loaded.diagnostic, undefined);
  assert.equal(loaded.settings.offline, true);
  assert.deepEqual(ops, []);
});

test('an unreadable file is reported with a fixed diagnostic and still starts', async () => {
  const { io } = createMemoryIo();
  const failing: FileIo = {
    ...io,
    async readText() {
      throw new Error('EACCES: permission denied');
    },
  };
  const store = createDesktopSettingsStore({ dataDir: DATA_DIR, io: failing, defaults: { offline: false }, onApplied: () => undefined });
  const loaded = await store.load();
  assert.equal(loaded.usedDefaults, true);
  assert.equal(loaded.diagnostic, 'The desktop settings file could not be read; documented defaults are in use.');
});

test('the settings object has exactly the v1 schema and never a secret field', async () => {
  const { io } = createMemoryIo();
  const store = createDesktopSettingsStore({ dataDir: DATA_DIR, io, defaults: { offline: false }, onApplied: () => undefined });
  await store.load();
  const updated = await store.update({ alerts: { lowBalance: true } });
  assert.deepEqual(Object.keys(updated).sort(), [
    'alerts',
    'currency',
    'displayDensity',
    'includeLocalElectricity',
    'minimizeToTray',
    'navigationCollapsed',
    'offline',
    'privacyRedaction',
    'quotaAlertThreshold',
    'refreshIntervalMinutes',
    'refreshOnLaunch',
    'runInBackground',
    'startAtLogin',
    'theme',
    'version',
  ]);
  assert.deepEqual(Object.keys(updated.alerts).sort(), ['collectionFailure', 'lowBalance', 'lowBalanceThresholds']);
});

test('a threshold map larger than the documented bound is rejected', () => {
  const thresholds: Record<string, string> = {};
  for (let index = 0; index <= MAX_LOW_BALANCE_THRESHOLDS; index += 1) thresholds[`key-${index}`] = '1';
  const result = parseDesktopSettingsFile({ ...validFile(), alerts: { ...validFile().alerts, lowBalanceThresholds: thresholds } }, { offline: false });
  assert.equal(result.usedDefaults, true);
});

test('an existing settings file without a saved range still loads', () => {
  const saved = validFile();
  assert.equal(Object.hasOwn(saved, 'rolling24h'), false);
  const result = parseDesktopSettingsFile(saved, { offline: saved.offline });
  assert.equal(result.usedDefaults, false);
  assert.equal(result.settings.refreshIntervalMinutes, saved.refreshIntervalMinutes);
});
