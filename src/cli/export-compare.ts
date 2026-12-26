/**
 * Anonymized compare export CLI (`ai-usage-hub-compare/v1`).
 *
 * Usage:
 *   node src/cli/export-compare.ts [--db <path>] [--days <n>] [--from YYYY-MM-DD]
 *                                  [--to YYYY-MM-DD] [--out <path>]
 *
 * Reads the local usage store read-only and writes the report to `--out`, or
 * to stdout. Exits 1 with a message on stderr when arguments are invalid, the
 * store cannot be read, or the output fails the PII check.
 */

import { writeFileSync } from 'node:fs';
import { loadConfig } from '../config.ts';
import { formatDateKey } from '../domain/grain.ts';
import {
  buildCompareReport,
  loadSensitiveIdentifiers,
  openUsageStoreReadOnly,
  resolveCompareRange,
  serializeCompareReport,
} from '../application/export-compare.ts';

interface ExportArgs {
  dbPath?: string;
  days?: number;
  from?: string;
  to?: string;
  out?: string;
}

const VALUE_FLAGS: Readonly<Record<string, (args: ExportArgs, value: string) => void>> = {
  '--db': (args, value) => (args.dbPath = value),
  '--days': (args, value) => (args.days = /^\d+$/.test(value) ? Number(value) : Number.NaN),
  '--from': (args, value) => (args.from = value),
  '--to': (args, value) => (args.to = value),
  '--out': (args, value) => (args.out = value),
};

const parseArgs = (argv: readonly string[]): ExportArgs => {
  const args: ExportArgs = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] ?? '';
    const value = argv[index + 1];
    const apply = VALUE_FLAGS[flag];
    if (apply === undefined) throw new Error(`unknown argument ${flag}`);
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    apply(args, value);
  }
  return args;
};

const main = (): number => {
  try {
    const args = parseArgs(process.argv.slice(2));
    const config = loadConfig({}, args.dbPath === undefined ? {} : { dbPath: args.dbPath });
    const now = new Date();
    const range = resolveCompareRange(args, formatDateKey(now.getTime(), config.timezone));
    const db = openUsageStoreReadOnly(config.dbPath);
    let output: string;
    try {
      const report = buildCompareReport(db, { range, now, ...(config.timezone === undefined ? {} : { timeZone: config.timezone }) });
      output = serializeCompareReport(report, loadSensitiveIdentifiers(db));
    } finally {
      db.close();
    }
    if (args.out === undefined) process.stdout.write(output);
    else writeFileSync(args.out, output, 'utf8');
    return 0;
  } catch (error) {
    process.stderr.write(`export-compare: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
};

process.exitCode = main();
