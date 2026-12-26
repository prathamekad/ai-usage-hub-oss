import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { known, notProvided, unknown } from '../src/domain/availability.ts';
import {
  formatMetricDisplay,
  localCostDisplay,
  PROVIDER_USAGE_DISCLAIMER,
  BILLING_SEPARATION_COPY,
} from '../src/desktop/shared/display.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const walk = (directory: string, files: string[] = []): string[] => {
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) walk(full, files);
    else files.push(full);
  }
  return files;
};

test('unavailable and not_provided are not rendered as numeric zero', () => {
  assert.equal(formatMetricDisplay(notProvided<number>()), 'not provided');
  assert.equal(formatMetricDisplay(unknown<number>()), 'unknown');
  assert.equal(formatMetricDisplay(known(0)), '0');
  assert.equal(formatMetricDisplay(notProvided<number>()).includes('0'), false);
});

test('provider usage copy states it is not additive', () => {
  assert.match(PROVIDER_USAGE_DISCLAIMER, /not additive/);
});

test('cost reports and invoices stay separate in renderer copy', () => {
  assert.match(BILLING_SEPARATION_COPY, /invoice/i);
  assert.match(BILLING_SEPARATION_COPY, /cost report/i);
  assert.equal(/total(ed)? together/i.test(BILLING_SEPARATION_COPY), true);
});

test('local cost display labels actual versus estimated and never invents zero', () => {
  const empty = localCostDisplay({
    byAgent: [],
  });
  assert.equal(empty.text === '0' || empty.text === '0.00', false);
  assert.notEqual(empty.label, 'actual');
  const estimated = localCostDisplay({
    byAgent: [
      {
        estimatedCostUsd: known(1.5),
        actualCostUsd: notProvided<number>(),
      },
    ],
  });
  assert.equal(estimated.label, 'estimated');
  assert.equal(estimated.text.includes('1.5'), true);
});

test('renderer code does not import Node, storage, or collector modules', () => {
  const rendererRoot = path.join(appRoot, 'src', 'desktop', 'renderer');
  const files = walk(rendererRoot);
  assert.equal(files.length > 0, true);
  for (const file of files) {
    if (!/\.(ts|tsx|js|jsx)$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    assert.equal(/from ['"]node:/.test(text), false, file);
    assert.equal(/from ['"][^'"]*\/storage\//.test(text), false, file);
    assert.equal(/from ['"][^'"]*\/collectors\//.test(text), false, file);
    assert.equal(/from ['"][^'"]*\/application\//.test(text), false, file);
    assert.equal(/from ['"]electron['"]/.test(text), false, file);
  }
});
