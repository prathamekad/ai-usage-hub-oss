/**
 * Diagnostic CLI: read the local store and print usage summaries.
 *
 * Usage:
 *   node src/cli/summary.ts [--db <path>] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *                           [--agent <name>] [--grain daily|session] [--json]
 */

import { describeMetric } from '../domain/availability.ts';
import { loadConfig } from '../config.ts';
import { openDatabase } from '../storage/db.ts';
import { summarize } from '../storage/query.ts';
import { loadProviderState } from '../storage/provider-query.ts';
import { loadBillingRecords } from '../storage/billing-query.ts';
import { loadProviderUsageRecords } from '../storage/provider-usage-query.ts';
import type { ObservationFilter } from '../storage/query.ts';
import type { Grain } from '../domain/grain.ts';
import { describeProvenance } from '../domain/provenance.ts';
import { formatBalanceLine, formatBillingLine, formatProviderUsageLine, formatQuotaLine, ANTHROPIC_USAGE_SECTION, OPENAI_USAGE_SECTION, XAI_HISTORICAL_COST_SECTION } from './format-provider-state.ts';

const parseArgs = (argv: readonly string[]): { dbPath?: string; filter: ObservationFilter; json: boolean } => {
  const filter: ObservationFilter = {};
  let dbPath: string | undefined;
  let json = false;
  const agents: string[] = [];
  const grains: Grain[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index];
    switch (arg) {
      case '--db':
        dbPath = next();
        break;
      case '--from': {
        const value = next();
        if (value) Object.assign(filter, { from: value });
        break;
      }
      case '--to': {
        const value = next();
        if (value) Object.assign(filter, { to: value });
        break;
      }
      case '--agent': {
        const value = next();
        if (value) agents.push(value);
        break;
      }
      case '--grain': {
        const value = next();
        if (value === 'daily' || value === 'session' || value === 'monthly' || value === 'weekly') grains.push(value);
        break;
      }
      case '--json':
        json = true;
        break;
      default:
        break;
    }
  }

  return {
    ...(dbPath === undefined ? {} : { dbPath }),
    filter: {
      ...filter,
      ...(agents.length > 0 ? { agents } : {}),
      ...(grains.length > 0 ? { grains } : {}),
    },
    json,
  };
};

const main = (): number => {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig({}, args.dbPath === undefined ? {} : { dbPath: args.dbPath });
  const handle = openDatabase({ file: config.dbPath, createDirectories: false });

  try {
    const summary = summarize(handle.db, args.filter);
    const providerState = loadProviderState(handle.db);
    const billing = loadBillingRecords(handle.db);
    const providerUsage = loadProviderUsageRecords(handle.db);
    if (args.json) {
      console.log(JSON.stringify({ summary, providerState, billing, providerUsage }, null, 2));
      return 0;
    }

    console.log(`AI Usage Hub - stored summary (${config.dbPath})`);
    console.log(`  generated: ${summary.generatedAt}`);
    console.log('');

    const printRows = (title: string, rows: typeof summary.byAgent): void => {
      console.log(`${title}:`);
      if (rows.length === 0) {
        console.log('  (no observations)');
        console.log('');
        return;
      }
      for (const row of rows) {
        const credits = row.credits.state === 'known' ? ` credits=${formatCredits(row.credits.value)}` : '';
        console.log(
          `  ${row.key.padEnd(28)} total=${describeMetric(row.tokens.total).padStart(14)} cache-read=${describeMetric(row.tokens.cacheRead).padStart(14)} est.cost=${formatCost(row.estimatedCostUsd)}${credits} obs=${row.observations}`,
        );
      }
      console.log('');
    };

    printRows('By agent (daily grain)', summary.byAgent);
    printRows('By day', summary.byDay);
    printRows('By model (top 20)', summary.byModel.slice(0, 20));
    printRows('By project (top 20)', summary.byProject.slice(0, 20));
    printRows('By session (top 10)', summary.bySession.slice(0, 10));
    if ([...summary.byAgent, ...summary.bySession].some((row) => row.credits.state === 'known')) {
      console.log('Credits are Kiro settlement units, reported separately and never converted to or added into USD.');
      console.log('');
    }

    console.log('Cache metrics:');
    console.log(`  cache-read share        : ${describeMetric(summary.cache.cacheReadShare)}`);
    console.log(`  fresh input             : ${describeMetric(summary.cache.freshInput)}`);
    console.log(`  effective uncached input: ${describeMetric(summary.cache.effectiveUncachedInput)}`);
    console.log(`  cache write/read ratio  : ${describeMetric(summary.cache.cacheWriteToReadRatio)}`);
    console.log('');
    console.log('Sources:');
    for (const selection of summary.selections) {
      console.log(
        `  ${selection.agent.padEnd(12)} ${selection.selectedSourceId}${selection.skippedSourceIds.length > 0 ? ` (skipped ${selection.skippedSourceIds.join(', ')} = ${summary.skippedObservations} rows)` : ''}`,
      );
    }
    console.log('');
    console.log(`Provenance note: stored token counters are labelled ${describeProvenance('reconstructed_local')} for ccusage-sourced rows and ${describeProvenance('exact_local')} for Hermes direct reads.`);
    console.log('');
    console.log('Provider quota (latest):');
    if (providerState.quotas.length === 0) {
      console.log('  (none stored — ChatGPT/Claude/Grok consumer subscription usage is not available)');
    } else {
      for (const snapshot of providerState.quotas) {
        console.log(`  ${formatQuotaLine(snapshot)}`);
      }
    }
    console.log('Provider balance (latest, native units):');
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
    return 0;
  } finally {
    handle.close();
  }
};

const formatCost = (metric: { state: string; value?: number }): string =>
  metric.state === 'known' && typeof metric.value === 'number' ? `$${metric.value.toFixed(4)}` : describeMetric(metric as never);

/** Kiro credits in their own unit; never prefixed with `$`. */
const formatCredits = (value: number): string => value.toFixed(4);

process.exitCode = main();
