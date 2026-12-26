/**
 * D5 renderer failure recovery, focused.
 *
 * Everything here is user-directed by construction: a dialog appears, and a
 * reload or a quit happens only after an explicit response. The tests assert
 * that with a pending dialog, a second failure is dropped; that a rejected
 * dialog releases the one-dialog guard without retrying; that raw renderer
 * diagnostics never reach dialog text; and that the reload path in main.ts is
 * bound to the existing window over the existing runtime.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ERR_ABORTED,
  RENDERER_RECOVERY_TEXT,
  createRendererRecoveryController,
  mainFrameLoadFailure,
  rendererActionForResponse,
  rendererRecoveryDialog,
} from '../src/desktop/renderer-recovery.ts';
import type { RendererDialogPlan, RendererRecoveryHost } from '../src/desktop/renderer-recovery.ts';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const settle = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

interface RecordingHost extends RendererRecoveryHost {
  readonly plans: RendererDialogPlan[];
  readonly reloads: () => number;
  readonly quits: () => number;
  readonly resolve: (response: number) => void;
  readonly reject: (error: Error) => void;
  readonly pending: () => boolean;
}

const recordingHost = (): RecordingHost => {
  const plans: RendererDialogPlan[] = [];
  let reloads = 0;
  let quits = 0;
  let resolveDialog: ((response: number) => void) | undefined;
  let rejectDialog: ((error: Error) => void) | undefined;
  let pending = false;
  return {
    plans,
    reloads: () => reloads,
    quits: () => quits,
    pending: () => pending,
    resolve: (response) => {
      pending = false;
      resolveDialog?.(response);
    },
    reject: (error) => {
      pending = false;
      rejectDialog?.(error);
    },
    showDialog: (plan) => {
      plans.push(plan);
      pending = true;
      return new Promise<number>((resolve, reject) => {
        resolveDialog = resolve;
        rejectDialog = reject;
      });
    },
    reload: () => {
      reloads += 1;
    },
    quit: () => {
      quits += 1;
    },
  };
};

test('a main-frame load failure prompts with fixed text and no diagnostic detail', async () => {
  const host = recordingHost();
  const controller = createRendererRecoveryController(host);
  const rawDiagnostics = ['ERR_FAILED', 'http://127.0.0.1:3000/index.html', 'C:\\Users\\Example\\secret', '-105'];
  controller.handleDidFailLoad({
    isMainFrame: true,
    errorCode: -105,
    errorDescription: rawDiagnostics.join(' '),
  });
  assert.equal(controller.prompts(), 1);
  assert.equal(controller.prompting(), true);
  const plan = host.plans[0];
  assert.equal(plan?.message, RENDERER_RECOVERY_TEXT['did-fail-load'].message);
  assert.equal(plan?.detail, RENDERER_RECOVERY_TEXT['did-fail-load'].detail);
  assert.deepEqual(plan?.buttons, [RENDERER_RECOVERY_TEXT['did-fail-load'].reloadLabel, 'Quit']);
  for (const token of rawDiagnostics) {
    assert.equal(JSON.stringify(plan).includes(token), false, `${token} must not enter the dialog`);
  }
  host.resolve(1);
  await settle();
  assert.equal(host.reloads(), 0);
  assert.equal(host.quits(), 1);
});

test('ERR_ABORTED and sub-frame failures never prompt', async () => {
  const host = recordingHost();
  const controller = createRendererRecoveryController(host);
  assert.equal(mainFrameLoadFailure({ isMainFrame: true, errorCode: ERR_ABORTED, errorDescription: 'ERR_ABORTED' }), undefined);
  assert.equal(mainFrameLoadFailure({ isMainFrame: false, errorCode: -2 }), undefined);
  controller.handleDidFailLoad({ isMainFrame: true, errorCode: ERR_ABORTED });
  controller.handleDidFailLoad({ isMainFrame: false, errorCode: -105 });
  await settle();
  assert.equal(controller.prompts(), 0);
  assert.equal(controller.prompting(), false);
  assert.equal(host.plans.length, 0);
  // A real main-frame failure with an untracked frame flag still prompts.
  assert.deepEqual(mainFrameLoadFailure({ errorCode: -105 }), { failed: true });
});

test('render-process-gone and unresponsive each prompt their own fixed dialog', async () => {
  const host = recordingHost();
  const controller = createRendererRecoveryController(host);
  controller.handleRenderProcessGone();
  assert.equal(host.plans[0]?.message, RENDERER_RECOVERY_TEXT['render-process-gone'].message);
  host.resolve(1);
  await settle();
  controller.handleUnresponsive();
  assert.equal(host.plans[1]?.message, RENDERER_RECOVERY_TEXT.unresponsive.message);
  host.resolve(1);
  await settle();
  assert.equal(controller.prompts(), 2);
  assert.equal(host.quits(), 2);
  for (const plan of host.plans) assert.equal(plan.cancelId, 1, 'Quit is always the cancel path');
});

test('only one dialog exists at a time, so repeated failures cannot stack prompts', async () => {
  const host = recordingHost();
  const controller = createRendererRecoveryController(host);
  controller.handleRenderProcessGone();
  controller.handleRenderProcessGone();
  controller.handleUnresponsive();
  controller.handleDidFailLoad({ isMainFrame: true, errorCode: -105 });
  controller.handleUnresponsive();
  assert.equal(controller.prompts(), 1, 'later failures are dropped while a dialog is open');
  assert.equal(host.plans.length, 1);
  host.resolve(0);
  await settle();
  assert.equal(controller.prompting(), false);
  assert.equal(host.reloads(), 1);
  assert.equal(host.quits(), 0);
});

test('reload and quit happen only after an explicit response, and neither loops on its own', async () => {
  const host = recordingHost();
  const controller = createRendererRecoveryController(host);
  controller.handleDidFailLoad({ isMainFrame: true, errorCode: -105 });
  // Nothing may happen while the dialog is unanswered, however long it is open.
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
  assert.equal(host.reloads(), 0);
  assert.equal(host.quits(), 0);
  assert.equal(controller.prompts(), 1);

  host.resolve(0);
  await settle();
  assert.equal(host.reloads(), 1, 'a reload response reloads exactly once');
  assert.equal(host.quits(), 0);
  // No automatic reload loop: nothing else fires without another reported failure.
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
  assert.equal(host.reloads(), 1);
  assert.equal(controller.prompts(), 1);

  controller.handleRenderProcessGone();
  assert.equal(host.quits(), 0, 'the next dialog is again unanswered');
  host.resolve(1);
  await settle();
  assert.equal(host.quits(), 1);
  assert.equal(host.reloads(), 1);
});

test('a rejected dialog releases the guard without retrying or acting', async () => {
  const host = recordingHost();
  const controller = createRendererRecoveryController(host);
  controller.handleUnresponsive();
  assert.equal(controller.prompting(), true);
  host.reject(new Error('dialog unavailable'));
  await settle();
  await settle();
  assert.equal(controller.prompting(), false, 'the guard must not stay stuck');
  assert.equal(controller.prompts(), 1, 'a rejected dialog is never retried');
  assert.equal(host.reloads(), 0);
  assert.equal(host.quits(), 0);
  // A later failure can still prompt.
  controller.handleUnresponsive();
  assert.equal(controller.prompts(), 2);
  assert.equal(controller.prompting(), true);
  host.resolve(1);
  await settle();
  assert.equal(host.quits(), 1);
});

test('renderer recovery contains no automatic reload, telemetry or crash reporting', async () => {
  const source = await readFile(path.join(appRoot, 'src', 'desktop', 'renderer-recovery.ts'), 'utf8');
  assert.equal(/console\.|setInterval|setTimeout|process\.on\(/.test(source), false);
  assert.equal(/\bfetch\b|node:http|crashReporter|reportCrash|sendBeacon/.test(source), false);
  assert.equal(
    source
      .split('\n')
      .filter((line) => line.includes('errorDescription'))
      .every((line) => /readonly errorDescription\?: string;|errorDescription, isMainFrame/.test(line)),
    true,
    'the description exists only as an event field the filter reads, never in message text',
  );
  const text = JSON.stringify(RENDERER_RECOVERY_TEXT);
  assert.equal(/\$\{|\{\{/.test(text), false, 'no interpolation may reach fixed dialog text');
  assert.equal(/undefined|NaN/.test(text), false);
});

test('main.ts binds recovery to the existing window and the existing runtime', async () => {
  const main = await readFile(path.join(appRoot, 'src', 'desktop', 'main.ts'), 'utf8');
  assert.match(main, /window\.on\('unresponsive', \(\) => rendererRecovery\.handleUnresponsive\(\)\)/);
  assert.match(main, /window\.webContents\.on\('render-process-gone', \(\) => rendererRecovery\.handleRenderProcessGone\(\)\)/);
  assert.match(main, /window\.webContents\.on\('did-fail-load', \(_event, errorCode, errorDescription, _validatedUrl, isMainFrame\)/);
  assert.equal(
    main.includes('rendererRecovery.handleDidFailLoad({ errorCode, errorDescription, isMainFrame })'),
    true,
    'only the filter inputs are forwarded; the dialog module drops the text',
  );

  const reloadBody = /reload: \(\) => \{([\s\S]*?)\n  \},/.exec(main)?.[1] ?? '';
  assert.match(reloadBody, /attachWindow\(\)/);
  assert.match(reloadBody, /mainWindow\.webContents\.reload\(\)/);
  assert.equal(/runtime/.test(reloadBody), false, 'a reload never constructs or touches a runtime');
  assert.equal(main.split('webContents.reload(').length - 1, 1, 'the reload call exists exactly once');
  assert.equal(main.split('new ApplicationRuntime(').length - 1, 1);
});

test('every recovery dialog offers the reload action first and keeps Quit reachable', () => {
  for (const kind of ['did-fail-load', 'render-process-gone', 'unresponsive'] as const) {
    const plan = rendererRecoveryDialog(kind);
    assert.equal(plan.buttons[0], RENDERER_RECOVERY_TEXT[kind].reloadLabel);
    assert.equal(plan.buttons[1], 'Quit');
    assert.equal(plan.defaultId, 0);
    assert.equal(plan.cancelId, 1);
    assert.equal(rendererActionForResponse(0), 'reload');
    for (const response of [1, 2, 99]) assert.equal(rendererActionForResponse(response), 'quit');
  }
});
