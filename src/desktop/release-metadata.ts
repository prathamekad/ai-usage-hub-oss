/**
 * D5 release metadata.
 *
 * One derivation of the product identity that the Windows artifacts carry, so
 * the packed manifest inside app.asar, the executable's Windows version
 * resource and the installer all describe the same product at the same version.
 * The version is always an argument: package.json is the single source of it,
 * and nothing here invents a second one.
 *
 * Naming decisions, all of them deliberate:
 *
 * - the product/display name is `AI Usage Hub`, while the npm package and the
 *   on-disk data directory keep the internal `ai-usage-hub` id;
 * - the Squirrel/NuGet package id replaces the hyphens with underscores because
 *   Squirrel's tooling breaks on hyphenated ids, which also keeps the installer
 *   tree (`%LOCALAPPDATA%\ai_usage_hub`) distinct from the data directory
 *   (`%LOCALAPPDATA%\ai-usage-hub`);
 * - no legal entity, company or copyright holder is invented. The two fields
 *   that would normally name one (the executable's `CompanyName` resource and
 *   the installer's copyright line) carry the product name and nothing else,
 *   and docs/RELEASE.md marks them as placeholders for the real publisher.
 *   Leaving them unset is not an option: packager only overwrites a version
 *   resource field when a new value is supplied, so an unset `CompanyName` or
 *   copyright would ship Electron's own ("GitHub, Inc.") values.
 */

export const PRODUCT_NAME = 'AI Usage Hub';

/** npm package name. Stays hyphenated: it is the internal identity, not a display name. */
export const PACKAGE_INTERNAL_NAME = 'ai-usage-hub';

/** Windows executable basename, without the suffix. Pinned so it cannot drift with `name`. */
export const PACKAGED_EXECUTABLE_NAME = 'AI Usage Hub';

export const PACKAGED_EXECUTABLE_FILE = `${PACKAGED_EXECUTABLE_NAME}.exe`;

/** Installer filename. Explicit rather than Forge's default `<appName>-<version> Setup.exe`. */
export const INSTALLER_FILE = 'AI-Usage-Hub-Setup.exe';

/** NuGet package id: Squirrel's tooling rejects hyphens, so the id is underscored. */
export const SQUIRREL_PACKAGE_ID = PACKAGE_INTERNAL_NAME.replace(/-/g, '_');

/** Data directory basename under %LOCALAPPDATA%. Outside the install tree by construction. */
export const DATA_DIRECTORY_NAME = 'ai-usage-hub';

/**
 * Windows version-resource strings for the packaged executable.
 *
 * `OriginalFilename` follows the executable file itself so the two cannot
 * disagree, and every value is the product name: this metadata describes the
 * product, not a publisher.
 */
export interface WindowsVersionMetadata {
  readonly CompanyName: string;
  readonly FileDescription: string;
  readonly InternalName: string;
  readonly OriginalFilename: string;
  readonly ProductName: string;
}

export const windowsVersionMetadata = (
  executableFile: string = PACKAGED_EXECUTABLE_FILE,
): WindowsVersionMetadata => ({
  CompanyName: PRODUCT_NAME,
  FileDescription: PRODUCT_NAME,
  InternalName: PRODUCT_NAME,
  OriginalFilename: executableFile,
  ProductName: PRODUCT_NAME,
});

export interface ReleaseMetadata {
  readonly productName: string;
  readonly packageName: string;
  /** The product version, taken from package.json. */
  readonly version: string;
  readonly executableName: string;
  readonly executableFile: string;
  readonly installerFile: string;
  readonly squirrelPackageId: string;
  readonly dataDirectoryName: string;
  /** Placeholder publisher/copyright string: the product name, never a legal entity. */
  readonly copyrightNotice: string;
}

export const releaseMetadata = (version: string): ReleaseMetadata => ({
  productName: PRODUCT_NAME,
  packageName: PACKAGE_INTERNAL_NAME,
  version,
  executableName: PACKAGED_EXECUTABLE_NAME,
  executableFile: PACKAGED_EXECUTABLE_FILE,
  installerFile: INSTALLER_FILE,
  squirrelPackageId: SQUIRREL_PACKAGE_ID,
  dataDirectoryName: DATA_DIRECTORY_NAME,
  copyrightNotice: PRODUCT_NAME,
});

/**
 * The Squirrel installer's own metadata. `title` is what Windows shows for the
 * installed product, and `exe` must be the packaged executable or Squirrel
 * would look for a binary that does not exist.
 */
export const windowsInstallerMetadata = (
  version: string,
): { readonly title: string; readonly version: string; readonly exe: string; readonly setupExe: string } => ({
  title: PRODUCT_NAME,
  version,
  exe: PACKAGED_EXECUTABLE_FILE,
  setupExe: INSTALLER_FILE,
});
