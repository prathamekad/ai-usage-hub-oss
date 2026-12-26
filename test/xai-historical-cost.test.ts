import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BoundedHttpRequest, BoundedHttpRequestFn, BoundedHttpResult, CollectorContext } from '../src/collectors/types.ts';
import { CollectorRegistry } from '../src/collectors/registry.ts';
import { XaiManagementClient, XAI_MANAGEMENT_VALIDATION_URL, xaiHistoricalUsageUrl, xaiInvoicesUrl, xaiPrepaidBalanceUrl } from '../src/collectors/xai/client.ts';
import { XaiBalanceCollector } from '../src/collectors/xai/balance.ts';
import { XaiBillingCollector } from '../src/collectors/xai/billing.ts';
import { XaiHistoricalCostCollector } from '../src/collectors/xai/historical-cost.ts';
import {
  buildXaiHistoricalUsageRequest,
  mapXaiHistoricalUsage,
  previousCompleteUtcDays,
  utcDayStartIso,
  utcNextMidnightIso,
  XAI_HISTORICAL_COST_CURRENCY,
  XAI_HISTORICAL_COST_SOURCE_ID,
  XAI_HISTORICAL_USAGE_DAYS,
} from '../src/collectors/xai/historical-map.ts';
import { XAI_BILLING_SOURCE_ID, XAI_CURRENCY_USD_CENT } from '../src/collectors/xai/map.ts';
import { unavailableQuotaCollector } from '../src/collectors/unavailable.ts';
import { XAI_MANAGEMENT_CREDENTIAL_NAME, staticSecretLookup } from '../src/net/secrets.ts';
import { valueOf } from '../src/domain/availability.ts';
import { billingNaturalKey, costReportRecordKey } from '../src/domain/records.ts';
import { openDatabase } from '../src/storage/db.ts';
import { ingestBillingRecords } from '../src/storage/billing-ingest.ts';
import { loadBillingRecords } from '../src/storage/billing-query.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../src/storage/schema.ts';
import { formatBillingLine, XAI_HISTORICAL_COST_SECTION } from '../src/cli/format-provider-state.ts';
import {
  SYNTHETIC_XAI_INFERENCE_SECRET,
  SYNTHETIC_XAI_MANAGEMENT_SECRET,
  TEAM_A,
  XAI_RAW_BODY_MARKER,
  XAI_USAGE_API_KEY_MARKER,
  XAI_USAGE_CLUSTER_MARKER,
  XAI_USAGE_DAYS,
  XAI_USAGE_DESCRIPTION_MARKER,
  XAI_USAGE_GROUP_LABEL_MARKER,
  XAI_USAGE_IP_MARKER,
  XAI_USAGE_TOKEN_TYPE_MARKER,
  XAI_USAGE_WINDOW_NOW,
  invoicesPayload,
  paidInvoice,
  prepaidBalancePayload,
  teamScopedValidation,
  xaiUsagePayload,
  xaiUsagePoint,
  xaiUsageSeries,
} from './helpers/xai.ts';

const recordingHttp = (
  handler: (request: BoundedHttpRequest) => BoundedHttpResult | Promise<BoundedHttpResult>,
): { http: BoundedHttpRequestFn; requests: BoundedHttpRequest[] } => {
  const requests: BoundedHttpRequest[] = [];
  const http: BoundedHttpRequestFn = async (request) => {
    requests.push(request);
    return handler(request);
  };
  return { http, requests };
};

const jsonOk = (payload: unknown, status = 200): BoundedHttpResult => ({
  ok: true,
  status,
  bodyText: JSON.stringify(payload),
  truncated: false,
  byteLength: JSON.stringify(payload).length,
});

const contextFor = (
  http: BoundedHttpRequestFn,
  secrets: Record<string, string> | null = { [XAI_MANAGEMENT_CREDENTIAL_NAME]: SYNTHETIC_XAI_MANAGEMENT_SECRET },
  extra: Partial<CollectorContext> = {},
): CollectorContext => ({
  httpRequest: http,
  lookupSecret: secrets === null ? staticSecretLookup({}) : staticSecretLookup(secrets),
  ...extra,
});

const clock = () => new Date(XAI_USAGE_WINDOW_NOW);

const collector = (client: XaiManagementClient = new XaiManagementClient()) =>
  new XaiHistoricalCostCollector(client, clock);

const routingHttp = (routes: {
  validation?: BoundedHttpResult;
  prepaid?: BoundedHttpResult;
  invoices?: BoundedHttpResult;
  usage?: BoundedHttpResult;
}): { http: BoundedHttpRequestFn; requests: BoundedHttpRequest[] } =>
  recordingHttp((request) => {
    if (request.url === XAI_MANAGEMENT_VALIDATION_URL) {
      return routes.validation ?? jsonOk(teamScopedValidation());
    }
    if (request.url === xaiPrepaidBalanceUrl(TEAM_A)) {
      return routes.prepaid ?? jsonOk(prepaidBalancePayload('-1000'));
    }
    if (request.url === xaiInvoicesUrl(TEAM_A)) {
      return routes.invoices ?? jsonOk(invoicesPayload());
    }
    if (request.url === xaiHistoricalUsageUrl(TEAM_A)) {
      return routes.usage ?? jsonOk(xaiUsagePayload());
    }
    return { ok: false, code: 'unexpected_url', message: 'unexpected provider URL' };
  });

const zeros = [0, 0, 0, 0, 0, 0, 0] as const;
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('seven complete UTC days exclude the current UTC day', () => {
  const days: readonly string[] = previousCompleteUtcDays(clock());
  assert.equal(days.length, XAI_HISTORICAL_USAGE_DAYS);
  assert.deepEqual(days, [...XAI_USAGE_DAYS]);
});

test('documented historical-usage request body is daily USD grouped by description', () => {
  const body = buildXaiHistoricalUsageRequest(XAI_USAGE_DAYS);
  assert.deepEqual(body, {
    analyticsRequest: {
      timeRange: {
        startTime: '2026-09-21 00:00:00',
        endTime: '2026-09-27 23:59:59',
        timezone: 'Etc/GMT',
      },
      timeUnit: 'TIME_UNIT_DAY',
      values: [{ name: 'usd', aggregation: 'AGGREGATION_SUM' }],
      groupBy: ['description'],
      filters: [],
    },
  });
});

test('missing management key, inference key, and offline mode make zero HTTP calls', async () => {
  const { http, requests } = routingHttp({});
  const missing = await collector().collect(contextFor(http, null));
  assert.equal(missing.status, 'unavailable');
  assert.equal(requests.length, 0);

  const inference = await collector().collect(contextFor(http, { XAI_API_KEY: SYNTHETIC_XAI_INFERENCE_SECRET }));
  assert.equal(inference.status, 'unavailable');
  assert.equal(requests.length, 0);

  const offline = await collector().collect(contextFor(http, undefined, { offline: true }));
  assert.equal(offline.status, 'unavailable');
  assert.ok(offline.diagnostics.some((entry) => entry.code === 'offline'));
  assert.equal(requests.length, 0);
});

test('collector POSTs the documented body to the team usage route', async () => {
  const { http, requests } = routingHttp({ usage: jsonOk(xaiUsagePayload([xaiUsageSeries('chat', zeros)])) });
  const result = await collector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  const post = requests.find((request) => request.method === 'POST');
  assert.ok(post);
  assert.equal(post?.url, xaiHistoricalUsageUrl(TEAM_A));
  assert.deepEqual(JSON.parse(post?.bodyText ?? 'null'), buildXaiHistoricalUsageRequest(XAI_USAGE_DAYS));
  assert.equal(JSON.stringify(result).includes(SYNTHETIC_XAI_MANAGEMENT_SECRET), false);
  assert.equal(JSON.stringify(result).includes(post?.bodyText ?? 'missing'), false);
});

test('shared management client validates once across balance, invoices, and historical usage', async () => {
  const { http, requests } = routingHttp({});
  const client = new XaiManagementClient();
  const ctx = contextFor(http);
  await new XaiBalanceCollector(client).collect(ctx);
  await new XaiBillingCollector(client).collect(ctx);
  await collector(client).collect(ctx);
  assert.equal(requests.filter((request) => request.url === XAI_MANAGEMENT_VALIDATION_URL).length, 1);
  assert.equal(requests.filter((request) => request.method === 'POST').length, 1);
});

test('multiple descriptions aggregate by day with exact decimal arithmetic', async () => {
  const payload = xaiUsagePayload([
    xaiUsageSeries('chat', [0.1, 0, 0, 0, 0, 0, 0]),
    xaiUsageSeries('image', [0.2, 1.5, 0, 0, 0, 0, 0]),
  ]);
  const { http } = routingHttp({ usage: jsonOk(payload) });
  const result = await collector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.length, 7);
  assert.equal(valueOf(result.data[0]!.amount), '0.3');
  assert.equal(valueOf(result.data[1]!.amount), '1.5');
  assert.equal(valueOf(result.data[0]!.currency), XAI_HISTORICAL_COST_CURRENCY);
  assert.notEqual(valueOf(result.data[0]!.currency), XAI_CURRENCY_USD_CENT);
  assert.equal(valueOf(result.data[0]!.account), TEAM_A);
  assert.equal(result.data[0]!.billingKind, 'cost_report');
  assert.equal(result.data[0]!.sourceId, XAI_HISTORICAL_COST_SOURCE_ID);
  assert.equal(result.data[0]!.invoiceId.state, 'not_applicable');
  assert.equal(result.data[0]!.invoiceStatus.state, 'not_applicable');
  assert.equal(result.data[0]!.provenance, 'provider_reported');
  assert.equal(result.data[0]!.confidence, 'high');
  assert.equal(valueOf(result.data[0]!.periodStart), utcDayStartIso('2026-09-21'));
  assert.equal(valueOf(result.data[0]!.periodEnd), utcNextMidnightIso('2026-09-21'));
  assert.equal(
    result.data[0]!.recordKey,
    costReportRecordKey(utcDayStartIso('2026-09-21'), utcNextMidnightIso('2026-09-21')),
  );
  const blob = JSON.stringify(result.data);
  assert.equal(blob.includes('chat'), false);
  assert.equal(blob.includes('image'), false);
});

test('known zero daily points remain known zero', async () => {
  const { http } = routingHttp({ usage: jsonOk(xaiUsagePayload([xaiUsageSeries('chat', zeros)])) });
  const result = await collector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(result.data.every((record) => valueOf(record.amount) === '0'), true);
});

test('signed provider values are preserved', async () => {
  const { http } = routingHttp({
    usage: jsonOk(xaiUsagePayload([xaiUsageSeries('chat', [-1.25, 0, 0, 0, 0, 0, 0])])),
  });
  const result = await collector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  assert.equal(valueOf(result.data[0]!.amount), '-1.25');
});

test('limitReached true is partial with zero records', async () => {
  const { http } = routingHttp({
    usage: jsonOk(xaiUsagePayload([xaiUsageSeries('chat', [9, 9, 9, 9, 9, 9, 9])], { limitReached: true })),
  });
  const result = await collector().collect(contextFor(http));
  assert.equal(result.status, 'partial');
  assert.equal(result.data.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'cardinality_limit_reached'));
});

test('empty complete timeSeries is empty and does not invent zero days', async () => {
  const { http } = routingHttp({ usage: jsonOk(xaiUsagePayload([])) });
  const result = await collector().collect(contextFor(http));
  assert.equal(result.status, 'empty');
  assert.equal(result.data.length, 0);
});

const failClosed = async (payload: unknown, code: string): Promise<void> => {
  const { http } = routingHttp({ usage: jsonOk(payload) });
  const result = await collector().collect(contextFor(http));
  assert.equal(result.status, 'error');
  assert.equal(result.data.length, 0);
  assert.ok(result.diagnostics.some((entry) => entry.code === code), code);
};

test('malformed numeric values fail closed with zero records', async () => {
  const withValues = (values: unknown) =>
    xaiUsagePayload([
      {
        group: ['chat'],
        groupLabels: ['chat'],
        dataPoints: XAI_USAGE_DAYS.map((day, index) => ({
          timestamp: `${day}T00:00:00Z`,
          values: index === 0 ? values : [0],
        })),
      },
    ]);
  await failClosed(withValues(['0.1']), 'malformed_values');
  await failClosed(withValues([Number.NaN]), 'malformed_values');
  await failClosed(withValues([Number.POSITIVE_INFINITY]), 'malformed_values');
  await failClosed(withValues([0.1, 0.2]), 'malformed_values');
  await failClosed(withValues([]), 'malformed_values');
});

test('duplicate groups or timestamps fail closed', async () => {
  await failClosed(
    xaiUsagePayload([xaiUsageSeries('chat', zeros), xaiUsageSeries('chat', [1, 1, 1, 1, 1, 1, 1])]),
    'duplicate_group',
  );
  const duplicateTs = xaiUsagePayload([
    {
      group: ['chat'],
      dataPoints: [
        xaiUsagePoint('2026-09-21', 1),
        xaiUsagePoint('2026-09-21', 2),
        ...XAI_USAGE_DAYS.slice(2).map((day) => xaiUsagePoint(day, 0)),
      ],
    },
  ]);
  await failClosed(duplicateTs, 'duplicate_timestamp');
});

test('missing or out-of-window days fail closed', async () => {
  const missingDay = xaiUsagePayload([
    {
      group: ['chat'],
      dataPoints: XAI_USAGE_DAYS.slice(1).map((day) => xaiUsagePoint(day, 0)),
    },
  ]);
  await failClosed(missingDay, 'incomplete_series');
  const outOfWindow = xaiUsagePayload([
    {
      group: ['chat'],
      dataPoints: ['2026-09-20', ...XAI_USAGE_DAYS.slice(1)].map((day) => xaiUsagePoint(day, 0)),
    },
  ]);
  await failClosed(outOfWindow, 'out_of_window');
});

test('xAI invoice and cost-report rows coexist without colliding', async () => {
  const { http } = routingHttp({
    usage: jsonOk(xaiUsagePayload([xaiUsageSeries('chat', [2, 0, 0, 0, 0, 0, 0])])),
  });
  const client = new XaiManagementClient();
  const invoices = await new XaiBillingCollector(client).collect(contextFor(http));
  const costs = await collector(client).collect(contextFor(http));
  assert.equal(invoices.status, 'ok');
  assert.equal(costs.status, 'ok');
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-xai-hist-coexist-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    ingestBillingRecords(handle.db, invoices.data);
    ingestBillingRecords(handle.db, costs.data);
    const stored = loadBillingRecords(handle.db);
    assert.equal(stored.filter((row) => row.billingKind === 'invoice').length, 1);
    assert.equal(stored.filter((row) => row.billingKind === 'cost_report').length, 7);
    const keys = new Set(stored.map((row) => billingNaturalKey(row)));
    assert.equal(keys.size, stored.length);
    const usageCount = handle.db.prepare('SELECT COUNT(*) AS n FROM usage_observations').get() as { n: number };
    const providerUsageCount = handle.db
      .prepare('SELECT COUNT(*) AS n FROM provider_usage_observations')
      .get() as { n: number };
    assert.equal(usageCount.n, 0);
    assert.equal(providerUsageCount.n, 0);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('identical recollection is unchanged and a corrected value updates the same row', async () => {
  const firstPayload = xaiUsagePayload([xaiUsageSeries('chat', [1.25, 0, 0, 0, 0, 0, 0])]);
  const { http } = routingHttp({ usage: jsonOk(firstPayload) });
  const first = await collector().collect(contextFor(http));
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-xai-hist-idem-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    const firstSummary = ingestBillingRecords(handle.db, first.data);
    assert.equal(firstSummary.inserted, 7);
    const secondSummary = ingestBillingRecords(handle.db, first.data);
    assert.equal(secondSummary.unchanged, 7);
    const corrected = await collector().collect(
      contextFor(routingHttp({ usage: jsonOk(xaiUsagePayload([xaiUsageSeries('chat', [2.5, 0, 0, 0, 0, 0, 0])])) }).http),
    );
    const updated = ingestBillingRecords(handle.db, corrected.data);
    assert.equal(updated.updated, 1);
    assert.equal(updated.unchanged, 6);
    const stored = loadBillingRecords(handle.db);
    assert.equal(stored.length, 7);
    const day = stored.find((row) => valueOf(row.periodStart) === utcDayStartIso('2026-09-21'));
    assert.equal(valueOf(day!.amount), '2.5');
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SQLite/WAL/SHM privacy coverage redacts descriptions, labels, credentials and raw bodies', async () => {
  const payload = xaiUsagePayload(
    [
      {
        ...xaiUsageSeries(XAI_USAGE_DESCRIPTION_MARKER, zeros),
        groupLabels: [XAI_USAGE_GROUP_LABEL_MARKER],
        apiKeyId: XAI_USAGE_API_KEY_MARKER,
        requestIp: XAI_USAGE_IP_MARKER,
        cluster: XAI_USAGE_CLUSTER_MARKER,
        tokenType: XAI_USAGE_TOKEN_TYPE_MARKER,
      },
    ],
    { raw: XAI_RAW_BODY_MARKER },
  );
  const { http } = routingHttp({ usage: jsonOk(payload) });
  const result = await collector().collect(contextFor(http));
  assert.equal(result.status, 'ok');
  const resultBlob = JSON.stringify(result);
  for (const marker of [
    SYNTHETIC_XAI_MANAGEMENT_SECRET,
    XAI_USAGE_DESCRIPTION_MARKER,
    XAI_USAGE_GROUP_LABEL_MARKER,
    XAI_USAGE_API_KEY_MARKER,
    XAI_USAGE_IP_MARKER,
    XAI_USAGE_CLUSTER_MARKER,
    XAI_USAGE_TOKEN_TYPE_MARKER,
    XAI_RAW_BODY_MARKER,
  ]) {
    assert.equal(resultBlob.includes(marker), false, marker);
  }

  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-xai-hist-privacy-'));
  const dbFile = path.join(directory, 'usage.db');
  const handle = openDatabase({ file: dbFile });
  try {
    ingestBillingRecords(handle.db, result.data);
    handle.db.exec('PRAGMA wal_checkpoint(FULL)');
    const files = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`];
    for (const file of files) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(file);
      } catch {
        continue;
      }
      const text = bytes.toString('utf8');
      for (const marker of [
        SYNTHETIC_XAI_MANAGEMENT_SECRET,
        XAI_USAGE_DESCRIPTION_MARKER,
        XAI_USAGE_GROUP_LABEL_MARKER,
        XAI_USAGE_API_KEY_MARKER,
        XAI_USAGE_IP_MARKER,
        XAI_USAGE_CLUSTER_MARKER,
        XAI_USAGE_TOKEN_TYPE_MARKER,
        XAI_RAW_BODY_MARKER,
      ]) {
        assert.equal(text.includes(marker), false, `${file} ${marker}`);
      }
    }
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('no schema migration and the collector stays in the billing lane', () => {
  assert.equal(SCHEMA_VERSION, 8);
  assert.equal(MIGRATIONS.length, 8);
  assert.deepEqual(
    MIGRATIONS.map((migration) => migration.version),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  const registry = new CollectorRegistry({ billing: [collector()] });
  assert.equal(registry.billing()[0]!.kind, 'billing');
  assert.equal(registry.billing()[0]!.id, XAI_HISTORICAL_COST_SOURCE_ID);
  assert.equal(registry.history().length, 0);
  assert.equal(registry.providerUsage().length, 0);
  assert.equal(registry.quota().length, 0);
  assert.equal(registry.balance().length, 0);
});

test('CLI keeps invoices and historical cost separate with no combined total', () => {
  const collectSrc = readFileSync(path.join(appRoot, 'src', 'cli', 'collect.ts'), 'utf8');
  const summarySrc = readFileSync(path.join(appRoot, 'src', 'cli', 'summary.ts'), 'utf8');
  const formatSrc = readFileSync(path.join(appRoot, 'src', 'cli', 'format-provider-state.ts'), 'utf8');
  assert.ok(collectSrc.includes('XAI_HISTORICAL_COST_SECTION'));
  assert.ok(summarySrc.includes('XAI_HISTORICAL_COST_SECTION'));
  assert.ok(formatSrc.includes(XAI_HISTORICAL_COST_SECTION));
  assert.equal(collectSrc.includes('invoice + cost'), false);
  assert.equal(summarySrc.includes('invoice + cost'), false);
  const line = formatBillingLine({
    sourceId: XAI_HISTORICAL_COST_SOURCE_ID,
    collectorId: XAI_HISTORICAL_COST_SOURCE_ID,
    provider: 'xAI',
    account: { state: 'known', value: TEAM_A },
    periodStart: { state: 'known', value: utcDayStartIso('2026-09-21') },
    periodEnd: { state: 'known', value: utcNextMidnightIso('2026-09-21') },
    amount: { state: 'known', value: '0.3' },
    currency: { state: 'known', value: 'USD' },
    billingKind: 'cost_report',
    recordKey: costReportRecordKey(utcDayStartIso('2026-09-21'), utcNextMidnightIso('2026-09-21')),
    invoiceId: { state: 'not_applicable' },
    invoiceStatus: { state: 'not_applicable' },
    provenance: 'provider_reported',
    confidence: 'high',
    observedAt: XAI_USAGE_WINDOW_NOW,
    rawHash: 'abc',
  });
  assert.ok(line.includes('cost report'));
  assert.equal(line.includes('invoice inv-'), false);
});

test('Grok consumer subscription remains a separate unavailable quota collector', async () => {
  const grok = unavailableQuotaCollector(
    'grok-subscription',
    'Grok consumer subscription usage is not available until a documented programmatic source is integrated.',
  );
  const result = await grok.collect({});
  assert.equal(result.status, 'unavailable');
  assert.notEqual(grok.id, XAI_HISTORICAL_COST_SOURCE_ID);
  assert.notEqual(grok.id, XAI_BILLING_SOURCE_ID);
});

test('mapper fail-closed cases do not emit records', () => {
  const mapped = mapXaiHistoricalUsage({ timeSeries: 'nope', limitReached: false }, {
    teamId: TEAM_A,
    requestedDays: XAI_USAGE_DAYS,
    observedAt: XAI_USAGE_WINDOW_NOW,
  });
  assert.equal(mapped.status, 'error');
  assert.equal('records' in mapped, false);
});
