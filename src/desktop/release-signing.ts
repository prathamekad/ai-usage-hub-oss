/**
 * Safe process boundary for explicit Windows release signing.
 *
 * The PFX password is never placed in argv, an environment override, a generated
 * file, or a serializable options object. It is written verbatim to the
 * controlled PowerShell helper's stdin and consumed there at execution time.
 */
import type { SigningConfiguration } from './signing.ts';

export const RELEASE_SIGNING_ERROR = 'AI Usage Hub release signing failed.';

export class ReleaseSigningError extends Error {
  constructor() {
    super(RELEASE_SIGNING_ERROR);
    this.name = 'ReleaseSigningError';
  }
}

export interface ReleaseSignerInvocation {
  readonly executable: 'powershell.exe';
  readonly args: readonly string[];
  readonly stdin: string;
  readonly env?: undefined;
}

export interface SigningProcess {
  readonly writeSecret: (secret: string) => void;
  readonly completed: Promise<number | null>;
}

export const buildReleaseSignerInvocation = (input: {
  readonly configuration: Extract<SigningConfiguration, { status: 'configured' }>;
  readonly helperScript: string;
  readonly signToolPath: string;
  readonly targetFile: string;
}): ReleaseSignerInvocation => ({
  executable: 'powershell.exe',
  args: [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    input.helperScript,
    '-PfxPath',
    input.configuration.certificateFile,
    '-SignToolPath',
    input.signToolPath,
    '-TargetFile',
    input.targetFile,
    ...(input.configuration.timestampServer === undefined
      ? []
      : ['-TimestampServer', input.configuration.timestampServer]),
  ],
  stdin: input.configuration.certificatePassword,
});

/**
 * Execute a prepared invocation through an injected process factory. The
 * factory receives only public executable/argv data; the secret is written in
 * a distinct step and is never part of the spawn configuration.
 */
export const executeReleaseSignerInvocation = async (input: {
  readonly invocation: ReleaseSignerInvocation;
  readonly start: (publicInvocation: Omit<ReleaseSignerInvocation, 'stdin'>) => SigningProcess;
}): Promise<void> => {
  const process = input.start({ executable: input.invocation.executable, args: input.invocation.args });
  process.writeSecret(input.invocation.stdin);
  if ((await process.completed) !== 0) throw new ReleaseSigningError();
};

export interface ReleaseSigningSequenceDependencies {
  readonly helperScript: string;
  readonly signToolPath: string;
  readonly sign: (invocation: ReleaseSignerInvocation) => Promise<void>;
  readonly makeFromSignedPackage: () => Promise<void>;
  readonly resolveInstaller: () => string | undefined;
}

/**
 * Sign packaged application executables first, make from that already-signed
 * package, then sign Setup.exe. This order ensures the nupkg and portable ZIP
 * contain the signed application executable while the outer installer is also
 * signed. Any missing input or failed phase aborts the sequence.
 */
export const runReleaseSigningSequence = async (input: {
  readonly configuration: SigningConfiguration;
  readonly packagedExecutables: readonly string[];
  readonly dependencies: ReleaseSigningSequenceDependencies;
}): Promise<{ readonly applicationExecutables: readonly string[]; readonly installer: string }> => {
  if (input.configuration.status !== 'configured' || input.packagedExecutables.length === 0) {
    throw new ReleaseSigningError();
  }

  try {
    for (const targetFile of input.packagedExecutables) {
      await input.dependencies.sign(
        buildReleaseSignerInvocation({
          configuration: input.configuration,
          helperScript: input.dependencies.helperScript,
          signToolPath: input.dependencies.signToolPath,
          targetFile,
        }),
      );
    }

    await input.dependencies.makeFromSignedPackage();
    const installer = input.dependencies.resolveInstaller();
    if (installer === undefined) throw new ReleaseSigningError();

    await input.dependencies.sign(
      buildReleaseSignerInvocation({
        configuration: input.configuration,
        helperScript: input.dependencies.helperScript,
        signToolPath: input.dependencies.signToolPath,
        targetFile: installer,
      }),
    );

    return { applicationExecutables: [...input.packagedExecutables], installer };
  } catch {
    throw new ReleaseSigningError();
  }
};
