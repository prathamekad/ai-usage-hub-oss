/** Pure fail-closed state machine shared by perf:desktop and deterministic tests. */

export interface RequiredOperationResult {
  readonly ok: boolean;
  readonly failure?: string;
  readonly detail?: string;
}

export interface ChildMonitor {
  readonly hasExited: () => boolean;
  readonly launchFailed: () => boolean;
}

export type RemoteDebuggingResult =
  | { readonly status: 'ready'; readonly port: number }
  | { readonly status: 'timeout' }
  | { readonly status: 'child-exited' };

export interface PageTarget {
  readonly webSocketDebuggerUrl: string;
}

export type PageTargetResult =
  | { readonly status: 'ready'; readonly target: PageTarget }
  | { readonly status: 'page-timeout' }
  | { readonly status: 'child-exited' };

export type RendererDocumentResult =
  | { readonly status: 'ready'; readonly documentUrl: string }
  | { readonly status: 'timeout' }
  | { readonly status: 'child-exited' };

export interface PackagedLaunchDependencies {
  paths: {
    readonly appDirectory: string;
    readonly executable: string;
    readonly asar: string;
  };
  exists: (candidate: string) => boolean;
  artifactFailures: readonly string[];
  launch: () => ChildMonitor;
  waitForRemoteDebugging: (child: ChildMonitor) => Promise<RemoteDebuggingResult>;
  waitForPageTarget: (port: number, child: ChildMonitor) => Promise<PageTargetResult>;
  waitForRendererDocument: (target: PageTarget, child: ChildMonitor) => Promise<RendererDocumentResult>;
}

const failed = (failure: string): RequiredOperationResult => ({ ok: false, failure });

/**
 * A launch measurement is successful only after every prerequisite and each
 * renderer milestone has succeeded. Time is measured elsewhere and cannot turn
 * any failed operation into a pass.
 */
export const evaluatePackagedLaunch = async (
  dependencies: PackagedLaunchDependencies,
): Promise<RequiredOperationResult> => {
  if (!dependencies.exists(dependencies.paths.appDirectory)) {
    return failed('packaged application directory is missing');
  }
  if (!dependencies.exists(dependencies.paths.executable)) return failed('packaged executable is missing');
  if (!dependencies.exists(dependencies.paths.asar)) return failed('required app.asar is missing');
  if (dependencies.artifactFailures.length > 0) return failed('artifact inspection reported failures');

  let child: ChildMonitor;
  try {
    child = dependencies.launch();
  } catch {
    return failed('packaged child could not launch');
  }

  const debugging = await dependencies.waitForRemoteDebugging(child);
  if (child.launchFailed()) return failed('packaged child could not launch');
  if (debugging.status === 'child-exited' || child.hasExited()) {
    return failed('packaged child exited before renderer became available');
  }
  if (debugging.status === 'timeout') return failed('remote-debugging endpoint never appeared');

  const page = await dependencies.waitForPageTarget(debugging.port, child);
  if (child.launchFailed()) return failed('packaged child could not launch');
  if (page.status === 'child-exited' || child.hasExited()) {
    return failed('packaged child exited before renderer became available');
  }
  if (page.status === 'page-timeout') return failed('page target never appeared');

  const document = await dependencies.waitForRendererDocument(page.target, child);
  if (child.launchFailed()) return failed('packaged child could not launch');
  if (document.status === 'child-exited' || child.hasExited()) {
    return failed('packaged child exited before renderer became available');
  }
  if (document.status === 'timeout') return failed('renderer document never became available');

  return { ok: true, detail: `renderer document ${document.documentUrl}` };
};

export const formatRequiredMeasurement = (input: {
  readonly name: string;
  readonly elapsedMs: number;
  readonly budgetMs: number;
  readonly operation: RequiredOperationResult;
}): { readonly ok: boolean; readonly line: string } => {
  if (!input.operation.ok) {
    return {
      ok: false,
      line: `FAIL ${input.name}: ${input.operation.failure ?? 'required operation failed'} (${input.elapsedMs}ms)`,
    };
  }
  if (input.elapsedMs > input.budgetMs) {
    return {
      ok: false,
      line: `FAIL ${input.name}: ${input.elapsedMs}ms exceeds ${input.budgetMs}ms budget`,
    };
  }
  return {
    ok: true,
    line: `ok ${input.name}: ${input.elapsedMs}ms <= ${input.budgetMs}ms${input.operation.detail === undefined ? '' : ` (${input.operation.detail})`}`,
  };
};
