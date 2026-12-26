import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { ApplicationRuntime } from '../src/application/runtime.ts';
import { SNAPSHOT_LANES } from '../src/application/snapshot.ts';
import { defaultDesktopSettings } from '../src/desktop/settings.ts';
import { startLocalWebServer } from '../src/web/server.ts';

test('local web API reads a real migrated ApplicationRuntime snapshot', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-web-runtime-'));
  const dbPath = path.join(directory, 'usage.db');
  const bundlePath = path.join(directory, 'app.js');
  writeFileSync(bundlePath, 'window.__AIUH_RUNTIME_TEST__ = true;\n', 'utf8');

  const config: AppConfig = {
    dataDir: directory,
    dbPath,
    offline: true,
    projectAliases: {},
    hermesEnabled: false,
    ccusageEnabled: false,
  };

  const runtime = new ApplicationRuntime({ config });
  runtime.open();
  const settings = defaultDesktopSettings({ offline: true });
  const server = await startLocalWebServer({
    port: 0,
    bundlePath,
    runtime,
    appInfo: () => ({
      name: 'AI Usage Hub',
      version: '0.1.0',
      rangeLabel: 'last 7 days',
      dataDir: directory,
      databasePath: dbPath,
      schemaVersion: 8,
    }),
    settings: {
      get: () => settings,
      update: async () => settings,
    },
    credentials: {
      statuses: () => [],
      open: async () => {
        throw new Error('not used');
      },
      clear: async () => {
        throw new Error('not used');
      },
    },
    openDataFolder: async () => undefined,
  });

  try {
    const parsed = new URL(server.url);
    const key = parsed.hash.slice(1);
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);

    const response = await fetch(parsed.origin + '/api/snapshot', {
      headers: { 'X-AIUH-Session-Key': key },
    });
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(snapshot).sort(),
      [...SNAPSHOT_LANES].sort(),
    );
    assert.ok(snapshot['localUsage']);
    assert.deepEqual(snapshot['providerUsage'], []);
    assert.deepEqual(snapshot['billing'], []);
    assert.ok(snapshot['providerState']);
    assert.ok(snapshot['collection']);
    assert.ok(snapshot['metadata']);
  } finally {
    await server.close();
    runtime.close();

    const db = new DatabaseSync(dbPath);
    try {
      const row = db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get() as { count: number };
      assert.equal(row.count, 8);
    } finally {
      db.close();
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
