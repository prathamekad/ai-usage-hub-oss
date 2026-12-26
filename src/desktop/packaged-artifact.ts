/**
 * D5 packaged-artifact verification.
 *
 * Everything here inspects what was actually built: the manifest inside
 * app.asar, the renderer document inside app.asar, the fuse wire of the built
 * executable and the ASAR integrity resource that the packager embedded in it.
 * Configuration assertions in forge.config.ts say what should be requested;
 * these functions are how the request is proven against the artifact, because a
 * packaging option that silently stopped applying would otherwise look green.
 *
 * ASAR structure and file extraction use Electron's official @electron/asar
 * tooling rather than duplicating the Pickle-framed archive format here. Fuse
 * state is likewise read by @electron/fuses in the caller, so artifact
 * verification follows the same parsers Electron's own packaging stack uses.
 */

import { createHash } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { extractFile as extractAsarFile, getRawHeader, listPackage as listAsarPackage } from '@electron/asar';
import * as resedit from 'resedit';

/** Paths inside app.asar that the packaged application needs. */
export const PACKAGED_ENTRY_PATHS = {
  manifest: 'package.json',
  mainBundle: '.webpack/main/index.cjs',
  rendererHtml: '.webpack/renderer/main_window/index.html',
  rendererBundle: '.webpack/renderer/main_window/index.js',
  preloadBundle: '.webpack/renderer/main_window/preload.cjs',
  credentialRendererHtml: '.webpack/renderer/credential_window/index.html',
  credentialRendererBundle: '.webpack/renderer/credential_window/index.js',
  credentialPreloadBundle: '.webpack/renderer/credential_window/preload.cjs',
} as const;

/** The explicit Forge 8 CommonJS entry the packaged manifest must carry. */
export const PACKAGED_MANIFEST_MAIN = '.webpack/main/index.cjs';

export interface AsarHeader {
  /** Normalized POSIX-style entry paths reported by Electron's ASAR parser. */
  readonly entries: ReadonlySet<string>;
}

const normalizeAsarEntry = (entryPath: string): string =>
  entryPath.replace(/^[/\\]+/, '').replace(/\\/g, '/');

export const readAsarHeader = (file: string): AsarHeader => ({
  entries: new Set(listAsarPackage(file, { isPack: false }).map(normalizeAsarEntry)),
});

export const asarEntryExists = (header: AsarHeader, entryPath: string): boolean =>
  header.entries.has(normalizeAsarEntry(entryPath));

/** Reads one file using Electron's official ASAR extractor. D5 permits no unpacked tree. */
export const readAsarFileSync = (file: string, _header: AsarHeader, entryPath: string): Buffer =>
  extractAsarFile(file, path.normalize(entryPath));

export interface PackagedAppReport {
  readonly ok: boolean;
  readonly failures: readonly string[];
  readonly manifestMain?: string;
  readonly unpackedPresent: boolean;
}

/**
 * Verifies the packaged application inside app.asar: the entry the packaged
 * manifest must carry, the CommonJS marker that makes it load, the four bundled
 * artifacts, and the absence of an unpacked tree (D5 unpacks nothing).
 */
export const verifyPackagedApp = (input: { readonly asarPath: string }): PackagedAppReport => {
  const failures: string[] = [];
  const unpackedPath = `${input.asarPath}.unpacked`;
  const unpackedPresent = existsSync(unpackedPath);
  let manifestMain: string | undefined;

  if (!existsSync(input.asarPath)) {
    return { ok: false, failures: [`${input.asarPath} does not exist`], unpackedPresent };
  }

  let header: AsarHeader;
  try {
    header = readAsarHeader(input.asarPath);
  } catch (error) {
    return {
      ok: false,
      failures: [`app.asar could not be read: ${error instanceof Error ? error.message : 'unknown error'}`],
      unpackedPresent,
    };
  }

  for (const [name, entryPath] of Object.entries(PACKAGED_ENTRY_PATHS)) {
    if (!asarEntryExists(header, entryPath)) failures.push(`${entryPath} (${name}) is missing from app.asar`);
  }

  if (asarEntryExists(header, PACKAGED_ENTRY_PATHS.manifest)) {
    try {
      const manifest = JSON.parse(
        readAsarFileSync(input.asarPath, header, PACKAGED_ENTRY_PATHS.manifest).toString('utf8'),
      ) as { main?: string };
      manifestMain = manifest.main;
      if (manifest.main !== PACKAGED_MANIFEST_MAIN) {
        failures.push(`packaged manifest main is ${JSON.stringify(manifest.main)}, expected ${PACKAGED_MANIFEST_MAIN}`);
      }
    } catch (error) {
      failures.push(`packaged manifest could not be parsed: ${error instanceof Error ? error.message : 'unknown'}`);
    }
  }

  if (unpackedPresent) {
    failures.push(`app.asar.unpacked exists at ${unpackedPath}; D5 unpacks nothing`);
  }

  return { ok: failures.length === 0, failures, ...(manifestMain === undefined ? {} : { manifestMain }), unpackedPresent };
};

/**
 * The shipped renderer document policy. One CSP, no eval, no network, no
 * loopback development server: a packaged document that kept any of those would
 * mean the development rewrite leaked into production.
 */
export const verifyPackagedRendererDocument = (
  html: string,
  expectedPolicy: string,
  expectedScriptPath = 'main_window/index.js',
): readonly string[] => {
  const failures: string[] = [];
  const metaTags = [...html.matchAll(/<meta\b[^>]*>/gi)].map((match) => match[0]);
  const cspTags = metaTags.filter((tag) =>
    /\bhttp-equiv=(?:"Content-Security-Policy"|'Content-Security-Policy'|Content-Security-Policy)(?:\s|>|$)/i.test(tag),
  );
  const policies = cspTags.map((tag) => {
    const content = tag.match(/\bcontent=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    return content?.[1] ?? content?.[2] ?? content?.[3] ?? '';
  });

  if (policies.length !== 1) failures.push(`the packaged document carries ${policies.length} CSP meta elements`);
  for (const policy of policies) {
    if (policy !== expectedPolicy) failures.push('the packaged document policy is not the production policy');
    if (policy.includes('unsafe-eval')) failures.push('the packaged policy allows unsafe-eval');
    if (!policy.includes("connect-src 'none'")) failures.push("the packaged policy does not set connect-src 'none'");
    if (/localhost|127\.0\.0\.1|ws:\/\//.test(policy)) failures.push('the packaged policy reaches a loopback origin');
  }
  for (const banned of ['unsafe-eval', 'localhost', '127.0.0.1', 'ws://', 'http://', 'https://']) {
    if (html.includes(banned)) failures.push(`the packaged renderer document contains ${banned}`);
  }
  const scriptTags = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
  if (!scriptTags.some((tag) => tag.includes(expectedScriptPath))) {
    failures.push('the packaged renderer document does not load its bundled script');
  }
  return failures;
};

/**
 * The D5 fuse contract, by name.
 *
 * `disabled` and `enabled` are absolute. `inherited` means "unchanged from the
 * Electron binary we shipped": the three fuses D5 does not need to move stay at
 * Electron's own default, so a future Electron that flips one of them is a
 * deliberate upgrade decision rather than an accident of an old config.
 *
 * The names match @electron/fuses' `FuseV1Options`; the numeric states match its
 * `FuseState` wire values. `WasmTrapHandlers` (index 8, new in Electron 39+) is
 * absent on purpose: the installed @electron/fuses 1.8.x does not know the name,
 * so it is left exactly as Electron ships it, which the packaged verification
 * reports as inherited.
 */
export const FUSE_OPTION_NAMES = [
  'RunAsNode',
  'EnableCookieEncryption',
  'EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments',
  'EnableEmbeddedAsarIntegrityValidation',
  'OnlyLoadAppFromAsar',
  'LoadBrowserProcessSpecificV8Snapshot',
  'GrantFileProtocolExtraPrivileges',
] as const;

export type FuseOptionName = (typeof FUSE_OPTION_NAMES)[number];
export type FuseExpectation = 'disabled' | 'enabled' | 'inherited';

export const FUSE_STATE_VALUES = { disabled: 48, enabled: 49, removed: 114, inherited: 144 } as const;

export const FUSE_CONTRACT: Readonly<Record<FuseOptionName, FuseExpectation>> = {
  RunAsNode: 'disabled',
  EnableCookieEncryption: 'inherited',
  EnableNodeOptionsEnvironmentVariable: 'disabled',
  EnableNodeCliInspectArguments: 'disabled',
  EnableEmbeddedAsarIntegrityValidation: 'enabled',
  OnlyLoadAppFromAsar: 'enabled',
  LoadBrowserProcessSpecificV8Snapshot: 'inherited',
  GrantFileProtocolExtraPrivileges: 'inherited',
};

/**
 * Compares a read fuse wire against the contract. `reference` is the vendor
 * Electron binary's own wire, and is what makes `inherited` checkable.
 */
export const verifyFuseStates = (
  states: Readonly<Partial<Record<string, number>>>,
  reference: Readonly<Partial<Record<string, number>>> = {},
): readonly string[] => {
  const failures: string[] = [];
  for (const [name, expectation] of Object.entries(FUSE_CONTRACT) as [FuseOptionName, FuseExpectation][]) {
    const actual = states[name];
    if (actual === undefined) {
      failures.push(`fuse ${name} was not reported by the built executable`);
      continue;
    }
    if (expectation === 'inherited') {
      const referenceState = reference[name];
      if (referenceState !== undefined && actual !== referenceState) {
        failures.push(`fuse ${name} changed from ${referenceState} to ${actual}, but D5 leaves it inherited`);
      }
      continue;
    }
    const expected = FUSE_STATE_VALUES[expectation];
    if (actual !== expected) failures.push(`fuse ${name} is ${actual}, expected ${expectation} (${expected})`);
  }
  return failures;
};

/** Electron Packager's exact Windows resource identity and file target. */
export const EXE_ASAR_INTEGRITY_RESOURCE = 'ELECTRONASAR';
export const EXPECTED_ASAR_INTEGRITY_FILE = 'resources\\app.asar';

type IntegrityPayload = ArrayBuffer | Uint8Array;

const payloadBuffer = (payload: IntegrityPayload): Buffer =>
  payload instanceof ArrayBuffer
    ? Buffer.from(payload)
    : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);

/**
 * Validate the complete resource payload Packager 18.4 writes: one entry for
 * resources\\app.asar, SHA256, and a lowercase 64-digit digest of
 * @electron/asar's raw headerString. Electron does not hash the whole archive
 * for this PE resource.
 */
export const verifyAsarIntegrityPayload = (input: {
  readonly asarPath: string;
  readonly payload: IntegrityPayload | undefined;
}): readonly string[] => {
  if (input.payload === undefined) return ['INTEGRITY/ELECTRONASAR resource is missing'];
  if (!existsSync(input.asarPath)) return ['app.asar required for integrity verification is missing'];

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadBuffer(input.payload).toString('utf8'));
  } catch {
    return ['INTEGRITY/ELECTRONASAR payload is not valid JSON'];
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    return ['INTEGRITY/ELECTRONASAR payload must contain exactly one entry'];
  }
  const entry = parsed[0];
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return ['INTEGRITY/ELECTRONASAR entry is malformed'];
  }

  const record = entry as Record<string, unknown>;
  const failures: string[] = [];
  const keys = Object.keys(record).sort();
  if (keys.join(',') !== 'alg,file,value') failures.push('INTEGRITY/ELECTRONASAR entry has unsupported fields');
  if (record['file'] !== EXPECTED_ASAR_INTEGRITY_FILE) {
    failures.push(`INTEGRITY/ELECTRONASAR file target must be ${EXPECTED_ASAR_INTEGRITY_FILE}`);
  }
  if (record['alg'] !== 'SHA256') failures.push('INTEGRITY/ELECTRONASAR algorithm must be SHA256');
  if (typeof record['value'] !== 'string' || !/^[a-f0-9]{64}$/.test(record['value'])) {
    failures.push('INTEGRITY/ELECTRONASAR digest must be 64 lowercase hexadecimal digits');
  }

  let expectedDigest: string;
  try {
    expectedDigest = createHash('SHA256').update(getRawHeader(input.asarPath).headerString).digest('hex');
  } catch {
    failures.push('app.asar header could not be read for integrity verification');
    return failures;
  }
  if (typeof record['value'] === 'string' && /^[a-f0-9]{64}$/.test(record['value']) && record['value'] !== expectedDigest) {
    failures.push('INTEGRITY/ELECTRONASAR digest does not match the app.asar header');
  }
  return failures;
};

/**
 * Read the Windows PE resource table with resedit and validate the payload
 * against the actual app.asar header with official @electron/asar tooling.
 */
export const verifyAsarIntegrityResource = (input: {
  readonly executablePath: string;
  readonly asarPath: string;
}): readonly string[] => {
  try {
    // Read resources without stripping or rewriting a valid Authenticode signature.
    // resedit otherwise refuses to parse signed PE files by default.
    const executable = resedit.NtExecutable.from(readFileSync(input.executablePath), { ignoreCert: true });
    const resources = resedit.NtExecutableResource.from(executable);
    const matches = resources.entries.filter(
      (entry) => entry.type === 'INTEGRITY' && entry.id === EXE_ASAR_INTEGRITY_RESOURCE,
    );
    if (matches.length !== 1) {
      return [`expected exactly one INTEGRITY/ELECTRONASAR resource, found ${matches.length}`];
    }
    return verifyAsarIntegrityPayload({ asarPath: input.asarPath, payload: matches[0]?.bin });
  } catch {
    return ['Windows executable integrity resource could not be read'];
  }
};

export interface PackagedAppPaths {
  readonly appRoot: string;
  readonly executable: string;
  readonly asarPath: string;
}

/** Where Forge puts a packaged app: out/<Name>-<platform>-<arch>. */
export const packagedAppPaths = (input: {
  readonly outDirectory: string;
  readonly appName: string;
  readonly platform?: string;
  readonly arch?: string;
}): PackagedAppPaths => {
  const appRoot = path.join(
    input.outDirectory,
    `${input.appName}-${input.platform ?? 'win32'}-${input.arch ?? 'x64'}`,
  );
  return {
    appRoot,
    executable: path.join(appRoot, `${input.appName}.exe`),
    asarPath: path.join(appRoot, 'resources', 'app.asar'),
  };
};

/** Reads the whole packaged app for reporting; the caller supplies the version of record. */
export const packagedManifest = (input: { readonly asarPath: string }): Record<string, unknown> =>
  JSON.parse(readAsarFileSync(input.asarPath, readAsarHeader(input.asarPath), PACKAGED_ENTRY_PATHS.manifest).toString('utf8')) as Record<string, unknown>;

/** Re-exported for the verification script's file-size reporting. */
export const fileSize = (file: string): number => (existsSync(file) ? statSync(file).size : 0);

export const readTextFile = (file: string): string => readFileSync(file, 'utf8');
