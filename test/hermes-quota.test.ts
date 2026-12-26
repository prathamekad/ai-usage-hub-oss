import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HermesAuthPoolQuotaCollector,
  hermesEntriesToQuotaSnapshots,
  parseHermesAuthListOutput,
} from '../src/collectors/hermes/quota.ts';

const SAMPLE_OUTPUT = `openai-codex (4 credentials):
  #1  account-primary      oauth   id=30d05b priority=0 device_code ←
  #2  account-backup       oauth   id=e4c9d3 priority=1 device_code exhausted (30m 30s left)
  #3  chatgpt-3            oauth   id=7f9432 priority=2 device_code rate-limited usage_limit_reached (429) (12m 56s left)
  #4  broken-acct          oauth   id=dead01 priority=3 device_code dead

xai-oauth (1 credentials):
  #1  xai-oauth-oauth-1    oauth   id=1b34dc priority=0 device_code ←
`;

test('parseHermesAuthListOutput distinguishes active, exhausted, rate-limited, and auth-invalid accounts', () => {
  const parsed = parseHermesAuthListOutput(SAMPLE_OUTPUT);
  assert.equal(parsed.length, 5);
  assert.deepEqual(
    parsed.map((e) => ({ alias: e.alias, provider: e.provider, status: e.statusKind, cooldown: e.cooldownSeconds })),
    [
      { alias: 'account-primary', provider: 'openai', status: 'active', cooldown: undefined },
      { alias: 'account-backup', provider: 'openai', status: 'exhausted', cooldown: 1830 },
      { alias: 'chatgpt-3', provider: 'openai', status: 'rate_limited', cooldown: 776 },
      { alias: 'broken-acct', provider: 'openai', status: 'auth_invalid', cooldown: undefined },
      { alias: 'xai-oauth-oauth-1', provider: 'xai', status: 'active', cooldown: undefined },
    ],
  );
});

test('hermesEntriesToQuotaSnapshots keeps numeric quota unavailable and never treats cooldown as confirmed resetAt', () => {
  const entries = parseHermesAuthListOutput(SAMPLE_OUTPUT);
  const snapshots = hermesEntriesToQuotaSnapshots(entries, '2026-11-28T15:30:00.000Z');
  assert.equal(snapshots.length, 5);
  for (const s of snapshots) {
    assert.equal(s.allowance.state, 'unknown');
    assert.equal(s.consumed.state, 'unknown');
    assert.equal(s.remaining.state, 'unknown');
    assert.equal(s.resetAt.state, 'not_provided');
  }
  const exhausted = snapshots[1]!;
  assert.deepEqual(exhausted.limitMode, { state: 'known', value: 'exhausted' });
  assert.deepEqual(exhausted.role, { state: 'known', value: 'exhausted_cooldown' });
  assert.deepEqual(exhausted.resetIntervalSeconds, { state: 'known', value: 1830 });
});

test('HermesAuthPoolQuotaCollector handles missing CLI gracefully and collects via injected runCommand', async () => {
  const collector = new HermesAuthPoolQuotaCollector();
  const missing = await collector.collect({
    runCommand: async () => ({ exitCode: null, stdout: '', stderr: '', errorCode: 'ENOENT' }),
  });
  assert.equal(missing.status, 'unavailable');

  const ok = await collector.collect({
    runCommand: async () => ({ exitCode: 0, stdout: SAMPLE_OUTPUT, stderr: '' }),
  });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.data.length, 5);
});
