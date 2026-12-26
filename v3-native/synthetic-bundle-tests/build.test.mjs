import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const builder = path.join(repo, 'v3-native', 'build-synthetic-worker.mjs');
const base = process.env.SYNTHETIC_BUNDLE_TEST_ROOT;
assert.ok(base && path.isAbsolute(base), 'set SYNTHETIC_BUNDLE_TEST_ROOT to a dedicated absolute path outside the candidate');
const env = {SystemRoot: process.env.SystemRoot};
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const run = (args, cwd = base) => spawnSync(process.execPath, args, {cwd, env, encoding: 'utf8', timeout: 60_000});
const success = result => assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? result.stdout);

mkdirSync(base, {recursive: true});
const runRoot = mkdtempSync(path.join(base, 'run-'));
const out = path.join(runRoot, 'bundle');
const entry = path.join(out, 'synthetic-worker.mjs');
const inventory = path.join(out, 'source-graph.json');
const build = dir => run([builder, dir]);

// Keep the evidence and SQLite fixtures under the unique run directory.
test('the offline ESM library is reproducible and runs a new fixture under worker permissions', () => {
  success(build(out));
  assert.deepEqual(readdirSync(out).sort(), ['source-graph.json', 'synthetic-worker.mjs']);
  const graph = JSON.parse(readFileSync(inventory, 'utf8'));
  assert.equal(graph.output.file, 'synthetic-worker.mjs');
  assert.equal(graph.output.sha256, digest(entry));
  assert.equal(graph.node, process.version);
  const names = graph.sources.map(({file}) => file);
  assert.deepEqual(names, [...new Set(names)].sort());
  assert.ok(names.includes('v3-native/synthetic-pipeline.mjs'));
  assert.ok(names.includes('v3-native/generation-store.mjs'));
  assert.ok(names.includes('src/storage/schema.ts'));
  for (const {file, sha256} of graph.sources) assert.equal(sha256, digest(path.join(repo, file)), file);
  assert.ok(graph.builtins.includes('node:sqlite'));
  assert.ok(graph.builtins.every(name => name.startsWith('node:')));
  const repeat = path.join(runRoot, 'repeat');
  success(build(repeat));
  assert.equal(digest(path.join(repeat, path.basename(entry))), graph.output.sha256);
  assert.equal(digest(path.join(repeat, path.basename(inventory))), digest(inventory));

  const fixture = path.join(runRoot, 'synthetic-home');
  const sentinel = path.join(runRoot, 'outside.txt');
  mkdirSync(fixture);
  writeFileSync(sentinel, 'outside fixture');
  const probe = path.join(runRoot, 'probe.mjs');
  writeFileSync(probe, `
    import assert from 'node:assert/strict';
    import {readFileSync, writeFileSync} from 'node:fs';
    import path from 'node:path';
    const [home, sentinel, bundle] = process.argv.slice(2);
    // Windows restores some profile variables on process start; remove them before loading the app.
    for (const key of Object.keys(process.env)) if (key.toLowerCase() !== 'systemroot') delete process.env[key];
    const api = await import('./bundle/synthetic-worker.mjs');
    assert.deepEqual(Object.keys(api).sort(), [
      'AUTH_MARKER', 'INTERVALS', 'SETTINGS_FILE', 'assertAuthorizedHome', 'createPipeline',
      'plantHermesSessions', 'readSettings', 'writeSettings',
    ]);
    assert.deepEqual(Object.keys(process.env).map(key => key.toLowerCase()).sort(), ['systemroot']);
    for (const scope of ['net', 'child', 'worker', 'ffi', 'inspector']) assert.equal(process.permission.has(scope), false, scope);
    assert.throws(() => readFileSync(sentinel), {code:'ERR_ACCESS_DENIED'});
    assert.throws(() => writeFileSync(bundle, 'must not write'), {code:'ERR_ACCESS_DENIED'});
    assert.throws(() => api.assertAuthorizedHome(home), /not authorized/);
    writeFileSync(path.join(home, api.AUTH_MARKER), JSON.stringify({version:1, purpose:'authorized-synthetic-home'}));
    api.plantHermesSessions(home, [{id:'bundle-fixture-only', started_at:Date.parse('2026-12-05T18:30:00Z') / 1000, input:11, output:5}]);
    const pipeline = api.createPipeline(home, {now:() => new Date('2026-12-06T12:00:00Z')});
    const result = await pipeline.request();
    assert.equal(result.status, 'published');
    assert.equal(result.generation, 1);
    assert.deepEqual(pipeline.authentication, {officialAdminKey:'unavailable', oauth:'unavailable', browserLogin:'unavailable', deviceCode:'unavailable'});
    const page = api.createPipeline(home).readPage(1, 'localUsage.observations', 0);
    assert.equal(page.generation, 1);
    assert.equal(page.value.length, 1);
    assert.equal(page.value[0].date, '2026-12-06');
    assert.deepEqual(page.value[0].model, {state:'known', value:'synthetic-model'});
    assert.deepEqual(page.value[0].tokens.input, {state:'known', value:11});
    assert.deepEqual(page.value[0].tokens.output, {state:'known', value:5});
    console.log(JSON.stringify({status: result.status, generation: result.generation, observation: page.value[0], authentication: pipeline.authentication}));
  `);
  const probeRun = run(['--permission', '--no-warnings', ...[probe, entry, fixture].map(p => `--allow-fs-read=${p}`),
    `--allow-fs-write=${fixture}`, probe, fixture, sentinel, entry], runRoot);
  success(probeRun);
  assert.ok(existsSync(path.join(fixture, 'usage.db')));
  assert.equal(digest(entry), graph.output.sha256);
  writeFileSync(path.join(runRoot, 'fixture-result.json'), probeRun.stdout);
  console.log('Synthetic runtime evidence:', runRoot);
});

test('staging refuses an existing directory without touching its contents', () => {
  const existing = path.join(runRoot, 'existing');
  mkdirSync(existing);
  const sentinel = path.join(existing, 'synthetic-worker.mjs');
  writeFileSync(sentinel, 'original bytes');
  const result = build(existing);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Staging directory already exists/);
  assert.deepEqual(readdirSync(existing), ['synthetic-worker.mjs']);
  assert.equal(readFileSync(sentinel, 'utf8'), 'original bytes');
});

test('staging rejects a destination in the candidate', () => {
  const result = build(path.join(repo, 'v3-native'));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Staging must be outside the candidate/);
});

test('a dynamic import cannot escape the bundle through webpackIgnore', () => {
  // A tiny synthetic graph outside the candidate keeps the real pipeline untouched.
  const fake = path.join(runRoot, 'import-fixture', 'v3-native');
  mkdirSync(fake, {recursive: true});
  const fixtureBuilder = path.join(fake, path.basename(builder));
  writeFileSync(fixtureBuilder, readFileSync(builder, 'utf8').replace("from 'webpack'", `from ${JSON.stringify(import.meta.resolve('webpack'))}`));
  const fixtureEntry = path.join(fake, 'synthetic-pipeline.mjs');
  writeFileSync(fixtureEntry, "import path from 'node:path'; export const separator = path.sep;\n");
  success(run([fixtureBuilder, path.join(runRoot, 'import-control')]));
  writeFileSync(fixtureEntry, "export const load = name => import(/* webpackIgnore: true */ name);\n");
  const rejectedStage = path.join(runRoot, 'import-rejected');
  const result = run([fixtureBuilder, rejectedStage]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Dynamic imports are not allowed in the synthetic pipeline graph/);
  assert.equal(existsSync(rejectedStage), false);
});
