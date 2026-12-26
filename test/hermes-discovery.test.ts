import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidateHermesHomes, hermesHomeEnvValue, resolveHermesHomes } from '../src/collectors/hermes/discovery.ts';

const existsFor = (paths: readonly string[]) => {
  // path.join produces native separators on Windows; compare separator- and
  // case-insensitively so the stub behaves like a real filesystem.
  const normalize = (value: string) => value.replace(/\\/g, '/').toLowerCase();
  const set = new Set(paths.map(normalize));
  return (candidate: string) => set.has(normalize(candidate));
};

test('HERMES_HOME wins and is expanded per entry', () => {
  const homes = candidateHermesHomes({
    env: { HERMES_HOME: 'C:/custom/hermes' },
    home: 'C:/Users/test',
    platform: 'win32',
    fileExists: existsFor(['C:/custom/hermes/state.db']),
  });
  assert.equal(homes.length, 1);
  assert.equal(homes[0]!.origin, 'hermes_home_env');
});

test('LOCALAPPDATA is checked on Windows (the Windows default install layout)', () => {
  const homes = candidateHermesHomes({
    env: { LOCALAPPDATA: 'C:/Users/test/AppData/Local' },
    home: 'C:/Users/test',
    platform: 'win32',
    fileExists: existsFor(['C:/Users/test/AppData/Local/hermes/state.db']),
  });
  assert.equal(homes.length, 1);
  assert.equal(homes[0]!.origin, 'local_app_data');
  assert.match(homes[0]!.stateDbPath.replace(/\\/g, '/'), /AppData\/Local\/hermes\/state\.db$/);
});

test('~/.hermes is the fallback when nothing else exists', () => {
  const homes = candidateHermesHomes({
    env: {},
    home: '/home/tester',
    platform: 'linux',
    fileExists: existsFor(['/home/tester/.hermes/state.db']),
  });
  assert.equal(homes.length, 1);
  assert.equal(homes[0]!.origin, 'dot_hermes');
});

test('multiple homes deduplicate and preserve order', () => {
  const homes = candidateHermesHomes({
    env: { HERMES_HOME: 'C:/custom/hermes, C:/other/hermes' },
    home: 'C:/Users/test',
    platform: 'win32',
    listDirectories: () => [],
    fileExists: existsFor([
      'C:/custom/hermes/state.db',
      'C:/other/hermes/state.db',
      'C:/Users/test/AppData/Local/hermes/state.db',
    ]),
  });
  assert.deepEqual(
    homes.map((home) => home.origin),
    ['hermes_home_env', 'hermes_home_env'],
  );
  assert.equal(homes.length, 2);
});

test('named profiles are discovered under profiles/<name>/state.db', () => {
  const homes = candidateHermesHomes({
    env: { LOCALAPPDATA: 'C:/Users/test/AppData/Local' },
    home: 'C:/Users/test',
    platform: 'win32',
    listDirectories: (parent) => (parent.endsWith('profiles') ? ['work', 'personal'] : []),
    fileExists: existsFor([
      'C:/Users/test/AppData/Local/hermes/profiles/work/state.db',
      'C:/Users/test/AppData/Local/hermes/profiles/personal/state.db',
    ]),
  });
  assert.deepEqual(
    homes.map((home) => home.profile).sort(),
    ['personal', 'work'],
  );
  assert.ok(homes.every((home) => home.origin === 'profile'));
});

test('nothing found yields an empty list - the app must not invent a path', () => {
  const homes = resolveHermesHomes({
    env: {},
    home: '/home/tester',
    platform: 'linux',
    fileExists: () => false,
  });
  assert.deepEqual(homes, []);
  assert.equal(hermesHomeEnvValue(homes), undefined);
});

test('hermesHomeEnvValue joins multiple roots the way ccusage parses them', () => {
  const value = hermesHomeEnvValue([
    { directory: 'C:/a', stateDbPath: 'C:/a/state.db', origin: 'hermes_home_env' },
    { directory: 'C:/b', stateDbPath: 'C:/b/state.db', origin: 'hermes_home_env' },
  ]);
  assert.equal(value, 'C:/a,C:/b');
});
