/**
 * Privacy invariants.
 *
 * These tests exist because the telemetry database must never contain prompt
 * text, model responses, source code, tool output or credentials. They fail
 * closed: any forbidden identifier appearing in the source tree or in a fixture
 * is a test failure, not a warning.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openDatabase } from '../src/storage/db.ts';
import { recordCollectRun } from '../src/storage/ingest.ts';
import { READABLE_SESSION_COLUMNS } from '../src/collectors/hermes/reader.ts';
import { sanitizeStderr } from '../src/collectors/ccusage/invoke.ts';
import { fixturesRoot, readFixture } from './helpers/fixtures.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Identifiers that must never appear in collector/storage source. */
const FORBIDDEN_CONTENT_TOKENS = [
  'system_prompt',
  'transcript',
  'chat_messages',
  'tool_calls',
  'message_content',
];

const FORBIDDEN_CREDENTIAL_TOKENS = [
  'authorization',
  'api_key',
  'apikey',
  'access_token',
  'refresh_token',
  'client_secret',
  'password',
  'cookie',
  'session_token',
];

const FORBIDDEN_SOURCE_TOKENS = [...FORBIDDEN_CONTENT_TOKENS, ...FORBIDDEN_CREDENTIAL_TOKENS];

const CREDENTIAL_MENTION_ALLOWLIST = new Set([
  path.join('src', 'collectors', 'ccusage', 'invoke.ts'),
  path.join('src', 'net', 'secrets.ts'),
  path.join('src', 'net', 'http.ts'),
  path.join('src', 'net', 'sanitize.ts'),
  path.join('src', 'collectors', 'bai', 'map.ts'),
  path.join('src', 'collectors', 'bai', 'client.ts'),
  // D4: the Settings page renders the allowlisted credential names as form row
  // identifiers and masks its inputs. It never receives or displays a value;
  // desktop-d4-privacy.test.ts proves the stronger property that a synthetic
  // secret value cannot reach settings, the vault file, SQLite or any DTO.
  path.join('src', 'desktop', 'renderer', 'pages', 'SettingsPage.tsx'),
  // D5: the signing validator and release-signing seam name the release
  // environment contract and transport the synthetic value only through the
  // controlled helper's stdin. Neither module persists or logs a value;
  // desktop-d5-signing.test.ts proves argv/log/error/file non-disclosure.
  path.join('src', 'desktop', 'signing.ts'),
  path.join('src', 'desktop', 'release-signing.ts'),
  // D5: the token is @electron/fuses' own fuse name (EnableCookieEncryption)
  // that the fuse-wire verification must key on, and the file is a verifier —
  // it holds no credential, session or cookie data of any kind.
  path.join('src', 'desktop', 'packaged-artifact.ts'),
]);

/** Column names that must never be read from the Hermes state database. */
const FORBIDDEN_HERMES_COLUMNS = ['system_prompt', 'title', 'messages', 'content', 'tool_calls', 'chat_id'];

const walk = (directory: string): string[] => {
  const entries: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) {
      entries.push(...walk(full));
    } else if (full.endsWith('.ts') || full.endsWith('.tsx') || full.endsWith('.json') || full.endsWith('.md')) {
      entries.push(full);
    }
  }
  return entries;
};

test('no source file stores a credential or content field', () => {
  const offenders: string[] = [];
  for (const file of walk(path.join(appRoot, 'src'))) {
    const relative = path.relative(appRoot, file);
    const text = readFileSync(file, 'utf8').toLowerCase();
    for (const token of FORBIDDEN_CONTENT_TOKENS) {
      if (text.includes(token)) offenders.push(`${relative} contains ${token}`);
    }
    if (CREDENTIAL_MENTION_ALLOWLIST.has(relative)) continue;
    for (const token of FORBIDDEN_CREDENTIAL_TOKENS) {
      if (text.includes(token)) offenders.push(`${relative} contains ${token}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the stderr sanitizer redacts credentials and content-bearing lines', () => {
  const text = readFileSync(path.join(appRoot, 'src', 'collectors', 'ccusage', 'invoke.ts'), 'utf8').toLowerCase();
  for (const token of ['authorization', 'password', 'api', 'token', 'secret']) {
    assert.ok(text.includes(token), `the sanitizer no longer covers ${token}`);
  }
});

test('the readable Hermes columns exclude every content-bearing column', () => {
  for (const forbidden of FORBIDDEN_HERMES_COLUMNS) {
    assert.equal(
      (READABLE_SESSION_COLUMNS as readonly string[]).includes(forbidden),
      false,
      `${forbidden} must not be readable`,
    );
  }
});

test('fixtures contain no prompt, credential or source-code payloads', () => {
  const offenders: string[] = [];
  for (const file of walk(fixturesRoot)) {
    const text = readFileSync(file, 'utf8').toLowerCase();
    for (const token of FORBIDDEN_SOURCE_TOKENS) {
      if (text.includes(token)) offenders.push(`${path.relative(fixturesRoot, file)} contains ${token}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the storage schema has no column able to hold content', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-privacy-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    const tables = handle.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as Array<{ name: string }>;
    const allColumns: string[] = [];
    for (const table of tables) {
      const columns = handle.db.prepare(`PRAGMA table_info(${table.name})`).all() as unknown as Array<{ name: string }>;
      allColumns.push(...columns.map((column) => column.name.toLowerCase()));
    }
    for (const forbidden of [...FORBIDDEN_SOURCE_TOKENS, ...FORBIDDEN_HERMES_COLUMNS]) {
      assert.equal(
        allColumns.some((column) => column.includes(forbidden)),
        false,
        `column matching ${forbidden} exists in the schema`,
      );
    }
    // Free-text escape hatches would defeat the guarantee above.
    assert.equal(
      allColumns.filter((column) => column === 'raw' || column === 'json' || column === 'payload').length,
      0,
    );
  } finally {
    handle.close();
  }
});

test('the diagnostic fixtures used by tests are synthetic', () => {
  const text = readFixture('ccusage/unified-daily.json');
  assert.match(text, /claude-opus-5-5/);
  assert.equal(text.includes('sk-'), false);
  assert.equal(/[A-Za-z0-9_-]{40,}/.test(text), false, 'no long opaque token-like strings in fixtures');
});

test('stderr sanitizer drops credential-shaped values even without a keyword', () => {
  const sanitized = sanitizeStderr('sk-ant-EXAMPLETOKEN123456789\nnormal diagnostic\nghp_EXAMPLETOKEN123456789');
  assert.equal(sanitized.includes('sk-ant-'), false);
  assert.equal(sanitized.includes('ghp_'), false);
  assert.match(sanitized, /normal diagnostic/);
});

const fakeStripeLive = ['sk', 'live', '51FakeTestKey000000000000'].join('_');
const fakeStripeTest = ['sk', 'test', '51FakeTestKey000000000000'].join('_');
const fakeSlackBot = ['xoxb', '000000000000', '000000000000', 'FAKESECRETTOKEN00'].join('-');
const fakeSlackUser = ['xoxp', '000000000000', 'FAKEUSERTOKEN0000'].join('-');

const SYNTHETIC_CREDENTIALS = [
  { name: 'aws', value: ['AKIA', '00000000FAKEKEY1'].join('') },
  { name: 'stripe-live', value: fakeStripeLive },
  { name: 'stripe-test', value: fakeStripeTest },
  { name: 'slack-bot', value: fakeSlackBot },
  { name: 'slack-user', value: fakeSlackUser },
  { name: 'google-api', value: ['AIza', 'SyFakeGoogleApiKey00000000000'].join('') },
  { name: 'npm', value: ['npm', '000000000000000000000000FAKETOKEN'].join('_') },
  { name: 'openai', value: ['sk', 'ant', 'EXAMPLETOKEN1234567890abcd'].join('-') },
  { name: 'github', value: ['ghp', 'EXAMPLETOKEN1234567890abcd'].join('_') },
] as const;

test('unlabeled credential-shaped strings are redacted without dropping surrounding diagnostics (P2-4)', () => {
  for (const credential of SYNTHETIC_CREDENTIALS) {
    const sanitized = sanitizeStderr(`collector failed for agent hermes ${credential.value} retry later`);
    assert.equal(
      sanitized.includes(credential.value),
      false,
      `${credential.name} must not survive sanitization`,
    );
    assert.match(sanitized, /collector failed for agent hermes/, `${credential.name} must keep surrounding diagnostic text`);
    assert.match(sanitized, /retry later/);
  }
});

test('redacted diagnostics do not persist unlabeled credential shapes (P2-4)', () => {
  const sampleSecrets = SYNTHETIC_CREDENTIALS.slice(0, 7).map((entry) => entry.value);
  const stderr = ['ccusage hermes daily failed', ...sampleSecrets].join('\n');
  const sanitized = sanitizeStderr(stderr);
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-privacy-diag-'));
  const handle = openDatabase({ file: path.join(directory, 'usage.db') });
  try {
    recordCollectRun(handle.db, {
      sourceId: 'ccusage',
      startedAt: '2026-09-27T00:00:00.000Z',
      finishedAt: '2026-09-27T00:00:01.000Z',
      status: 'partial',
      records: 0,
      diagnostics: [
        {
          level: 'error',
          code: 'ccusage_report_failed',
          message: `ccusage hermes daily exited with code 3: ${sanitized}`,
        },
      ],
    });
    const stored = handle.db.prepare('SELECT diagnostics FROM collect_runs').get() as { diagnostics: string };
    for (const secret of sampleSecrets) {
      assert.equal(stored.diagnostics.includes(secret), false, `${secret} must not be persisted in collect_runs.diagnostics`);
    }
    assert.match(stored.diagnostics, /ccusage hermes daily failed/);
  } finally {
    handle.close();
  }
});

test('B.AI provider-state implementation cannot persist credential, Authorization header, or raw bodies', async () => {
  const { BaiBalanceCollector } = await import('../src/collectors/bai/balance.ts');
  const { BaiQuotaCollector } = await import('../src/collectors/bai/quota.ts');
  const { BaiStateProbe } = await import('../src/collectors/bai/client.ts');
  const { BAI_CREDENTIAL_NAME, staticSecretLookup } = await import('../src/net/secrets.ts');
  const { ingestBalanceSnapshots, ingestQuotaSnapshots } = await import('../src/storage/provider-ingest.ts');
  const { SYNTHETIC_BAI_SECRET, RAW_BODY_MARKER, PROVIDER_ERROR_MARKER, RATE_LIMIT_BODY, personalBalancePayload } =
    await import('./helpers/bai.ts');

  const payload = { ...personalBalancePayload(1_250_000), raw_marker: RAW_BODY_MARKER };
  const http = async () => ({
    ok: true as const,
    status: 200,
    bodyText: JSON.stringify(payload),
    truncated: false,
    byteLength: 100,
  });
  const probe = new BaiStateProbe();
  const context = {
    httpRequest: http,
    lookupSecret: staticSecretLookup({ [BAI_CREDENTIAL_NAME]: SYNTHETIC_BAI_SECRET }),
  };
  const balance = await new BaiBalanceCollector(probe).collect(context);
  const quota = await new BaiQuotaCollector(probe).collect(context);

  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-privacy-bai-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    ingestBalanceSnapshots(handle.db, balance.data);
    ingestQuotaSnapshots(handle.db, quota.data);
    recordCollectRun(handle.db, {
      sourceId: 'bai-balance',
      startedAt: '2026-09-27T00:00:00.000Z',
      finishedAt: '2026-09-27T00:00:01.000Z',
      status: balance.status,
      records: balance.data.length,
      diagnostics: [...balance.diagnostics, ...quota.diagnostics],
    });
    const dump = readFileSync(file, 'utf8');
    for (const forbidden of [SYNTHETIC_BAI_SECRET, RAW_BODY_MARKER, PROVIDER_ERROR_MARKER, RATE_LIMIT_BODY, 'Bearer ']) {
      assert.equal(dump.includes(forbidden), false, `persisted ${forbidden}`);
    }
    assert.equal(dump.toLowerCase().includes('authorization:'), false);
  } finally {
    handle.close();
  }
});

test('xAI Management implementation cannot persist credential, Authorization header, raw bodies or billing PII', async () => {
  const { XaiBalanceCollector } = await import('../src/collectors/xai/balance.ts');
  const { XaiBillingCollector } = await import('../src/collectors/xai/billing.ts');
  const { XaiManagementClient, XAI_MANAGEMENT_VALIDATION_URL, xaiInvoicesUrl, xaiPrepaidBalanceUrl } = await import(
    '../src/collectors/xai/client.ts'
  );
  const { XAI_MANAGEMENT_CREDENTIAL_NAME, staticSecretLookup } = await import('../src/net/secrets.ts');
  const { ingestBalanceSnapshots } = await import('../src/storage/provider-ingest.ts');
  const { ingestBillingRecords } = await import('../src/storage/billing-ingest.ts');
  const { recordCollectRun } = await import('../src/storage/ingest.ts');
  const helpers = await import('./helpers/xai.ts');

  const validation = {
    ...helpers.teamScopedValidation(),
    redactedApiKey: helpers.SYNTHETIC_XAI_MANAGEMENT_SECRET,
    billingAddress: helpers.XAI_BILLING_ADDRESS_MARKER,
  };
  const prepaid = {
    ...helpers.prepaidBalancePayload('-1000'),
    raw_marker: helpers.XAI_RAW_BODY_MARKER,
  };
  const invoices = helpers.invoicesPayload([
    helpers.paidInvoice({
      invoicePdfAssetKeySuffix: helpers.XAI_INVOICE_PDF_MARKER,
      billingItemsCsvAssetKeySuffix: helpers.XAI_INVOICE_CSV_MARKER,
    }),
  ]);
  const http = async (request: { url: string }) => {
    let payload: unknown = validation;
    if (request.url === xaiPrepaidBalanceUrl(helpers.TEAM_A)) payload = prepaid;
    if (request.url === xaiInvoicesUrl(helpers.TEAM_A)) payload = invoices;
    if (request.url !== XAI_MANAGEMENT_VALIDATION_URL && request.url !== xaiPrepaidBalanceUrl(helpers.TEAM_A) && request.url !== xaiInvoicesUrl(helpers.TEAM_A)) {
      payload = validation;
    }
    return {
      ok: true as const,
      status: 200,
      bodyText: JSON.stringify(payload),
      truncated: false,
      byteLength: 100,
    };
  };
  const client = new XaiManagementClient();
  const context = {
    httpRequest: http,
    lookupSecret: staticSecretLookup({ [XAI_MANAGEMENT_CREDENTIAL_NAME]: helpers.SYNTHETIC_XAI_MANAGEMENT_SECRET }),
  };
  const balance = await new XaiBalanceCollector(client).collect(context);
  const billing = await new XaiBillingCollector(client).collect(context);
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-privacy-xai-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    ingestBalanceSnapshots(handle.db, balance.data);
    ingestBillingRecords(handle.db, billing.data);
    recordCollectRun(handle.db, {
      sourceId: 'xai-management-balance',
      startedAt: '2026-09-27T00:00:00.000Z',
      finishedAt: '2026-09-27T00:00:01.000Z',
      status: balance.status,
      records: balance.data.length,
      diagnostics: [...balance.diagnostics, ...billing.diagnostics],
    });
    const dump = readFileSync(file);
    const text = dump.toString('utf8');
    for (const forbidden of [
      helpers.SYNTHETIC_XAI_MANAGEMENT_SECRET,
      helpers.XAI_RAW_BODY_MARKER,
      helpers.XAI_PROVIDER_ERROR_MARKER,
      helpers.XAI_RATE_LIMIT_BODY,
      helpers.XAI_BILLING_ADDRESS_MARKER,
      helpers.XAI_TAX_NUMBER_MARKER,
      helpers.XAI_PAYMENT_MARKER,
      helpers.XAI_INVOICE_PDF_MARKER,
      helpers.XAI_INVOICE_CSV_MARKER,
      'Bearer ',
    ]) {
      assert.equal(text.includes(forbidden), false, `persisted ${forbidden}`);
    }
    assert.equal(text.toLowerCase().includes('authorization:'), false);
  } finally {
    handle.close();
  }
});

test('OpenAI/Anthropic cost-report implementation cannot persist credentials, headers, raw bodies, cursors or line-item PII', async () => {
  const { OpenAiCostsCollector, openAiCostsUrl } = await import('../src/collectors/openai/costs.ts');
  const { AnthropicCostReportCollector, anthropicCostReportUrl } = await import('../src/collectors/anthropic/cost-report.ts');
  const { OPENAI_ADMIN_CREDENTIAL_NAME, ANTHROPIC_ADMIN_CREDENTIAL_NAME, staticSecretLookup } = await import('../src/net/secrets.ts');
  const { ingestBillingRecords } = await import('../src/storage/billing-ingest.ts');
  const { recordCollectRun } = await import('../src/storage/ingest.ts');
  const openaiHelpers = await import('./helpers/openai.ts');
  const anthropicHelpers = await import('./helpers/anthropic.ts');

  const openaiSecret = openaiHelpers.SYNTHETIC_OPENAI_ADMIN_SECRET;
  const anthropicSecret = anthropicHelpers.SYNTHETIC_ANTHROPIC_ADMIN_SECRET;

  const openaiPageOne = {
    ...openaiHelpers.openAiCostsPayload([
      {
        ...openaiHelpers.openAiBucket(openaiHelpers.dayStart('2026-09-20'), 4.5),
        project_id: 'proj-do-not-store',
        user_id: 'user-do-not-store',
        api_key_id: 'oak-do-not-store',
        line_item: 'line-do-not-store',
      },
    ]),
    has_more: true,
    next_page: openaiHelpers.OPENAI_CURSOR_A,
    raw_marker: openaiHelpers.OPENAI_RAW_BODY_MARKER,
  };
  const openaiPageTwo = {
    ...openaiHelpers.openAiCostsPayload([openaiHelpers.openAiBucket(openaiHelpers.dayStart('2026-09-21'), 2.25)]),
    raw_marker: openaiHelpers.OPENAI_RAW_BODY_MARKER,
  };

  const anthropicPageOne = {
    ...anthropicHelpers.anthropicCostPayload([
      {
        ...anthropicHelpers.anthropicBucket('2026-09-20', '3.75'),
        workspace_id: 'ws-do-not-store',
        description: 'description-do-not-store',
        api_key_id: 'ak-do-not-store',
        model: 'model-do-not-store',
      },
    ]),
    has_more: true,
    next_page: anthropicHelpers.ANTHROPIC_CURSOR_A,
    raw_marker: anthropicHelpers.ANTHROPIC_RAW_BODY_MARKER,
  };
  const anthropicPageTwo = {
    ...anthropicHelpers.anthropicCostPayload([anthropicHelpers.anthropicBucket('2026-09-21', '1.5')]),
    raw_marker: anthropicHelpers.ANTHROPIC_RAW_BODY_MARKER,
  };

  const http = async (request: { url: string }) => {
    if (request.url.startsWith(openAiCostsUrl(0, 0).split('?')[0]!)) {
      return {
        ok: true as const,
        status: 200,
        bodyText: JSON.stringify(request.url.includes('page=') ? openaiPageTwo : openaiPageOne),
        truncated: false,
        byteLength: 100,
      };
    }
    if (request.url.startsWith(anthropicCostReportUrl('x', 'y').split('?')[0]!)) {
      return {
        ok: true as const,
        status: 200,
        bodyText: JSON.stringify(/(?:^|[?&])page=/.test(request.url) ? anthropicPageTwo : anthropicPageOne),
        truncated: false,
        byteLength: 100,
      };
    }
    throw new Error(`unexpected url ${request.url}`);
  };

  const openaiCollector = new OpenAiCostsCollector();
  const anthropicCollector = new AnthropicCostReportCollector();
  const context = {
    httpRequest: http,
    lookupSecret: staticSecretLookup({
      [OPENAI_ADMIN_CREDENTIAL_NAME]: openaiSecret,
      [ANTHROPIC_ADMIN_CREDENTIAL_NAME]: anthropicSecret,
    }),
  };
  const openai = await openaiCollector.collect(context);
  const anthropic = await anthropicCollector.collect(context);
  assert.equal(openai.status, 'ok');
  assert.equal(anthropic.status, 'ok');

  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-privacy-costreport-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    ingestBillingRecords(handle.db, openai.data);
    ingestBillingRecords(handle.db, anthropic.data);
    recordCollectRun(handle.db, {
      sourceId: 'openai-org-costs',
      startedAt: '2026-09-27T00:00:00.000Z',
      finishedAt: '2026-09-27T00:00:01.000Z',
      status: openai.status,
      records: openai.data.length,
      diagnostics: [...openai.diagnostics, ...anthropic.diagnostics],
    });
    const dump = readFileSync(file);
    const text = dump.toString('utf8');
    for (const forbidden of [
      openaiSecret,
      anthropicSecret,
      openaiHelpers.OPENAI_RAW_BODY_MARKER,
      openaiHelpers.OPENAI_RATE_LIMIT_BODY,
      openaiHelpers.OPENAI_CURSOR_A,
      openaiHelpers.OPENAI_CURSOR_B,
      anthropicHelpers.ANTHROPIC_RAW_BODY_MARKER,
      anthropicHelpers.ANTHROPIC_RATE_LIMIT_BODY,
      anthropicHelpers.ANTHROPIC_CURSOR_A,
      anthropicHelpers.ANTHROPIC_CURSOR_B,
      'proj-do-not-store',
      'user-do-not-store',
      'oak-do-not-store',
      'line-do-not-store',
      'ws-do-not-store',
      'description-do-not-store',
      'ak-do-not-store',
      'model-do-not-store',
      'Bearer ',
    ]) {
      assert.equal(text.includes(forbidden), false, `persisted ${forbidden}`);
    }
    assert.equal(text.toLowerCase().includes('authorization:'), false);
    assert.equal(text.toLowerCase().includes('x-api-key'), false);
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('provider organization usage cannot persist credentials, headers, raw bodies, cursors or forbidden identifiers including WAL/SHM', async () => {
  const { OpenAiUsageCollector, openAiUsageUrl } = await import('../src/collectors/openai/usage.ts');
  const { AnthropicUsageCollector, anthropicUsageUrl } = await import('../src/collectors/anthropic/usage.ts');
  const { OPENAI_ADMIN_CREDENTIAL_NAME, ANTHROPIC_ADMIN_CREDENTIAL_NAME, staticSecretLookup } = await import('../src/net/secrets.ts');
  const { ingestProviderUsageRecords } = await import('../src/storage/provider-usage-ingest.ts');
  const openaiHelpers = await import('./helpers/openai.ts');
  const anthropicHelpers = await import('./helpers/anthropic.ts');

  const openaiSecret = openaiHelpers.SYNTHETIC_OPENAI_ADMIN_SECRET;
  const anthropicSecret = anthropicHelpers.SYNTHETIC_ANTHROPIC_ADMIN_SECRET;

  const openaiPage = {
    ...openaiHelpers.openAiUsagePayload([
      {
        ...openaiHelpers.openAiUsageBucket(openaiHelpers.dayStart('2026-09-20'), [
          openaiHelpers.openAiUsageResult({
            model: 'gpt-4.1',
            serviceTier: 'default',
            inputUncached: 4,
            output: 2,
            extra: {
              project_id: 'proj-do-not-store',
              user_id: 'user-do-not-store',
              api_key_id: 'oak-do-not-store',
              batch: true,
            },
          }),
        ]),
      },
    ]),
    has_more: true,
    next_page: openaiHelpers.OPENAI_CURSOR_A,
    raw_marker: openaiHelpers.OPENAI_RAW_BODY_MARKER,
  };
  const openaiPageTwo = openaiHelpers.openAiUsagePayload([
    openaiHelpers.openAiUsageBucket(openaiHelpers.dayStart('2026-09-21'), [
      openaiHelpers.openAiUsageResult({ model: 'gpt-4.1', serviceTier: 'default', inputUncached: 1, output: 1 }),
    ]),
  ]);

  const anthropicPage = {
    ...anthropicHelpers.anthropicUsagePayload([
      {
        ...anthropicHelpers.anthropicUsageBucket('2026-09-20', [
          anthropicHelpers.anthropicUsageResult({
            model: 'claude-sonnet-4-5',
            serviceTier: 'priority',
            uncached: 3,
            extra: {
              workspace_id: 'ws-do-not-store',
              account_id: 'acct-do-not-store',
              api_key_id: 'ak-do-not-store',
              service_account_id: 'sa-do-not-store',
              inference_geo: 'us',
              context_window: '0-200k',
              speed: 'fast',
            },
          }),
        ]),
      },
    ]),
    has_more: true,
    next_page: anthropicHelpers.ANTHROPIC_CURSOR_A,
    raw_marker: anthropicHelpers.ANTHROPIC_RAW_BODY_MARKER,
  };
  const anthropicPageTwo = anthropicHelpers.anthropicUsagePayload([
    anthropicHelpers.anthropicUsageBucket('2026-09-21', [
      anthropicHelpers.anthropicUsageResult({ model: 'claude-sonnet-4-5', serviceTier: 'standard', uncached: 1 }),
    ]),
  ]);

  const http = async (request: { url: string }) => {
    if (request.url.startsWith(openAiUsageUrl(0, 0).split('?')[0]!)) {
      return {
        ok: true as const,
        status: 200,
        bodyText: JSON.stringify(/(?:^|[?&])page=/.test(request.url) ? openaiPageTwo : openaiPage),
        truncated: false,
        byteLength: 100,
      };
    }
    if (request.url.startsWith(anthropicUsageUrl('x', 'y').split('?')[0]!)) {
      return {
        ok: true as const,
        status: 200,
        bodyText: JSON.stringify(/(?:^|[?&])page=/.test(request.url) ? anthropicPageTwo : anthropicPage),
        truncated: false,
        byteLength: 100,
      };
    }
    throw new Error(`unexpected url ${request.url}`);
  };

  const context = {
    httpRequest: http,
    lookupSecret: staticSecretLookup({
      [OPENAI_ADMIN_CREDENTIAL_NAME]: openaiSecret,
      [ANTHROPIC_ADMIN_CREDENTIAL_NAME]: anthropicSecret,
    }),
  };
  const openai = await new OpenAiUsageCollector().collect(context);
  const anthropic = await new AnthropicUsageCollector().collect(context);
  assert.equal(openai.status, 'ok');
  assert.equal(anthropic.status, 'ok');

  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-privacy-provider-usage-'));
  const file = path.join(directory, 'usage.db');
  const handle = openDatabase({ file });
  try {
    ingestProviderUsageRecords(handle.db, openai.data);
    ingestProviderUsageRecords(handle.db, anthropic.data);
    recordCollectRun(handle.db, {
      sourceId: 'openai-org-usage',
      startedAt: '2026-09-27T00:00:00.000Z',
      finishedAt: '2026-09-27T00:00:01.000Z',
      status: openai.status,
      records: openai.data.length,
      diagnostics: [...openai.diagnostics, ...anthropic.diagnostics],
    });
    handle.db.exec('PRAGMA wal_checkpoint(FULL)');
    const dumps: Buffer[] = [];
    for (const name of readdirSync(directory)) {
      const full = path.join(directory, name);
      if (statSync(full).isFile()) dumps.push(readFileSync(full));
    }
    const text = Buffer.concat(dumps).toString('utf8');
    for (const forbidden of [
      openaiSecret,
      anthropicSecret,
      openaiHelpers.OPENAI_RAW_BODY_MARKER,
      openaiHelpers.OPENAI_RATE_LIMIT_BODY,
      openaiHelpers.OPENAI_CURSOR_A,
      openaiHelpers.OPENAI_CURSOR_B,
      anthropicHelpers.ANTHROPIC_RAW_BODY_MARKER,
      anthropicHelpers.ANTHROPIC_RATE_LIMIT_BODY,
      anthropicHelpers.ANTHROPIC_CURSOR_A,
      anthropicHelpers.ANTHROPIC_CURSOR_B,
      'proj-do-not-store',
      'user-do-not-store',
      'oak-do-not-store',
      'ws-do-not-store',
      'acct-do-not-store',
      'ak-do-not-store',
      'sa-do-not-store',
      'Bearer ',
    ]) {
      assert.equal(text.includes(forbidden), false, `persisted ${forbidden}`);
    }
    assert.equal(text.toLowerCase().includes('authorization:'), false);
    assert.equal(text.toLowerCase().includes('x-api-key'), false);
    assert.ok(text.includes('gpt-4.1'));
    assert.ok(text.includes('priority'));
  } finally {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
