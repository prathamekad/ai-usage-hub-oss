import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file: string): Promise<string> => readFile(path.join(root, file), 'utf8');
const readJson = async (file: string) => JSON.parse(await read(file));

const PUBLIC_DOCS = [
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CHANGELOG.md',
  'LICENSE',
  'AGENTS.md',
  'docs/LIVE-MODE.md',
  'docs/RELEASE.md',
];
const WORKFLOWS = ['.github/workflows/ci.yml', '.github/workflows/release.yml'];
const TAURI_DIR = 'v3-native/src-tauri';

/** JSON Merge Patch (RFC 7396), which `tauri --config` applies to the base file. */
const mergePatch = (base: unknown, patch: unknown): any => {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return patch;
  const result: Record<string, unknown> = { ...(base as Record<string, unknown> | undefined) };
  for (const [key, value] of Object.entries(patch)) result[key] = mergePatch(result[key], value);
  return result;
};

/** The script text of every `run:` step, so expression injection can be checked. */
const runScripts = (workflow: string): string[] => {
  const lines = workflow.split(/\r?\n/);
  return lines.flatMap((line, index) => {
    const match = /^(\s*(?:- )?)run:\s*(.*)$/.exec(line);
    if (match === null) return [];
    const [, prefix = '', inline = ''] = match;
    if (inline !== '|') return [inline];
    const end = lines.findIndex((next, i) => i > index && next.trim() !== '' && next.search(/\S/) <= prefix.length);
    return [lines.slice(index + 1, end === -1 ? undefined : end).join('\n')];
  });
};

test('public metadata files exist and the README documents the CLI', async () => {
  for (const file of PUBLIC_DOCS) assert.ok((await read(file)).trim().length > 0, file);
  assert.match(await read('LICENSE'), /^MIT License/);
  const readme = await read('README.md');
  for (const command of ['collect', 'summary', 'web', 'doctor']) {
    assert.match(readme, new RegExp(`ai-usage-hub ${command}`), command);
  }
});

test('package.json describes a public package with a runnable bin', async () => {
  const manifest = await readJson('package.json');
  assert.equal(manifest.private, false);
  assert.equal(manifest.license, 'MIT');
  assert.ok(manifest.keywords.length > 0);
  assert.equal(typeof manifest.scripts.doctor, 'string');
  assert.equal(typeof manifest.scripts['oss:check'], 'string');

  const bin = manifest.bin['ai-usage-hub'];
  assert.match(await read(bin), /^#!\/usr\/bin\/env node\n/);
  assert.ok(manifest.files.some((entry: string) => bin.startsWith(`./${entry}`)), 'bin must be packed');
});

test('the Tauri overlay changes branding and bundling only', async () => {
  const base = await readJson(`${TAURI_DIR}/tauri.conf.json`);
  const overlaySource = await read(`${TAURI_DIR}/tauri.oss.conf.json`);
  const merged = mergePatch(base, JSON.parse(overlaySource));

  assert.doesNotMatch(overlaySource, /fixture|synthetic|\bM0\b/i);
  assert.equal(merged.productName, 'AI Usage Hub');
  assert.equal(merged.identifier, 'dev.aiusagehub.desktop');
  assert.equal(merged.version, (await readJson('package.json')).version);
  assert.equal(merged.bundle.active, true);
  assert.equal(merged.bundle.targets, 'all');
  for (const icon of merged.bundle.icon) assert.ok(existsSync(path.join(root, TAURI_DIR, icon)), icon);

  // A merge patch replaces arrays, so the overlay restates each window and must not drift.
  const untitled = (windows: Array<Record<string, unknown>>) => windows.map(({ title: _title, ...rest }) => rest);
  assert.deepEqual(untitled(merged.app.windows), untitled(base.app.windows));
  assert.deepEqual(
    merged.app.windows.map((window: { title: string }) => window.title),
    ['AI Usage Hub', 'AI Usage Hub | Live Monitor'],
  );
  assert.deepEqual(merged.app.security, base.app.security);
  assert.deepEqual(merged.build, base.build);
});

test('CI runs every gate on the three operating systems', async () => {
  const ci = await read('.github/workflows/ci.yml');
  assert.match(ci, /os: \[ubuntu-latest, macos-latest, windows-latest\]/);
  assert.match(ci, /node-version: 24\b/);
  assert.match(ci, /ELECTRON_SKIP_BINARY_DOWNLOAD: '1'/);
  assert.deepEqual(runScripts(ci), ['npm ci', 'npm run typecheck', 'npm test', 'npm run web:build']);
});

test('releases are tag-only, gated on CI and checksummed', async () => {
  const release = await read('.github/workflows/release.yml');
  assert.match(release, /tags: \['v\*'\]/);
  assert.match(release, /uses: \.\/\.github\/workflows\/ci\.yml/);
  assert.match(release, /needs: validate/);
  assert.match(release, /sha256sum .*> SHA256SUMS\.txt/);
});

test('workflows pin actions and never expand expressions inside scripts', async () => {
  for (const file of WORKFLOWS) {
    const workflow = await read(file);
    assert.match(workflow, /^permissions:\n  contents: read$/m, file);
    for (const [, action = ''] of workflow.matchAll(/uses:\s*(\S+)/g)) {
      if (!action.startsWith('./')) assert.match(action, /@[0-9a-f]{40}$/, `${file}: ${action}`);
    }
    const scripts = runScripts(workflow);
    assert.ok(scripts.length > 0, file);
    for (const script of scripts) assert.equal(script.includes('${{'), false, `${file}: ${script}`);
  }
});

test('public docs, CLI and packaging files leak no personal paths, emails or secrets', async () => {
  const cli = (await readdir(path.join(root, 'src/cli'))).map((name) => `src/cli/${name}`);
  const files = [...PUBLIC_DOCS, ...WORKFLOWS, ...cli, 'package.json', `${TAURI_DIR}/tauri.oss.conf.json`];
  const forbidden: Array<[string, RegExp]> = [
    ['Windows user profile path', /[A-Za-z]:[\\/]+Users[\\/]/i],
    ['Unix home path', /(?<![\w.~-])\/(?:Users|home)\/\w/],
    ['local workspace path', /[A-Za-z]:[\\/]+Projects[\\/]/i],
    ['internal workspace name', /AI-Usage-Hub-M0/i],
    ['email address', /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/i],
    ['secret', /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16})|PRIVATE KEY-----/],
  ];
  for (const file of files) {
    const text = await read(file);
    for (const [label, pattern] of forbidden) assert.doesNotMatch(text, pattern, `${label} in ${file}`);
  }
});
