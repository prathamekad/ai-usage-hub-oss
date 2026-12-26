#!/usr/bin/env node
/**
 * Unified `ai-usage-hub` command.
 *
 * `collect`, `summary`, `export-compare` and `web` run the existing entrypoints as child processes
 * because each one reads argv and executes on import. No shell is involved.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatDoctorReport, runDoctor, webUnsupportedReason } from './doctor.ts';

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const HELP = `ai-usage-hub - local-first AI usage telemetry

Usage: ai-usage-hub <command> [options]

Commands:
  collect   Read local sources into the database
              --db <path>  --ccusage <path>  --offline  --timezone <IANA>
              --agents claude,codex  --no-hermes  --json
  summary   Print stored usage
              --db <path>  --from YYYY-MM-DD  --to YYYY-MM-DD
              --agent <name>  --grain daily|session  --json
  export-compare
            Write an anonymized ai-usage-hub-compare/v1 report
              --db <path>  --days <n>  --from YYYY-MM-DD  --to YYYY-MM-DD
              --out <path>
  web       Open the local dashboard on 127.0.0.1 (Windows x64 only)
  doctor    Check that this machine is ready
              --data-dir <path>  --json

Options:
  -h, --help     Show this help
  -v, --version  Show the version`;

const readVersion = (): string =>
  (JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string }).version;

const runScript = (script: string, args: readonly string[], cwd?: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PACKAGE_ROOT, script), ...args], { cwd, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });

const web = (args: readonly string[]): Promise<number> => {
  if (args.length > 0) throw new Error(`web takes no options: ${args.join(' ')}`);
  const reason = webUnsupportedReason(process.platform, process.arch);
  if (reason !== undefined) throw new Error(reason);
  // start-web.mjs resolves the project from its working directory.
  return runScript('scripts/start-web.mjs', [], PACKAGE_ROOT);
};

const doctor = async (args: string[]): Promise<number> => {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean' }, 'data-dir': { type: 'string' } } });
  const dataDir = values['data-dir'];
  const report = await runDoctor({ packageRoot: PACKAGE_ROOT, ...(dataDir === undefined ? {} : { dataDir }) });
  console.log(values.json ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
  return report.ok ? 0 : 1;
};

const main = async (argv: readonly string[]): Promise<number> => {
  const [command, ...args] = argv;
  // Checked before dispatch so `collect --help` never starts a collection.
  if (command === undefined || command === 'help' || argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    return 0;
  }
  switch (command) {
    case '--version':
    case '-v':
      console.log(readVersion());
      return 0;
    case 'collect':
      return runScript('src/cli/collect.ts', args);
    case 'summary':
      return runScript('src/cli/summary.ts', args);
    case 'export-compare':
      return runScript('src/cli/export-compare.ts', args);
    case 'web':
      return web(args);
    case 'doctor':
      return doctor(args);
    default:
      console.error(`Unknown command: ${command}\n\n${HELP}`);
      return 1;
  }
};

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
