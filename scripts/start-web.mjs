import { spawn } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const packagedExe = path.join(root, 'out', 'AI Usage Hub-win32-x64', 'AI Usage Hub.exe');
const packagedAsar = path.join(root, 'out', 'AI Usage Hub-win32-x64', 'resources', 'app.asar');

const run = (command, args, env = process.env) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal) {
        reject(new Error('process terminated by signal ' + signal));
        return;
      }
      resolve(code ?? 1);
    });
  });

const newestMtime = async (target) => {
  const info = await stat(target);
  if (!info.isDirectory()) return info.mtimeMs;
  let newest = info.mtimeMs;
  for (const entry of await readdir(target, { withFileTypes: true })) {
    const child = path.join(target, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, await newestMtime(child));
    else newest = Math.max(newest, (await stat(child)).mtimeMs);
  }
  return newest;
};

const exists = async (target) => {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
};

const buildCode = await run(process.execPath, [path.join(root, 'scripts', 'build-web.mjs')]);
if (buildCode !== 0) process.exit(buildCode);

const sourceInputs = [
  path.join(root, 'src'),
  path.join(root, 'forge.config.ts'),
  path.join(root, 'webpack.main.config.ts'),
  path.join(root, 'webpack.renderer.config.ts'),
  path.join(root, 'webpack.rules.ts'),
  path.join(root, 'package.json'),
  path.join(root, 'package-lock.json'),
];

let packageRequired = !(await exists(packagedExe)) || !(await exists(packagedAsar));
if (!packageRequired) {
  const asarMtime = (await stat(packagedAsar)).mtimeMs;
  for (const input of sourceInputs) {
    if (await exists(input)) {
      if ((await newestMtime(input)) > asarMtime) {
        packageRequired = true;
        break;
      }
    }
  }
}

if (packageRequired) {
  const packageCode = await run(process.execPath, [path.join(root, 'scripts', 'package-desktop.mjs')]);
  if (packageCode !== 0) process.exit(packageCode);
}

const exitCode = await run(packagedExe, [], {
  ...process.env,
  AI_USAGE_HUB_WEB: '1',
});
process.exit(exitCode);
