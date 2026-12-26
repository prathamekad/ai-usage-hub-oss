import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  findFiles,
  forEachJsonLine,
  hasTable,
  localEnvironment,
  readBoundedText,
  readJsonFile,
  tableColumns,
  userConfigRoot,
  withReadOnlySqlite,
  xdgDataHome,
} from '../../src/collectors/local-fs.ts';

const withTempDir = async (run: (directory: string) => void | Promise<void>): Promise<void> => {
  const directory = mkdtempSync(path.join(tmpdir(), 'aiuh-local-fs-'));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test('an injected home ignores the process environment unless an environment is injected', () => {
  const home = path.join(tmpdir(), 'synthetic-home');
  const local = localEnvironment({ home }, { platform: 'win32' });
  assert.deepEqual(local.env, {});
  assert.equal(userConfigRoot(local), path.join(home, 'AppData', 'Roaming'));
  assert.equal(userConfigRoot({ ...local, platform: 'darwin' }), path.join(home, 'Library', 'Application Support'));
  assert.equal(userConfigRoot({ ...local, platform: 'linux' }), path.join(home, '.config'));
  const injected = localEnvironment({ home }, { platform: 'linux', env: { XDG_DATA_HOME: path.join(home, 'xdg') } });
  assert.equal(xdgDataHome(injected), path.join(home, 'xdg'));
});

test('findFiles is sorted, capped and skips credential-like file names', async () => {
  await withTempDir((directory) => {
    mkdirSync(path.join(directory, 'nested', 'deeper'), { recursive: true });
    for (const name of ['b.jsonl', 'a.jsonl', 'auth.jsonl', 'oauth-token.jsonl', 'notes.txt']) {
      writeFileSync(path.join(directory, name), '{}\n');
    }
    writeFileSync(path.join(directory, 'nested', 'deeper', 'c.jsonl'), '{}\n');
    const all = findFiles(directory, { include: (name) => name.endsWith('.jsonl') });
    assert.deepEqual(all.files.map((file) => path.relative(directory, file)), [
      'a.jsonl',
      'b.jsonl',
      path.join('nested', 'deeper', 'c.jsonl'),
    ]);
    assert.equal(all.truncated, false);
    const capped = findFiles(directory, { include: (name) => name.endsWith('.jsonl'), maxFiles: 2 });
    assert.equal(capped.files.length, 2);
    assert.equal(capped.truncated, true);
    const shallow = findFiles(directory, { include: (name) => name.endsWith('.jsonl'), maxDepth: 1 });
    assert.equal(shallow.files.length, 2);
  });
});

test('findFiles never follows a symbolic link out of the root', async (t) => {
  await withTempDir((directory) => {
    const outside = path.join(directory, 'outside');
    const root = path.join(directory, 'root');
    mkdirSync(outside);
    mkdirSync(root);
    writeFileSync(path.join(outside, 'escaped.jsonl'), '{}\n');
    try {
      symlinkSync(outside, path.join(root, 'link'), 'junction');
    } catch {
      t.skip('symbolic links are not permitted on this host');
      return;
    }
    assert.deepEqual(findFiles(root, { include: () => true }).files, []);
  });
});

test('bounded reads reject oversized and malformed files without throwing', async () => {
  await withTempDir((directory) => {
    const big = path.join(directory, 'big.json');
    writeFileSync(big, JSON.stringify({ padding: 'x'.repeat(2048) }));
    assert.deepEqual(readBoundedText(big, 1024), { ok: false, reason: 'too_large' });
    assert.equal(readJsonFile(big).ok, true);
    const broken = path.join(directory, 'broken.json');
    writeFileSync(broken, '{"open":');
    assert.deepEqual(readJsonFile(broken), { ok: false, reason: 'malformed' });
    assert.deepEqual(readJsonFile(path.join(directory, 'missing.json')), { ok: false, reason: 'missing' });
  });
});

test('forEachJsonLine streams lines, counts malformed and oversized lines, and honours the prefilter', async () => {
  await withTempDir(async (directory) => {
    const file = path.join(directory, 'log.jsonl');
    const lines = [
      JSON.stringify({ usage: 1 }),
      '{"usage": broken',
      JSON.stringify({ usage: 'x'.repeat(5000) }),
      JSON.stringify({ other: true }),
      '',
      JSON.stringify({ usage: 2 }),
    ];
    writeFileSync(file, `${lines.join('\r\n')}\r\n${JSON.stringify({ usage: 3 })}`);
    const values: unknown[] = [];
    const result = await forEachJsonLine(file, (value) => values.push(value), {
      maxLineBytes: 1024,
      mustContain: '"usage"',
    });
    assert.deepEqual(values, [{ usage: 1 }, { usage: 2 }, { usage: 3 }]);
    assert.deepEqual(result, { ok: true, value: { lines: 5, malformed: 1, oversized: 1, truncated: false } });
  });
});

test('forEachJsonLine stops at the byte cap and reports truncation', async () => {
  await withTempDir(async (directory) => {
    const file = path.join(directory, 'log.jsonl');
    writeFileSync(file, Array.from({ length: 20_000 }, (_, index) => JSON.stringify({ index })).join('\n'));
    let count = 0;
    const result = await forEachJsonLine(file, () => (count += 1), { maxBytes: 64 * 1024 });
    assert.equal(result.ok && result.value.truncated, true);
    assert.ok(count < 20_000);
  });
});

test('read-only SQLite rejects writes, hides credential tables and reports corrupt files', async () => {
  await withTempDir((directory) => {
    const file = path.join(directory, 'state.db');
    const writer = new DatabaseSync(file);
    writer.exec('CREATE TABLE usage (id TEXT, tokens INTEGER); CREATE TABLE auth_kv (key TEXT, value TEXT);');
    writer.close();

    const read = withReadOnlySqlite(file, (db) => ({
      usage: [...tableColumns(db, 'usage')],
      authVisible: hasTable(db, 'auth_kv'),
      authColumns: tableColumns(db, 'auth_kv').size,
      injectionVisible: hasTable(db, 'usage"; DROP TABLE usage; --'),
    }));
    assert.deepEqual(read, { ok: true, value: { usage: ['id', 'tokens'], authVisible: false, authColumns: 0, injectionVisible: false } });

    const write = withReadOnlySqlite(file, (db) => db.exec("INSERT INTO usage VALUES ('x', 1)"));
    assert.equal(write.ok, false);

    const corrupt = path.join(directory, 'corrupt.db');
    writeFileSync(corrupt, 'not a database at all, just text padding '.repeat(200));
    assert.deepEqual(withReadOnlySqlite(corrupt, (db) => tableColumns(db, 'usage')), { ok: false, reason: 'corrupt' });
  });
});
