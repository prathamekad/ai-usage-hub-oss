import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultDesktopSettings } from '../src/desktop/settings.ts';
import { startLocalWebServer } from '../src/web/server.ts';

const openFixture = async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-web-'));
  const bundlePath = path.join(dir, 'app.js');
  writeFileSync(bundlePath, 'window.__AIUH_WEB_TEST__ = true;\n', 'utf8');
  let settings = defaultDesktopSettings({ offline: true });
  let opened = 0;
  const credentialOpens: string[] = [];

  const server = await startLocalWebServer({
    port: 0,
    bundlePath,
    runtime: {
      getSnapshot: (query) => ({ query, lanes: 6 }),
      refreshNow: async () => ({ status: 'ok', finishedAt: '2026-10-02T00:00:00.000Z' }),
      getRefreshState: () => ({ status: 'idle' }),
    },
    appInfo: () => ({
      name: 'AI Usage Hub',
      version: '0.1.0',
      rangeLabel: 'last 7 days',
      dataDir: 'C:\\safe\\data',
      databasePath: 'C:\\safe\\data\\usage.db',
      schemaVersion: 8,
    }),
    settings: {
      get: () => settings,
      update: async (patch) => {
        settings = { ...settings, ...(patch as Partial<typeof settings>) };
        return settings;
      },
    },
    credentials: {
      statuses: () => [],
      open: async (name) => {
        credentialOpens.push(String(name));
      },
      clear: async (name) => ({
        name: name as never,
        configured: false,
        source: 'missing',
      }),
    },
    openDataFolder: async () => {
      opened += 1;
    },
  });
  const close = async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { server, close, opened: () => opened, credentialOpens };
};

const access = async (url: string) => {
  const parsed = new URL(url);
  const key = parsed.hash.slice(1);
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  const origin = parsed.origin;
  const response = await fetch(origin + '/');
  assert.equal(response.status, 200);
  return {
    origin,
    key,
    headers: { 'X-AIUH-Session-Key': key },
  };
};

test('local web root has strict local-only browser headers and keeps the key out of HTML', async () => {
  const fixture = await openFixture();
  try {
    const parsed = new URL(fixture.server.url);
    const response = await fetch(parsed.origin + '/');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy') ?? '', /connect-src 'self'/);
    assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    const body = await response.text();
    assert.match(body, /<script src="\/app\.js" defer><\/script>/);
    assert.equal(body.includes(parsed.hash.slice(1)), false);
  } finally {
    await fixture.close();
  }
});

test('web API rejects requests without the ephemeral local key', async () => {
  const fixture = await openFixture();
  try {
    const origin = new URL(fixture.server.url).origin;
    const response = await fetch(origin + '/api/app-info');
    assert.equal(response.status, 403);
  } finally {
    await fixture.close();
  }
});

test('web API returns app info with the ephemeral local key', async () => {
  const fixture = await openFixture();
  try {
    const local = await access(fixture.server.url);
    const response = await fetch(local.origin + '/api/app-info', { headers: local.headers });
    assert.equal(response.status, 200);
    const value = (await response.json()) as { name: string; schemaVersion: number };
    assert.equal(value.name, 'AI Usage Hub');
    assert.equal(value.schemaVersion, 8);
  } finally {
    await fixture.close();
  }
});
test('web API requires same-origin Origin for mutations', async () => {
  const fixture = await openFixture();
  try {
    const local = await access(fixture.server.url);
    const denied = await fetch(local.origin + '/api/refresh', {
      method: 'POST',
      headers: local.headers,
    });
    assert.equal(denied.status, 403);

    const allowed = await fetch(local.origin + '/api/refresh', {
      method: 'POST',
      headers: { ...local.headers, Origin: local.origin },
    });
    assert.equal(allowed.status, 200);
  } finally {
    await fixture.close();
  }
});

test('snapshot query validation is reused at the web boundary', async () => {
  const fixture = await openFixture();
  try {
    const local = await access(fixture.server.url);
    const response = await fetch(local.origin + '/api/snapshot?from=not-a-date', {
      headers: local.headers,
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid snapshot query' });
  } finally {
    await fixture.close();
  }
});
test('open-data-folder remains a fixed no-argument same-origin action', async () => {
  const fixture = await openFixture();
  try {
    const local = await access(fixture.server.url);
    const response = await fetch(local.origin + '/api/open-data-folder', {
      method: 'POST',
      headers: { ...local.headers, Origin: local.origin },
    });
    assert.equal(response.status, 204);
    assert.equal(fixture.opened(), 1);
  } finally {
    await fixture.close();
  }
});

test('browser bundle is served as same-origin script with no CORS grant', async () => {
  const fixture = await openFixture();
  try {
    const origin = new URL(fixture.server.url).origin;
    const response = await fetch(origin + '/app.js');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.match(await response.text(), /AIUH_WEB_TEST/);
  } finally {
    await fixture.close();
  }
});


test('browser can only request the isolated credential window and cannot submit credential material', async () => {
  const fixture = await openFixture();
  try {
    const local = await access(fixture.server.url);

    const denied = await fetch(local.origin + '/api/credentials/BAI_API_KEY/open', {
      method: 'POST',
      headers: local.headers,
    });
    assert.equal(denied.status, 403);

    const allowed = await fetch(local.origin + '/api/credentials/BAI_API_KEY/open', {
      method: 'POST',
      headers: { ...local.headers, Origin: local.origin },
    });
    assert.equal(allowed.status, 204);
    assert.deepEqual(fixture.credentialOpens, ['BAI_API_KEY']);

    const legacyTest = await fetch(local.origin + '/api/credentials/BAI_API_KEY/test', {
      method: 'POST',
      headers: { ...local.headers, Origin: local.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'synthetic-secret-must-have-no-route' }),
    });
    assert.equal(legacyTest.status, 404);

    const legacySave = await fetch(local.origin + '/api/credentials/BAI_API_KEY', {
      method: 'PUT',
      headers: { ...local.headers, Origin: local.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'synthetic-secret-must-have-no-route' }),
    });
    assert.equal(legacySave.status, 404);
  } finally {
    await fixture.close();
  }
});
