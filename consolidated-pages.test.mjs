import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';
import {openGenerationStore} from './v3-native/generation-store.mjs';

test('eighteen thousand published rows stay inside page bounds', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aiuh-pages-'));
  const db = new DatabaseSync(path.join(dir, 'pages.db'));
  try {
    const rows = Array.from({length: 18000}, (_, i) => ({id: i, tokens: 10 + (i % 5)}));
    const dto = {
      localUsage: {observations: rows},
      providerUsage: {records: []},
      providerState: {quotas: []},
      billing: {records: []},
      collection: {runs: []},
      metadata: {generatedAt: '2026-12-06T12:00:00.000Z', range: {from: '2026-12-06', to: '2026-12-06'}},
    };
    const store = openGenerationStore(db);
    const began = performance.now();
    const head = store.publish(0, dto);
    const publishMs = performance.now() - began;
    const full = Buffer.byteLength(JSON.stringify(dto));
    let pageBytes = 0;
    const readBegan = performance.now();
    const section = head.sections.find(s => s.name === 'localUsage.observations');
    for (let i = 0; i < section.pageCount; i++) pageBytes += Buffer.byteLength(JSON.stringify(store.readPage(1, section.name, i)));
    const readMs = performance.now() - readBegan;
    assert.equal(section.count, 18000);
    assert.ok(section.pageCount > 1);
    const one = Buffer.byteLength(JSON.stringify(store.readPage(1, section.name, 0)));
    assert.ok(one < full);
    assert.ok(one <= 256 * 1024);
    console.log(JSON.stringify({records: 18000, pages: section.pageCount, publishMs: Math.round(publishMs), readMs: Math.round(readMs), fullBytes: full, pageBytes, onePageBytes: one}));
  } finally {
    db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
