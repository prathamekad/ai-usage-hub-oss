import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveNativeTheme } from '../src/desktop/day-night.ts';

test('auto follows local day boundaries and wraps correctly at midnight', () => {
  assert.equal(resolveNativeTheme('auto', 6), 'dark');
  assert.equal(resolveNativeTheme('auto', 7), 'light');
  assert.equal(resolveNativeTheme('auto', 18), 'light');
  assert.equal(resolveNativeTheme('auto', 19), 'dark');
  assert.equal(resolveNativeTheme('auto', 23), 'dark');
  assert.equal(resolveNativeTheme('auto', 0), 'dark');
});

test('manual and Windows themes are never overridden by the time of day', () => {
  for (const hour of [0, 12, 23]) {
    assert.equal(resolveNativeTheme('system', hour), 'system');
    assert.equal(resolveNativeTheme('light', hour), 'light');
    assert.equal(resolveNativeTheme('dark', hour), 'dark');
  }
});
