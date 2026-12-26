/**
 * Diagnostic CLI: verify the local store against ccusage's own reported totals.
 *
 * For every agent with stored data this runs the same ccusage daily report the
 * collector uses, adds up ccusage's own row-level `totalTokens` figures, and
 * compares them with the sum of the stored daily observations for that agent
 * (per-model records plus the aggregate/remainder record). A difference means
 * our normalization lost or invented tokens, so the command exits non-zero.
 *
 * Read-only: ccusage is invoked as a subprocess and nothing is written upstream.
 */

import { tmpdir } from 'node:os';
import path from 'node:path';
import { CcusageHistoryCollector } from '../collectors/ccusage/collector.ts';
import { runCommandDefault } from '../collectors/ccusage/invoke.ts';
import { parseReportText } from '../collectors/ccusage/parse.ts';
import { resolveHermesHomes, hermesHomeEnvValue } from '../collectors/hermes/discovery.ts';
import { openDatabase } from '../storage/db.ts';
import { loadObservations, selectPreferredObservations } from '../storage/query.ts';
import { resolveDataDir } from '../config.ts';
import { compareStoredTotals } from './verify-compare.ts';

const main = async (): Promise<number> => {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };

  const dbPath = flag('--db') ?? path.join(resolveDataDir(), 'usage.db');
  const timeZone = flag('--timezone') ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offline = args.includes('--offline');
  const executable = flag('--ccusage') ?? process.env['AI_USAGE_HUB_CCUSAGE'];
  if (!executable) {
    console.error('No ccusage executable: pass --ccusage <path> or set AI_USAGE_HUB_CCUSAGE.');
    return 2;
  }

  const collector = new CcusageHistoryCollector({
    executablePath: executable,
    ...(flag('--agents') === undefined ? {} : { agents: flag('--agents')!.split(',') }),
    offline,
  });

  // Discover which agents have data, exactly like a real collection run.
  const discovered = await collector.collect({ timeZone, runCommand: runCommandDefault });
  const agents = [...new Set(discovered.data.map((record) => record.agent))].sort();
  if (agents.length === 0) {
    console.log(`ccusage collection returned no agents (status=${discovered.status}).`);
    return 1;
  }

  const homes = resolveHermesHomes();
  const hermesHome = hermesHomeEnvValue(homes);
  const env: NodeJS.ProcessEnv = { ...process.env, ...(hermesHome === undefined ? {} : { HERMES_HOME: hermesHome }) };

  const handle = openDatabase({ file: dbPath, createDirectories: false });
  let mismatches = 0;
  try {
    const { selected } = selectPreferredObservations(loadObservations(handle.db, { grains: ['daily'] }));

    console.log(`db: ${dbPath}`);
    console.log(`agents: ${agents.join(', ')}`);
    console.log('');

    for (const agent of agents) {
      const reportArgs = [agent, 'daily', '--json', ...(offline ? ['--offline'] : []), '--timezone', timeZone];
      const result = await runCommandDefault(executable, reportArgs, { env, cwd: tmpdir(), timeoutMs: 120_000 });
      if (result.exitCode !== 0) {
        console.log(`${agent.padEnd(8)} ccusage report failed (exit ${result.exitCode ?? 'null'})`);
        mismatches += 1;
        continue;
      }
      const parsed = parseReportText(result.stdout);
      const ccusageRows = parsed.rows.filter((row) => row.rowTotal !== undefined);
      const ccusageTotal = ccusageRows.reduce((sum, row) => sum + (row.rowTotal ?? 0), 0);

      const forAgent = selected.filter((observation) => observation.agent === agent && observation.grain === 'daily');
      const sourceIds = [...new Set(forAgent.map((observation) => observation.sourceId))].sort();
      const stored = forAgent.filter((observation) => observation.sourceId === sourceIds[0]);
      const storedTotal = stored.reduce(
        (sum, observation) => sum + (observation.tokens.total.state === 'known' ? observation.tokens.total.value : 0),
        0,
      );
      const unknownTotals = stored.filter((observation) => observation.tokens.total.state !== 'known').length;

      const comparison = compareStoredTotals({
        comparable: sourceIds.length === 1 && sourceIds[0] === 'ccusage',
        ccusageTotal,
        storedTotal,
        unknownTotals,
      });

      if (comparison.verdict === 'not_comparable') {
        console.log(`${agent.padEnd(8)} stored from ${sourceIds.join(', ') || '(none)'} - ${comparison.label}`);
        continue;
      }
      if (comparison.failure) mismatches += 1;
      console.log(
        `${agent.padEnd(8)} days=${String(ccusageRows.length).padStart(4)} ccusage=${String(ccusageTotal).padStart(12)} stored=${String(storedTotal).padStart(12)} ${
          comparison.label
        }${comparison.detail === undefined ? '' : ` (${comparison.detail})`}`,
      );
    }
  } finally {
    handle.close();
  }

  console.log('');
  console.log(mismatches === 0 ? 'All comparable agents match ccusage.' : `${mismatches} mismatch(es) found.`);
  return mismatches === 0 ? 0 : 1;
};

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
