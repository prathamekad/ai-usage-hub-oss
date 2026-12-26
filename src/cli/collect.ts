/**
 * Diagnostic CLI: run the history collectors, ingest into the local store, and
 * print a compact report.
 *
 * Collection orchestration lives in application/collect.ts so the desktop
 * runtime cannot drift from this CLI. This file only parses flags and formats
 * output.
 *
 * Usage:
 *   node src/cli/collect.ts [--db <path>] [--ccusage <path>] [--offline]
 *                           [--timezone <IANA>] [--agents claude,codex]
 *                           [--no-hermes] [--json]
 */

import { createProductionCollectorContext, createProductionRegistry } from '../application/collector-registry.ts';
import { runCollection } from '../application/collect.ts';
import { loadConfig } from '../config.ts';
import { openDatabase } from '../storage/db.ts';
import { describeMetric, known, notProvided } from '../domain/availability.ts';
import type { Metric } from '../domain/availability.ts';
import { cacheMetrics } from '../metrics/cache.ts';
import type { Diagnostic } from '../collectors/types.ts';
import { formatBalanceLine, formatBillingLine, formatProviderUsageLine, formatQuotaLine, ANTHROPIC_USAGE_SECTION, OPENAI_USAGE_SECTION, XAI_HISTORICAL_COST_SECTION } from './format-provider-state.ts';

interface CliArgs {
  dbPath?: string;
  ccusagePath?: string;
  offline?: boolean;
  timezone?: string;
  agents?: string[];
  hermesEnabled?: boolean;
  json: boolean;
}

const parseArgs = (argv: readonly string[]): CliArgs => {
  const args: CliArgs = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    switch (arg) {
      case '--db':
        args.dbPath = next();
        break;
      case '--ccusage':
        args.ccusagePath = next();
        break;
      case '--offline':
        args.offline = true;
        break;
      case '--timezone':
        args.timezone = next();
        break;
      case '--agents':
        args.agents = (next() ?? '').split(',').map((value) => value.trim()).filter((value) => value.length > 0);
        break;
      case '--no-hermes':
        args.hermesEnabled = false;
        break;
      case '--json':
        args.json = true;
        break;
      default:
        if (arg !== undefined && arg.startsWith('--')) {
          throw new Error(`Unknown option: ${arg}`);
        }
    }
  }
  return args;
};

const printDiagnostics = (diagnostics: readonly Diagnostic[]): void => {
  for (const entry of diagnostics) {
    const prefix = entry.level === 'error' ? 'ERROR' : entry.level === 'warn' ? 'WARN ' : 'INFO ';
    console.log(`  ${prefix} [${entry.code}] ${entry.message}`);
  }
};

const main = async (): Promise<number> => {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(
    {},
    {
      ...(args.dbPath === undefined ? {} : { dbPath: args.dbPath }),
      ...(args.ccusagePath === undefined ? {} : { ccusagePath: args.ccusagePath }),
      ...(args.offline === undefined ? {} : { offline: args.offline }),
      ...(args.timezone === undefined ? {} : { timezone: args.timezone }),
      ...(args.agents === undefined ? {} : { agents: args.agents }),
      ...(args.hermesEnabled === undefined ? {} : { hermesEnabled: args.hermesEnabled }),
    },
  );

  const handle = openDatabase({ file: config.dbPath });
  console.log(`AI Usage Hub - collection run`);
  console.log(`  database: ${config.dbPath}`);
  console.log(`  timezone: ${config.timezone ?? 'system default'}`);
  console.log(`  offline : ${config.offline}`);
  console.log('');

  try {
    const registry = createProductionRegistry(config);
    const collected = await runCollection({
      db: handle.db,
      registry,
      context: createProductionCollectorContext(config),
    });
    const { report, summary, providerState, billing, providerUsage, diagnostics } = collected;

    for (const row of report) {
      const collector = registry.all().find((entry) => entry.id === row.collector);
      console.log(`Collector: ${row.collector} v${collector?.version ?? '?'} - ${collector?.description ?? ''}`);
      const extra = diagnostics.find((entry) => entry.collector === row.collector);
      printDiagnostics(extra?.entries ?? []);
      console.log(
        `  status=${row.status} records=${row.records} inserted=${row.inserted} updated=${row.updated} unchanged=${row.unchanged}${
          row.deleted !== 0 || collector?.kind === 'history' ? ` deleted=${row.deleted}` : ''
        }`,
      );
      console.log('');
    }

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            report,
            summary,
            providerState,
            billing,
            providerUsage,
          },
          null,
          2,
        ),
      );
    } else {
      console.log('Stored usage (preferred source per agent):');
      console.log('  agent        input        output      reasoning   cache-read    cache-write   total         est. cost');
      for (const row of summary.byAgent) {
        console.log(
          `  ${row.key.padEnd(12)} ${formatMetric(row.tokens.input).padStart(12)} ${formatMetric(row.tokens.output).padStart(12)} ${formatMetric(row.tokens.reasoning).padStart(12)} ${formatMetric(row.tokens.cacheRead).padStart(13)} ${formatMetric(row.tokens.cacheWrite).padStart(13)} ${formatMetric(row.tokens.total).padStart(13)} ${formatCost(row.estimatedCostUsd).padStart(10)}`,
        );
      }
      console.log('');
      console.log('Cache metrics (all stored daily observations):');
      const overall = cacheMetrics({
        input: sumOf(summary.byAgent.map((row) => row.tokens.input)),
        output: sumOf(summary.byAgent.map((row) => row.tokens.output)),
        reasoning: sumOf(summary.byAgent.map((row) => row.tokens.reasoning)),
        cacheRead: sumOf(summary.byAgent.map((row) => row.tokens.cacheRead)),
        cacheWrite: sumOf(summary.byAgent.map((row) => row.tokens.cacheWrite)),
        total: sumOf(summary.byAgent.map((row) => row.tokens.total)),
      });
      console.log(
        `  cache-read share: ${percentOf(overall.cacheReadShare)} | fresh input: ${describeMetric(overall.freshInput)} | effective uncached input: ${describeMetric(overall.effectiveUncachedInput)}`,
      );
      if (summary.selections.length > 0) {
        console.log('');
        console.log('Source selection:');
        for (const selection of summary.selections) {
          console.log(
            `  ${selection.agent.padEnd(10)} -> ${selection.selectedSourceId}${selection.skippedSourceIds.length > 0 ? ` (skipped: ${selection.skippedSourceIds.join(', ')})` : ''}`,
          );
        }
      }
      console.log('');
      console.log('Provider quota (latest snapshots, not mixed with token history):');
      if (providerState.quotas.length === 0) {
        console.log('  (none stored)');
      } else {
        for (const snapshot of providerState.quotas) {
          console.log(`  ${formatQuotaLine(snapshot)}`);
        }
      }
      console.log('Provider balance (latest snapshots, native units):');
      if (providerState.balances.length === 0) {
        console.log('  (none stored)');
      } else {
        for (const snapshot of providerState.balances) {
          console.log(`  ${formatBalanceLine(snapshot)}`);
        }
      }
      console.log('xAI API team billing (invoices; PAID rows are provider-billed; not Grok consumer subscription usage):');
      if (billing.length === 0) {
        console.log('  (none stored)');
      } else {
        for (const record of billing.filter((entry) => entry.billingKind === 'invoice')) {
          console.log(`  ${formatBillingLine(record)}`);
        }
      }
      console.log(`${XAI_HISTORICAL_COST_SECTION}:`);
      const xaiCosts = billing.filter((entry) => entry.billingKind === 'cost_report' && entry.provider === 'xAI');
      if (xaiCosts.length === 0) {
        console.log('  (none stored)');
      } else {
        for (const record of xaiCosts) {
          console.log(`  ${formatBillingLine(record)}`);
        }
      }
      console.log('OpenAI API organization costs (daily cost report; not ChatGPT consumer usage; not a finalized invoice):');
      const openaiCosts = billing.filter((entry) => entry.billingKind === 'cost_report' && entry.provider === 'OpenAI');
      if (openaiCosts.length === 0) {
        console.log('  (none stored)');
      } else {
        for (const record of openaiCosts) {
          console.log(`  ${formatBillingLine(record)}`);
        }
      }
      console.log('Anthropic API organization costs (daily cost report; not Claude subscription usage):');
      console.log('  Note: Priority Tier costs are excluded by the provider cost endpoint.');
      const anthropicCosts = billing.filter((entry) => entry.billingKind === 'cost_report' && entry.provider === 'Anthropic');
      if (anthropicCosts.length === 0) {
        console.log('  (none stored)');
      } else {
        for (const record of anthropicCosts) {
          console.log(`  ${formatBillingLine(record)}`);
        }
      }
      console.log(`${OPENAI_USAGE_SECTION}:`);
      const openaiUsage = providerUsage.filter((entry) => entry.provider === 'OpenAI');
      if (openaiUsage.length === 0) {
        console.log('  (none stored)');
      } else {
        for (const record of openaiUsage) {
          console.log(`  ${formatProviderUsageLine(record)}`);
        }
      }
      console.log(`${ANTHROPIC_USAGE_SECTION}:`);
      const anthropicUsage = providerUsage.filter((entry) => entry.provider === 'Anthropic');
      if (anthropicUsage.length === 0) {
        console.log('  (none stored)');
      } else {
        for (const record of anthropicUsage) {
          console.log(`  ${formatProviderUsageLine(record)}`);
        }
      }
    }
    return 0;
  } finally {
    handle.close();
  }
};

const sumOf = (values: readonly Metric<number>[]): Metric<number> => {
  if (values.length === 0) return notProvided<number>();
  let total = 0;
  for (const value of values) {
    if (value.state !== 'known') return { state: value.state } as Metric<number>;
    total += value.value;
  }
  return known(total);
};

const formatMetric = (metric: Metric<number>): string =>
  metric.state === 'known' ? metric.value.toLocaleString('en-US') : describeMetric(metric);

const formatCost = (metric: Metric<number>): string =>
  metric.state === 'known' ? `$${metric.value.toFixed(4)}` : describeMetric(metric);

const percentOf = (metric: Metric<number>): string =>
  metric.state === 'known' ? `${(metric.value * 100).toFixed(1)}%` : describeMetric(metric);

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
