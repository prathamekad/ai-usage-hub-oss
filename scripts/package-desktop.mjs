/**
 * Await Electron Forge package on Node 24+.
 * The stock CLI uses commander parse() without awaiting the async action,
 * so the event loop can empty mid-packager and the process exits 0 with no out/.
 * Also verifies the artifact directory, because forge's api.package resolves void.
 *
 * Run with Node 24 LTS: the packager's extraction of the Electron runtime zip
 * (extract-zip@2.0.1 -> yauzl@2.10.0) deadlocks under Node v26.7.0.
 */
import fs from 'node:fs';
import path from 'node:path';
import { api } from '@electron-forge/core';

const origExit = process.exit.bind(process);
process.exit = (code) => {
  if (code && code !== 0) origExit(code);
};

const keepAlive = setInterval(() => {}, 1000);

const outIdx = process.argv.indexOf('--out');
const customOutDir = outIdx >= 0 && process.argv[outIdx + 1] ? path.resolve(process.argv[outIdx + 1]) : undefined;

try {
  await api.package({ interactive: false, ...(customOutDir ? { outDir: customOutDir } : {}) });
  // api.package resolves void (the PackageResult[] stays internal to forge's
  // CLI), so confirm the artifact directory instead of consuming a result.
  const outDir = customOutDir ?? path.resolve('out');
  const packaged = fs.existsSync(outDir)
    ? fs
        .readdirSync(outDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(outDir, entry.name))
    : [];
  if (packaged.length === 0) {
    console.error('Electron Forge finished without producing an output directory under out/');
    process.exitCode = 1;
  } else {
    console.log('Packaged:', packaged.join(', '));
  }
} finally {
  clearInterval(keepAlive);
}
