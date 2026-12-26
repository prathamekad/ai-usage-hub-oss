import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nodeFileIo } from '../src/desktop/atomic-file.ts';
import { createSubscriptionStore, SUBSCRIPTION_FILE, validateSubscriptionInput } from '../src/desktop/subscription-store.ts';

const input = { accountLabel: 'ChatGPT primary', window: 'five_hour' as const, remainingPercent: 64.5,
  resetAt: '2026-11-08T10:30:00.000Z' };
const fixedNow = () => new Date('2026-11-07T13:00:00.000Z');

test('manual subscription input is strictly validated and cannot contain secrets or extra metadata', () => {
  assert.deepEqual(validateSubscriptionInput(input), input);
  for (const bad of [
    null, [], 'hello', { ...input, token: 'unsafe' }, { ...input, accountLabel: 'foo@example.com' },
    { ...input, accountLabel: 'sk-prohibited' }, { ...input, accountLabel: 'Bearer value' },
    { ...input, remainingPercent: -1 }, { ...input, remainingPercent: 100.1 },
    { ...input, remainingPercent: NaN }, { ...input, window: 'api_cost' },
    { ...input, resetAt: '2026-11-08' },
  ]) {
    assert.throws(() => validateSubscriptionInput(bad), /Invalid subscription observation/);
  }
});

test('observations persist atomically with local aliases, no credentials, and explicit manual provenance', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aiuh-subscriptions-'));
  try {
    let i = 0;
    const config = { dataDir: dir, io: nodeFileIo, now: fixedNow,
      newId: () => ['00000000-0000-4000-a000-000000000001','00000000-0000-4000-a000-000000000002'][i++]! };
    const first = createSubscriptionStore(config);
    await first.load();
    assert.deepEqual(first.list(), []);
    const [one, two] = await Promise.all([
      first.add(input),
      first.add({ accountLabel: 'ChatGPT secondary', window: 'weekly', remainingPercent: 10 }),
    ]);
    assert.equal(one.evidence, 'manually_recorded');
    assert.equal(one.observedAt, '2026-11-07T13:00:00.000Z');
    assert.equal(two.evidence, 'manually_recorded');
    assert.equal(first.list().length, 2);
    const raw = await readFile(path.join(dir, SUBSCRIPTION_FILE), 'utf8');
    assert.equal(raw.includes('ChatGPT primary'), true);
    assert.equal(raw.includes('OPENAI_ADMIN_KEY'), false);
    assert.equal(raw.includes('auth.json'), false);
    const other = createSubscriptionStore(config);
    await other.load();
    assert.equal(other.list().length, 2);
    assert.equal(other.list()[0]?.accountLabel, 'ChatGPT secondary');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('invalid existing data fails closed without being overwritten', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aiuh-subscriptions-corrupt-'));
  try {
    await writeFile(path.join(dir, SUBSCRIPTION_FILE), '{"invalid":true}', 'utf8');
    const store = createSubscriptionStore({ dataDir: dir, io: nodeFileIo });
    await assert.rejects(() => store.load(), /Subscription observations unavailable/);
    await assert.rejects(() => store.add(input), /Subscription observations unavailable/);
    assert.equal(await readFile(path.join(dir, SUBSCRIPTION_FILE), 'utf8'), '{"invalid":true}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
