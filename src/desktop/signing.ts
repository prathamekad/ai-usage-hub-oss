/**
 * D5 release-signing configuration.
 *
 * D5 ships no certificate and performs no signing: this module only decides
 * whether the explicit post-build release signer was asked to sign. Forge
 * package/make are always unsigned: the installed Packager/Squirrel signing
 * path serializes or logs PFX passwords and puts them in child argv.
 *
 * The contract:
 *
 * - nothing set            => unsigned local package/make, which is the normal
 *                             development path and must keep working;
 * - everything set         => a signing configuration for the isolated
 *                             post-build release signer;
 * - anything in between, or a value that cannot be a PFX file plus a password
 *                             => a fixed error, thrown before any release
 *                             signing work starts.
 *
 * The error carries no values. It is a single fixed string, so a failure can
 * never leak the certificate path or the password into a log, a terminal, a
 * build artifact or a test capture. Nothing here enumerates process.env: only
 * the three named variables are read, by name.
 */

export const SIGNING_ENV_KEYS = {
  certificateFile: 'AI_USAGE_HUB_SIGN_PFX',
  certificatePassword: 'AI_USAGE_HUB_SIGN_PASSWORD',
  timestampServer: 'AI_USAGE_HUB_SIGN_TIMESTAMP_SERVER',
} as const;

export type SigningEnvironment = Readonly<Record<string, string | undefined>>;

/** Fixed, value-free diagnostic. Every signing failure reports exactly this. */
export const SIGNING_CONFIGURATION_ERROR =
  'AI Usage Hub signing configuration is incomplete or malformed. ' +
  `Set both ${SIGNING_ENV_KEYS.certificateFile} and ${SIGNING_ENV_KEYS.certificatePassword} together, ` +
  'point the certificate at a .pfx or .p12 file, or unset both to build an unsigned package.';

export class SigningConfigurationError extends Error {
  constructor() {
    super(SIGNING_CONFIGURATION_ERROR);
    this.name = 'SigningConfigurationError';
  }
}

export type SigningConfiguration =
  | { readonly status: 'unsigned' }
  | {
      readonly status: 'configured';
      readonly certificateFile: string;
      readonly certificatePassword: string;
      readonly timestampServer?: string;
    };

/** A PFX/PKCS#12 container. Anything else cannot be used as `certificateFile`. */
const isCertificateContainer = (file: string): boolean => /\.(pfx|p12)$/i.test(file);

const isSingleLine = (value: string): boolean => !/[\r\n\0]/.test(value);

/**
 * Paths and URLs may safely ignore surrounding whitespace, but validation is
 * deliberately performed on the raw value first so CR/LF/NUL can never be
 * trimmed off at a boundary.
 */
const readNormalized = (env: SigningEnvironment, key: string): string | undefined => {
  const raw = env[key];
  if (raw === undefined || raw.length === 0) return undefined;
  if (!isSingleLine(raw)) throw new SigningConfigurationError();
  const normalized = raw.trim();
  return normalized.length === 0 ? undefined : normalized;
};

/** Password whitespace is significant and must reach the PFX importer exactly. */
const readPassword = (env: SigningEnvironment): string | undefined => {
  const raw = env[SIGNING_ENV_KEYS.certificatePassword];
  if (raw === undefined || raw.length === 0) return undefined;
  if (!isSingleLine(raw)) throw new SigningConfigurationError();
  return raw;
};

/**
 * Resolves the signing configuration from a (possibly synthetic) environment.
 * Throws {@link SigningConfigurationError} for a partial or malformed
 * configuration: a build that was asked to sign must never silently fall back
 * to an unsigned artifact.
 */
export const resolveSigningConfiguration = (env: SigningEnvironment = {}): SigningConfiguration => {
  const certificateFile = readNormalized(env, SIGNING_ENV_KEYS.certificateFile);
  const certificatePassword = readPassword(env);
  const timestampServer = readNormalized(env, SIGNING_ENV_KEYS.timestampServer);

  if (certificateFile === undefined && certificatePassword === undefined && timestampServer === undefined) {
    return { status: 'unsigned' };
  }
  if (certificateFile === undefined || certificatePassword === undefined) throw new SigningConfigurationError();
  if (!isCertificateContainer(certificateFile)) throw new SigningConfigurationError();
  return {
    status: 'configured',
    certificateFile,
    certificatePassword,
    ...(timestampServer === undefined ? {} : { timestampServer }),
  };
};


/**
 * The only thing about a signing configuration that may ever be printed: which
 * of the two states it is in. Never the path, never the password.
 */
export const signingSummary = (configuration: SigningConfiguration): 'unsigned' | 'configured' =>
  configuration.status === 'configured' ? 'configured' : 'unsigned';
