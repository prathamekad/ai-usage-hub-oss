import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appliedMigrations, migrate, openDatabase } from '../src/storage/db.ts';
import { MIGRATIONS } from '../src/storage/schema.ts';
import { ingestBalanceSnapshots, ingestQuotaSnapshots } from '../src/storage/provider-ingest.ts';
import { loadLatestBalanceSnapshots, loadLatestQuotaSnapshots, loadProviderState } from '../src/storage/provider-query.ts';
import { BaiBalanceCollector } from '../src/collectors/bai/balance.ts';
import { BaiQuotaCollector } from '../src/collectors/bai/quota.ts';
import { BaiStateProbe } from '../src/collectors/bai/client.ts';
import { mapBaiBalancePayload } from '../src/collectors/bai/map.ts';
import { BAI_CREDENTIAL_NAME, staticSecretLookup } from '../src/net/secrets.ts';
import { recordCollectRun } from '../src/storage/ingest.ts';
import { countObservations } from '../src/storage/ingest.ts';
import { known, notProvided, valueOf } from '../src/domain/availability.ts';
import { withBalanceHash, withQuotaHash } from '../src/domain/records.ts';
import type { BoundedHttpRequestFn, BoundedHttpResult, CollectorContext } from '../src/collectors/types.ts';
import {
  PROVIDER_ERROR_MARKER,
  RAW_BODY_MARKER,
  SYNTHETIC_BAI_SECRET,
  personalBalancePayload,
  teamAdminLimitedPayload,
  teamLimitedZeroAllowancePayload,
  teamMemberUnlimitedPayload,
} from './helpers/bai.ts';

const withDb = <T>(run: (db: DatabaseSync, file: string) => T): T => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-provider-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    return run(handle.db, file);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
};

const mapped = (payload: unknown) => {
  const result = mapBaiBalancePayload(payload, '2026-09-27T00:00:00.000Z');
  assert.equal(result.status, 'ok');
  if (result.status !== 'ok') throw new Error('expected mapped payload');
  return result.state;
};

test('quota storage round-trips credits, limit mode and not_provided remaining', () => {
  withDb((db) => {
    const state = mapped(teamAdminLimitedPayload());
    const first = ingestQuotaSnapshots(db, state.quotas);
    assert.equal(first.inserted, 1);
    const stored = loadLatestQuotaSnapshots(db);
    assert.equal(stored.length, 1);
    const quota = stored[0]!;
    assert.equal(quota.unit, 'credits');
    assert.equal(quota.limitMode.state, 'known');
    assert.equal(valueOf(quota.limitMode), 'limited');
    assert.equal(quota.allowance.state, 'known');
    assert.equal(valueOf(quota.allowance), 3_000_000);
    assert.equal(valueOf(quota.consumed), 450_000);
    assert.equal(quota.remaining.state, 'not_provided');
    const raw = db.prepare('SELECT remaining, remaining_state FROM quota_snapshots').get() as {
      remaining: number | null;
      remaining_state: string;
    };
    assert.equal(raw.remaining, null);
    assert.equal(raw.remaining_state, 'not_provided');
  });
});

test('balance storage round-trips known zero and native Credits', () => {
  withDb((db) => {
    const state = mapped(personalBalancePayload(0));
    ingestBalanceSnapshots(db, state.balances);
    const stored = loadLatestBalanceSnapshots(db);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.balance.state, 'known');
    assert.equal(valueOf(stored[0]!.balance), 0);
    assert.equal(valueOf(stored[0]!.currency), 'BAI_CREDIT');
    const raw = db.prepare('SELECT balance, balance_state, currency FROM balance_snapshots').get() as {
      balance: number | null;
      balance_state: string;
      currency: string;
    };
    assert.equal(raw.balance, 0);
    assert.equal(raw.balance_state, 'known');
    assert.equal(raw.currency, 'BAI_CREDIT');
  });
});

test('repeated ingestion of the same provider observation is idempotent', () => {
  withDb((db) => {
    const state = mapped(teamAdminLimitedPayload());
    const firstQuota = ingestQuotaSnapshots(db, state.quotas);
    const firstBalance = ingestBalanceSnapshots(db, state.balances);
    const secondQuota = ingestQuotaSnapshots(db, state.quotas);
    const secondBalance = ingestBalanceSnapshots(db, state.balances);
    assert.equal(firstQuota.inserted, 1);
    assert.equal(firstBalance.inserted, 1);
    assert.equal(secondQuota.inserted, 0);
    assert.equal(secondQuota.updated, 0);
    assert.equal(secondQuota.unchanged, 1);
    assert.equal(secondBalance.inserted, 0);
    assert.equal(secondBalance.unchanged, 1);
    assert.equal(loadLatestQuotaSnapshots(db).length, 1);
    assert.equal(loadLatestBalanceSnapshots(db).length, 1);
  });
});

test('latest snapshot query does not mix provider state with token history', () => {
  withDb((db) => {
    ingestQuotaSnapshots(db, mapped(teamMemberUnlimitedPayload()).quotas);
    ingestBalanceSnapshots(db, mapped(personalBalancePayload(9)).balances);
    assert.equal(countObservations(db), 0);
    const view = loadProviderState(db);
    assert.equal(view.quotas.length, 1);
    assert.equal(view.balances.length, 1);
    assert.equal(view.quotas[0]!.limitMode.state, 'known');
    assert.equal(valueOf(view.quotas[0]!.limitMode), 'unlimited');
    assert.equal(view.quotas[0]!.allowance.state, 'not_applicable');
    assert.equal(valueOf(view.balances[0]!.balance), 9);
  });
});

test('explicit zero allowance round-trips as known zero', () => {
  withDb((db) => {
    ingestQuotaSnapshots(db, mapped(teamLimitedZeroAllowancePayload()).quotas);
    const quota = loadLatestQuotaSnapshots(db)[0]!;
    assert.equal(quota.allowance.state, 'known');
    assert.equal(valueOf(quota.allowance), 0);
    const raw = db.prepare('SELECT allowance, allowance_state FROM quota_snapshots').get() as {
      allowance: number | null;
      allowance_state: string;
    };
    assert.equal(raw.allowance, 0);
    assert.equal(raw.allowance_state, 'known');
  });
});

test('provider-state tables are added when upgrading a Phase 1.1 database', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-migrate-p2-'));
  const file = path.join(directory, 'usage.db');
  const raw = new DatabaseSync(file);
  try {
    migrate(raw, MIGRATIONS.slice(0, 4));
    assert.deepEqual(appliedMigrations(raw), [1, 2, 3, 4]);
    const before = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as Array<{ name: string }>;
    assert.equal(before.some((row) => row.name === 'quota_snapshots'), false);
    assert.equal(before.some((row) => row.name === 'balance_snapshots'), false);

    const applied = migrate(raw);
    assert.deepEqual(applied, [5, 6, 7, 8]);
    const after = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as Array<{ name: string }>;
    const names = after.map((row) => row.name);
    assert.ok(names.includes('quota_snapshots'));
    assert.ok(names.includes('balance_snapshots'));
    assert.ok(names.includes('billing_records'));
    assert.ok(names.includes('usage_observations'));
    assert.ok(names.includes('provider_usage_observations'));
  } finally {
    raw.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('provider-state storage never persists secrets or raw provider bodies', () => {
  withDb((db, file) => {
    const state = mapped(teamAdminLimitedPayload());
    ingestQuotaSnapshots(db, state.quotas);
    ingestBalanceSnapshots(db, state.balances);
    recordCollectRun(db, {
      sourceId: 'bai-balance',
      startedAt: '2026-09-27T00:00:00.000Z',
      finishedAt: '2026-09-27T00:00:01.000Z',
      status: 'ok',
      records: 1,
      diagnostics: [{ level: 'info', code: 'ok', message: 'collected' }],
    });
    const dump = readFileSync(file);
    const text = dump.toString('utf8');
    assert.equal(text.includes(SYNTHETIC_BAI_SECRET), false);
    assert.equal(text.includes(RAW_BODY_MARKER), false);
    assert.equal(text.includes(PROVIDER_ERROR_MARKER), false);
    assert.equal(text.toLowerCase().includes('authorization'), false);
  });
});

const tableCount = (db: DatabaseSync, table: string): number => {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return row.n;
};

const isUnsafeIntegerRejection = (error: unknown): boolean =>
  error instanceof Error &&
  !(error instanceof RangeError) &&
  /unsafe provider-state integer/i.test(error.message);

const jsonOk = (payload: unknown): BoundedHttpResult => ({
  ok: true,
  status: 200,
  bodyText: JSON.stringify(payload),
  truncated: false,
  byteLength: JSON.stringify(payload).length,
});

const collectorContext = (payload: unknown): CollectorContext => {
  const http: BoundedHttpRequestFn = async () => jsonOk(payload);
  return {
    httpRequest: http,
    lookupSecret: staticSecretLookup({ [BAI_CREDENTIAL_NAME]: SYNTHETIC_BAI_SECRET }),
  };
};

test('unsafe integer from B.AI collector writes no provider-state row', async () => {
  const probe = new BaiStateProbe();
  const ctx = collectorContext(personalBalancePayload(Number.MAX_SAFE_INTEGER + 1));
  const quotaResult = await new BaiQuotaCollector(probe).collect(ctx);
  const balanceResult = await new BaiBalanceCollector(probe).collect(ctx);
  assert.equal(quotaResult.status, 'error');
  assert.equal(balanceResult.status, 'error');
  assert.equal(quotaResult.data.length, 0);
  assert.equal(balanceResult.data.length, 0);
  withDb((db) => {
    const quotaSummary =
      quotaResult.data.length > 0
        ? ingestQuotaSnapshots(db, quotaResult.data)
        : { inserted: 0, updated: 0, unchanged: 0 };
    const balanceSummary =
      balanceResult.data.length > 0
        ? ingestBalanceSnapshots(db, balanceResult.data)
        : { inserted: 0, updated: 0, unchanged: 0 };
    assert.equal(quotaSummary.inserted, 0);
    assert.equal(balanceSummary.inserted, 0);
    assert.equal(tableCount(db, 'quota_snapshots'), 0);
    assert.equal(tableCount(db, 'balance_snapshots'), 0);
    assert.equal(loadLatestQuotaSnapshots(db).length, 0);
    assert.equal(loadLatestBalanceSnapshots(db).length, 0);
  });
});

test('storage rejects an unsafe integer snapshot before sqlite persistence', () => {
  withDb((db) => {
    const snapshot = withBalanceHash({
      sourceId: 'bypass-balance',
      collectorId: 'bypass-balance',
      provider: known('test-provider'),
      account: known('test-account'),
      balanceKind: 'personal-credit',
      balance: known(Number.MAX_SAFE_INTEGER + 1),
      currency: known('BAI_CREDIT'),
      provenance: 'provider_reported',
      confidence: 'high',
      observedAt: '2026-09-27T00:00:00.000Z',
    });
    assert.throws(() => ingestBalanceSnapshots(db, [snapshot]), isUnsafeIntegerRejection);
    assert.equal(tableCount(db, 'balance_snapshots'), 0);
    assert.equal(tableCount(db, 'quota_snapshots'), 0);
    assert.doesNotThrow(() => loadLatestBalanceSnapshots(db));
    assert.doesNotThrow(() => loadLatestQuotaSnapshots(db));
    assert.equal(loadLatestBalanceSnapshots(db).length, 0);
    assert.equal(loadLatestQuotaSnapshots(db).length, 0);

    const quota = withQuotaHash({
      sourceId: 'bypass-quota',
      collectorId: 'bypass-quota',
      provider: known('test-provider'),
      account: known('test-account'),
      windowKind: 'member-quota',
      unit: 'credits',
      limitMode: known('limited'),
      role: known('member'),
      allowance: known(1),
      consumed: known(Number.MAX_SAFE_INTEGER + 1),
      remaining: notProvided<number>(),
      windowStart: notProvided<string>(),
      windowEnd: notProvided<string>(),
      resetAt: notProvided<string>(),
      resetIntervalSeconds: notProvided<number>(),
      provenance: 'provider_reported',
      confidence: 'high',
      observedAt: '2026-09-27T00:00:00.000Z',
    });
    assert.throws(() => ingestQuotaSnapshots(db, [quota]), isUnsafeIntegerRejection);
    assert.equal(tableCount(db, 'quota_snapshots'), 0);
    assert.doesNotThrow(() => loadLatestQuotaSnapshots(db));
    assert.equal(loadLatestQuotaSnapshots(db).length, 0);
  });
});

test('MAX_SAFE_INTEGER round-trips through mapper, ingest, sqlite and query', () => {
  withDb((db) => {
    const state = mapped(personalBalancePayload(Number.MAX_SAFE_INTEGER));
    assert.equal(valueOf(state.balances[0]!.balance), Number.MAX_SAFE_INTEGER);
    const summary = ingestBalanceSnapshots(db, state.balances);
    assert.equal(summary.inserted, 1);
    const stored = loadLatestBalanceSnapshots(db);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.balance.state, 'known');
    assert.equal(valueOf(stored[0]!.balance), Number.MAX_SAFE_INTEGER);
    const raw = db.prepare('SELECT balance FROM balance_snapshots').get() as { balance: number };
    assert.equal(raw.balance, Number.MAX_SAFE_INTEGER);
  });
});
