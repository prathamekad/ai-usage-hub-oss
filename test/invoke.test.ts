import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runProcess, terminateProcessTree, terminateTimedOutChild } from '../src/collectors/ccusage/invoke.ts';

// These tests exercise the real runner against real (tiny) child processes so
// the truncation and deadline behaviour is proven at the mechanism level, not
// only through scripted runners. The injected terminator keeps the Windows
// tree-kill escalation out of the test process tree.

test('stdout over the byte cap is reported as truncated and never treated as valid output', async () => {
  const terminated: number[] = [];
  const outcome = await runProcess({
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("x".repeat(200000))'],
    maxStdoutBytes: 4096,
    timeoutMs: 30_000,
    terminateProcessTree: (pid) => {
      terminated.push(pid);
      return true;
    },
  });
  assert.equal(outcome.truncated, true, 'a stdout overflow must set the truncated flag');
  assert.equal(outcome.timedOut, false);
  assert.ok(
    outcome.stdout.length < 200_000,
    'the captured stdout must not contain the full oversized payload',
  );
  assert.equal(terminated.length, 1, 'the truncation path terminates the same way the timeout path does');
});

test('a child that exceeds its deadline is killed and reported as timed out', async () => {
  const terminated: number[] = [];
  const outcome = await runProcess({
    executable: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 60000)'],
    timeoutMs: 500,
    terminateProcessTree: (pid) => {
      terminated.push(pid);
      return true;
    },
  });
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.errorCode, 'TIMEOUT');
  assert.equal(terminated.length, 1, 'the process-tree terminator runs once for the timed-out child');
  assert.ok((terminated[0] ?? 0) > 0, 'the terminator receives the child pid');
  assert.ok(outcome.durationMs < 30_000, 'the run must resolve promptly after the deadline, not wait for the child');
});

test('terminateProcessTree targets the whole process tree via taskkill on Windows', async () => {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const handled = await terminateProcessTree(4321, {
    platform: 'win32',
    waitMs: 50,
    spawnFn: (command, args) => {
      calls.push({ command, args });
      return {
        on: (event: string, listener: () => void) => {
          if (event === 'close') queueMicrotask(listener);
        },
        unref: () => {},
      };
    },
  });
  assert.equal(handled, true);
  assert.deepEqual(calls, [{ command: 'taskkill', args: ['/pid', '4321', '/T', '/F'] }]);
});

test('terminateProcessTree is a no-op off Windows and for invalid pids', async () => {
  let spawned = 0;
  const spawnFn = (): { on: () => void; unref: () => void } => {
    spawned += 1;
    return { on: () => {}, unref: () => {} };
  };
  assert.equal(await terminateProcessTree(4321, { platform: 'linux', spawnFn }), false);
  assert.equal(await terminateProcessTree(4321, { platform: 'darwin', spawnFn }), false);
  assert.equal(await terminateProcessTree(0, { platform: 'win32', spawnFn }), false);
  assert.equal(await terminateProcessTree(-1, { platform: 'win32', spawnFn }), false);
  assert.equal(await terminateProcessTree(Number.NaN, { platform: 'win32', spawnFn }), false);
  assert.equal(spawned, 0, 'disabled paths must not spawn anything');
});

test('a terminator that throws does not prevent the direct child kill', async () => {
  const outcome = await runProcess({
    executable: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 60000)'],
    timeoutMs: 500,
    terminateProcessTree: () => {
      throw new Error('terminator exploded');
    },
  });
  assert.equal(outcome.timedOut, true, 'the run still resolves when the escalation throws');
});

test('tree terminator settles before the fallback root kill (P2-3)', async () => {
  const events: string[] = [];
  await terminateTimedOutChild({
    pid: 99,
    hasExited: () => false,
    terminateProcessTree: async () => {
      events.push('terminator-start');
      await new Promise((resolve) => setTimeout(resolve, 30));
      events.push('terminator-settled');
      return true;
    },
    kill: () => {
      events.push('root-kill');
    },
  });
  assert.deepEqual(events, ['terminator-start', 'terminator-settled', 'root-kill']);
});

test('a failing tree terminator still falls back to a bounded root kill (P2-3)', async () => {
  const events: string[] = [];
  const started = Date.now();
  await terminateTimedOutChild({
    pid: 99,
    hasExited: () => false,
    waitMs: 50,
    terminateProcessTree: async () => {
      events.push('terminator-start');
      throw new Error('taskkill failed');
    },
    kill: () => {
      events.push('root-kill');
    },
  });
  assert.deepEqual(events, ['terminator-start', 'root-kill']);
  assert.ok(Date.now() - started < 1_000, 'terminator failure must not wait indefinitely');
});

test('a hanging tree terminator is bounded then falls back to root kill (P2-3)', async () => {
  const events: string[] = [];
  const started = Date.now();
  await terminateTimedOutChild({
    pid: 99,
    hasExited: () => false,
    waitMs: 40,
    terminateProcessTree: () =>
      new Promise(() => {
        events.push('terminator-start');
      }),
    kill: () => {
      events.push('root-kill');
    },
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(events, ['terminator-start', 'root-kill']);
  assert.ok(elapsed >= 40, 'the deadline must elapse before fallback');
  assert.ok(elapsed < 1_000, 'a hanging terminator must not wait indefinitely');
});

test('terminateProcessTree waits for taskkill to settle before resolving (P2-3)', async () => {
  const events: string[] = [];
  const pending = terminateProcessTree(4321, {
    platform: 'win32',
    waitMs: 500,
    spawnFn: (_command, _args) => {
      events.push('spawn');
      return {
        on: (event: string, listener: () => void) => {
          if (event === 'close') {
            setTimeout(() => {
              events.push('taskkill-close');
              listener();
            }, 40);
          }
        },
        unref: () => {
          events.push('unref');
        },
      };
    },
  });
  events.push('caller-waiting');
  assert.equal(await pending, true);
  events.push('caller-resumed');
  assert.deepEqual(events, ['spawn', 'caller-waiting', 'taskkill-close', 'caller-resumed']);
});

test('timeout still reports TIMEOUT after ordered tree termination (P2-3)', async () => {
  const events: string[] = [];
  const outcome = await runProcess({
    executable: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 60000)'],
    timeoutMs: 400,
    treeKillWaitMs: 80,
    terminateProcessTree: async () => {
      events.push('terminator-start');
      await new Promise((resolve) => setTimeout(resolve, 30));
      events.push('terminator-settled');
      return true;
    },
  });
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.errorCode, 'TIMEOUT');
  assert.ok(events.indexOf('terminator-start') >= 0);
  assert.ok(events.indexOf('terminator-settled') > events.indexOf('terminator-start'));
  assert.ok(outcome.durationMs < 10_000, 'timeout path remains bounded');
});
