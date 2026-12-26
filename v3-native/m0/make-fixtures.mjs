// Offline release-seed producer. The only writable location is a new output tree.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createExchangeRateService } from '../../src/desktop/exchange-rate-service.ts';
import { createModelPricingService } from '../../src/desktop/model-pricing-service.ts';
import { defaultDesktopSettings } from '../../src/desktop/settings.ts';
import { createUniversalSubscriptionLedger } from '../../src/desktop/subscription-ledger.ts';
import { known, notProvided } from '../../src/domain/availability.ts';
import { hashTelemetryFields } from '../../src/domain/ids.ts';
import { COLLECTOR_PRIORITY } from '../../src/domain/records.ts';
import { tokenCounts, withComputedTotal } from '../../src/domain/tokens.ts';
import { migrate } from '../../src/storage/db.ts';
import { ingestRecords } from '../../src/storage/ingest.ts';
import { ensurePerformanceTables, ingestPerformanceEvents } from '../../src/storage/perf-store.ts';
import { checkedPath } from '../hermes-stream-reader.mjs';
import { makePreviewSnapshot } from '../preview-snapshot.mjs';

const candidate = fileURLToPath(new URL('../../../', import.meta.url));
const range = { from: '2026-11-30', to: '2026-12-01' };
const generatedAt = '2026-12-01T12:00:00.000Z';
// Public synthetic redaction seed, not a secret or copied installation salt.
const salt = Buffer.alloc(32, 0x6d);

function outputPath(args) {
  if (args.length !== 1) throw Error('usage: make-fixtures.mjs <new absolute output directory>');
  const [arg] = args;
  if (!path.isAbsolute(arg) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(arg))) {
    throw Error('output must be an absolute local path');
  }
  const segments = (process.platform === 'win32' ? arg.slice(3) : arg.slice(1)).split(/[\\/]/);
  if (segments.some(s => !s || /[<>:"|?*\x00-\x1f]|[. ]$/.test(s) ||
    /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(s))) {
    throw Error('output contains an unsafe path component');
  }
  const out = path.resolve(arg);
  const relative = path.relative(candidate, out);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..' ||
    /^(?:source|toolchain)$/i.test(relative.split(path.sep)[0])) {
    throw Error('output must be inside the candidate, outside source and toolchain');
  }
  // Before creating anything, refuse junctions/symlinks on the parent path.
  checkedPath(path.dirname(out), 'directory');
  return out;
}

function seedUsage(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys=ON');
    migrate(db, undefined, () => generatedAt);
    ensurePerformanceTables(db);
    const days = [range.from, range.to];
    const models = ['Fixture Model A', 'Fixture Model B'];
    const sourceId = 'hermes-statedb';
    ingestRecords(db, days.map((periodKey, i) => {
      const record = {
        sourceId, collectorId: sourceId, collectorPriority: COLLECTOR_PRIORITY[sourceId],
        agent: 'hermes', provider: notProvided(), channel: notProvided(), model: known(models[i]),
        account: notProvided(), grain: 'daily', periodKey, sessionId: notProvided(), project: null,
        tokens: withComputedTotal(tokenCounts({ input: known(100 * (i + 1)), output: known(50),
          cacheRead: known(20), cacheWrite: known(0), reasoning: known(10) })),
        actualCost: null, estimatedCost: null, provenance: 'exact_local', confidence: 'high',
        timestamps: { recordedAt: generatedAt },
      };
      return { ...record, rawHash: hashTelemetryFields(record) };
    }));
    // The real ingest API uses its wall clock for this storage-only field.
    db.prepare('UPDATE usage_observations SET updated_at=?').run(generatedAt);
    ingestPerformanceEvents(db, days.map((periodKey, i) => ({
      sourceId: 'hermes-perf', agent: 'hermes', provider: null, account: null, projectId: null,
      sessionKey: `fixture-session-${i + 1}`, eventSeq: '1', model: models[i], reasoningEffort: null,
      periodKey, startedAt: `${periodKey}T06:00:00.000Z`, completedAt: `${periodKey}T06:00:03.000Z`,
      measurementKind: 'turn_completion', ttftMs: null, reasoningDurationMs: null, generationDurationMs: null,
      e2eLatencyMs: 3000, visibleOutputTokens: null, reasoningTokens: null, inputTokens: null, cacheReadTokens: null,
      contextUsedTokens: null, contextWindowTokens: null, compactedCount: null, apiCallCount: null,
      provenance: 'local_sqlite', confidence: 'high',
    })), generatedAt);
    db.exec('CREATE TABLE preview_range_meta(generated_at TEXT NOT NULL, salt TEXT NOT NULL)');
    db.prepare('INSERT INTO preview_range_meta VALUES (?,?)').run(generatedAt, salt.toString('hex'));
    db.exec('PRAGMA query_only=ON');
    return makePreviewSnapshot(db, range, new Date(generatedAt), salt);
  } finally {
    db.close();
  }
}

function writeJson(dir, name, value) {
  fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value)}\n`, { flag: 'wx' });
}

async function writeShell(shell, snapshot) {
  const settings = { ...defaultDesktopSettings({ offline: true }), refreshOnLaunch: false,
    runInBackground: false, minimizeToTray: false, privacyRedaction: true };
  // Reuse the shipped DTO producers without reading even an on-disk cache.
  const deny = async () => { throw Error('unexpected fixture service IO'); };
  const io = { readText: async () => undefined, readBytes: deny, writeBytes: deny,
    rename: deny, mkdir: deny, remove: deny };
  const opts = { dataDir: shell, io, offline: () => settings.offline, fetcher: deny };
  const pricing = createModelPricingService(opts);
  const fx = createExchangeRateService(opts);
  const ledger = createUniversalSubscriptionLedger({ dataDir: shell, io });
  await Promise.all([pricing.load(), fx.load(), ledger.load()]);
  for (const [name, value] of Object.entries({ snapshot, settings, pricing: pricing.snapshot(),
    fx: fx.snapshot(), ledger: ledger.state() })) writeJson(shell, `${name}.json`, value);
}

function writeStream(stream) {
  // Anchor once at generation time so the fixed one-second spacing stays
  // reproducible relative to a recent observed time rather than the data range.
  const anchor = Math.floor(Date.now() / 1000) * 1000;
  for (let i = 1; i <= 257; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    writeJson(stream, `${id}.json`, { version: 1, model: 'Fixture Model A',
      completed_at_ms: anchor - (258 - i) * 1000, request_ms: 3000, first_text_ms: 1000,
      output_span_ms: 1000, prompt_tokens: 100, output_tokens: 50, reasoning_tokens: 10,
      text_delivery_tps: 40, text_delta_count: 2 });
  }
}

async function main(args) {
  const out = outputPath(args);
  // Nonrecursive mkdir reserves the destination and refuses existing objects.
  fs.mkdirSync(out);
  try {
    const shell = path.join(out, 'shell');
    const telemetry = path.join(out, 'telemetry');
    const stream = path.join(telemetry, 'hermes-stream-local');
    fs.mkdirSync(shell);
    fs.mkdirSync(telemetry);
    fs.mkdirSync(stream);
    await writeShell(shell, seedUsage(path.join(out, 'usage.db')));
    writeStream(stream);
  } catch (error) {
    // This tree was created by this invocation; don't clean up a refused path.
    fs.rmSync(out, { recursive: true, force: true });
    throw error;
  }
  console.log(out);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`make-fixtures: ${error.message}`);
    process.exitCode = 1;
  }
}
