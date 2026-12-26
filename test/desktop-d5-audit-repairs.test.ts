import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPackage, getRawHeader } from '@electron/asar';
import {
  EXPECTED_ASAR_INTEGRITY_FILE,
  verifyAsarIntegrityPayload,
} from '../src/desktop/packaged-artifact.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const withTempDir = async <T>(run: (directory: string) => Promise<T>): Promise<T> => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aiuh-d5-audit-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
};

const payloadFor = (asarPath: string, overrides: Record<string, unknown> = {}): Buffer => {
  const { headerString } = getRawHeader(asarPath);
  return Buffer.from(
    JSON.stringify([
      {
        file: EXPECTED_ASAR_INTEGRITY_FILE,
        alg: 'SHA256',
        value: createHash('sha256').update(headerString).digest('hex'),
        ...overrides,
      },
    ]),
    'utf8',
  );
};

test('Squirrel uses a deterministic local-only nuspec template with no remote icon metadata', async () => {
  const forge = await readFile(path.join(appRoot, 'forge.config.ts'), 'utf8');
  const template = await readFile(path.join(appRoot, 'assets', 'squirrel.nuspectemplate'), 'utf8');
  assert.match(forge, /nuspecTemplate:\s*squirrelNuspecTemplate/);
  assert.equal(/<iconUrl\b/i.test(template), false);
  assert.equal(/raw\.githubusercontent\.com/i.test(template), false);
  assert.equal(/electron\.ico/i.test(template), false);
  const withoutSchemaNamespace = template.replace('http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd', '');
  assert.equal(/https?:\/\//i.test(withoutSchemaNamespace), false);
  assert.match(forge, /setupIcon:\s*iconOption/);
  assert.match(forge, /icon:\s*iconOption/);
});

test('ASAR integrity payload validates Electron Packager exact header-hash structure', async () => {
  await withTempDir(async (directory) => {
    const source = path.join(directory, 'source');
    const asar = path.join(directory, 'app.asar');
    await mkdir(source);
    await writeFile(path.join(source, 'package.json'), '{"name":"synthetic"}\n', 'utf8');
    await createPackage(source, asar);

    assert.deepEqual(verifyAsarIntegrityPayload({ asarPath: asar, payload: payloadFor(asar) }), []);
    assert.deepEqual(EXPECTED_ASAR_INTEGRITY_FILE, 'resources\\app.asar');
  });
});

test('ASAR integrity rejects missing/malformed resources and every unsupported field', async () => {
  await withTempDir(async (directory) => {
    const source = path.join(directory, 'source');
    const asar = path.join(directory, 'app.asar');
    await mkdir(source);
    await writeFile(path.join(source, 'package.json'), '{"name":"synthetic"}\n', 'utf8');
    await createPackage(source, asar);

    const cases: Array<[string, Buffer | undefined]> = [
      ['missing resource', undefined],
      ['malformed JSON', Buffer.from('{not-json', 'utf8')],
      ['wrong algorithm', payloadFor(asar, { alg: 'SHA512' })],
      ['wrong filename', payloadFor(asar, { file: 'app.asar' })],
      ['invalid digest encoding', payloadFor(asar, { value: 'xyz' })],
      ['invalid digest length', payloadFor(asar, { value: 'ab'.repeat(31) })],
      ['correct-shaped wrong digest', payloadFor(asar, { value: '0'.repeat(64) })],
      ['extra unsupported field', payloadFor(asar, { unsupported: true })],
    ];
    for (const [name, payload] of cases) {
      assert.equal(verifyAsarIntegrityPayload({ asarPath: asar, payload }).length > 0, true, name);
    }
  });
});

test('ASAR header mutation fails while an old resource remains unchanged', async () => {
  await withTempDir(async (directory) => {
    const sourceA = path.join(directory, 'source-a');
    const sourceB = path.join(directory, 'source-b');
    const asarA = path.join(directory, 'a.asar');
    const asarB = path.join(directory, 'b.asar');
    await mkdir(sourceA);
    await mkdir(sourceB);
    await writeFile(path.join(sourceA, 'package.json'), '{"name":"first"}\n', 'utf8');
    await writeFile(path.join(sourceB, 'package.json'), '{"name":"second","changed":true}\n', 'utf8');
    await createPackage(sourceA, asarA);
    await createPackage(sourceB, asarB);

    const stalePayload = payloadFor(asarA);
    assert.deepEqual(verifyAsarIntegrityPayload({ asarPath: asarA, payload: stalePayload }), []);
    assert.equal(
      verifyAsarIntegrityPayload({ asarPath: asarB, payload: stalePayload }).some((failure) => failure.includes('digest')),
      true,
    );
  });
});

test('verify:package wires the complete ASAR integrity gate into its non-zero failure path', async () => {
  const verifier = await readFile(path.join(appRoot, 'scripts', 'verify-package.mjs'), 'utf8');
  assert.match(verifier, /verifyAsarIntegrityResource\(/);
  assert.match(verifier, /failures\.push\(\.\.\.integrityFailures\)/);
  assert.match(verifier, /if \(failures\.length > 0\)[\s\S]*process\.exit\(1\)/);
});
