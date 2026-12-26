/**
 * ccusage report rows -> normalized usage records.
 *
 * ## Shapes
 * A report row (one day, or one session) contains row-level counters plus
 * per-model entries. We store:
 *   - one record per model entry (`model` known), carrying that model's counters
 *     and, when ccusage prices per model, that model's cost;
 *   - one aggregate record per row (`model` = not applicable) that carries the
 *     remainder the model entries do not cover, and the row-level cost.
 *
 * ## Why an aggregate record
 * Some agents' reports (Codex focused reports) carry a row-level cost but no
 * per-model cost. Distributing that cost across models would be fabrication, and
 * dropping it would lose the only trustworthy number. The aggregate record keeps
 * both truths separate, and the reporting layer uses a documented rule
 * ("aggregate cost wins for the row; per-model cost answers per-model
 * questions") so nothing is double counted.
 *
 * ## Provenance
 * ccusage parses the agents' own logs, so its counters are a faithful local
 * reconstruction: tokens are `reconstructed_local` with high confidence. Costs
 * it computes from pricing tables are `estimated`; a model ccusage could not
 * price is recorded as an *unknown* cost, never as 0.
 */

import { known, notApplicable, notProvided, unknown } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import { money, sumCosts } from '../../domain/cost.ts';
import type { CostValue } from '../../domain/cost.ts';
import { hashTelemetryFields } from '../../domain/ids.ts';
import { COLLECTOR_PRIORITY, naturalKey } from '../../domain/records.ts';
import type { ProjectIdentity, UsageRecord } from '../../domain/records.ts';
import { tokenCounts, withComputedTotal } from '../../domain/tokens.ts';
import type { TokenCounts } from '../../domain/tokens.ts';
import { shortHash } from '../../domain/ids.ts';
import type { Diagnostic } from '../types.ts';
import { diagnostic } from '../types.ts';
import type { ParsedModelUsage, ParsedReport, ParsedRow } from './parse.ts';

export const CCUSAGE_COLLECTOR_ID = 'ccusage';
export const CCUSAGE_SOURCE_ID = 'ccusage';

export interface CcusageNormalizeOptions {
  /** Agent for focused reports (`ccusage codex daily`), when the report omits it. */
  readonly agent: string;
  readonly recordedAt?: string;
  /** ccusage version string, recorded on the source for provenance. */
  readonly ccusageVersion?: string;
}

const metric = (value: number | undefined): Metric<number> =>
  value === undefined ? notProvided<number>() : known(value);

interface TokensAndCost {
  readonly tokens: TokenCounts;
  readonly cost: CostValue;
}

const tokensForModel = (entry: ParsedModelUsage, unpriced: boolean): TokenCounts =>
  withComputedTotal(
    tokenCounts({
      input: metric(entry.input),
      output: metric(entry.output),
      reasoning: metric(entry.reasoning),
      cacheRead: metric(entry.cacheRead),
      cacheWrite: metric(entry.cacheWrite),
      total: metric(entry.total),
    }),
  );

/**
 * Per-model cost.
 *
 * ccusage reports `missingPricing: true` (and, in row totals, lists the model
 * under `unpricedModels`) when it has no pricing entry. Such a model is charged
 * 0 in ccusage's own totals, so a 0 must never be stored as a known cost:
 *  - unpriced and no positive cost -> `unknown` (`missing_pricing`);
 *  - unpriced but a positive cost   -> kept as a known lower bound with low
 *    confidence, because ccusage may have priced part of the model's entries;
 *  - priced                         -> known, medium confidence.
 */
const modelCost = (entry: ParsedModelUsage, unpriced: boolean): CostValue => {
  const unpricedModel = entry.missingPricing === true || unpriced;
  if (unpricedModel) {
    if (entry.cost !== undefined && entry.cost > 0) {
      return money('estimated', known(entry.cost), 'estimated', 'low', { note: 'excludes_unpriced_models' });
    }
    return money('estimated', unknown<number>(), 'estimated', 'unknown', { note: 'missing_pricing' });
  }
  if (entry.cost !== undefined) {
    return money('estimated', known(entry.cost), 'estimated', 'medium', { note: 'ccusage calculated from pricing' });
  }
  return money('estimated', unknown<number>(), 'estimated', 'unknown', { note: 'per_model_cost_not_reported' });
};

/**
 * ccusage's project-grouped reports identify a project by a *label* (its own
 * instance/config name), not by a directory. We therefore hash the label and
 * mark the basis as `project_label` instead of pretending it is a path - a
 * future mapping step can join it with path-based identities.
 */
const projectForLabel = (label: string): ProjectIdentity => ({
  projectId: `ccu_${shortHash(label.toLowerCase(), 16)}`,
  label,
  basis: 'project_label',
});

const buildRecord = (
  options: CcusageNormalizeOptions,
  fields: {
    agent: string;
    model: Metric<string>;
    grain: UsageRecord['grain'];
    periodKey: string;
    projectLabel?: string;
    tokens: TokenCounts;
    estimatedCost: CostValue | null;
    lastActivity?: string;
    recordedAt?: string;
  },
): UsageRecord => {
  const recordedAt = fields.recordedAt ?? options.recordedAt ?? new Date().toISOString();
  const draft: UsageRecord = {
    sourceId: CCUSAGE_SOURCE_ID,
    collectorId: CCUSAGE_COLLECTOR_ID,
    collectorPriority: COLLECTOR_PRIORITY[CCUSAGE_COLLECTOR_ID],
    agent: fields.agent,
    provider: unknown<string>(),
    channel: notProvided<string>(),
    model: fields.model,
    account: notProvided<string>(),
    grain: fields.grain,
    periodKey: fields.periodKey,
    sessionId: fields.grain === 'session' ? known(fields.periodKey) : notProvided<string>(),
    project: fields.projectLabel === undefined ? null : projectForLabel(fields.projectLabel),
    tokens: fields.tokens,
    actualCost: null,
    estimatedCost: fields.estimatedCost,
    provenance: 'reconstructed_local',
    confidence: 'high',
    timestamps: {
      ...(fields.lastActivity === undefined ? {} : { endedAt: fields.lastActivity }),
      recordedAt,
    },
    rawHash: '',
  };
  return {
    ...draft,
    // Every normalized field whose change must rewrite the stored row is
    // hashed. ccusage records have no provider/channel/account identity of
    // their own (they are constants, not source facts), so the hash covers the
    // model, tokens, cost, project identity and the row's last-activity
    // timestamp. `recordedAt` is collection time and is deliberately excluded.
    rawHash: hashTelemetryFields({
      agent: draft.agent,
      grain: draft.grain,
      periodKey: draft.periodKey,
      model: draft.model,
      tokens: draft.tokens,
      estimatedCost: draft.estimatedCost,
      project: draft.project,
      endedAt: draft.timestamps.endedAt,
    }),
  };
};

const sumKnownValues = (values: Array<number | undefined>): number | undefined => {
  let total = 0;
  for (const value of values) {
    if (value === undefined) return undefined;
    total += value;
  }
  return total;
};

const remainderMetric = (
  rowValue: number | undefined,
  modelValues: Array<number | undefined>,
  diagnostics: Diagnostic[],
  label: string,
  periodKey: string,
): Metric<number> => {
  if (rowValue === undefined) return notProvided<number>();
  const modelSum = sumKnownValues(modelValues);
  if (modelSum === undefined) return unknown<number>();
  const remainder = rowValue - modelSum;
  if (remainder < 0) {
    diagnostics.push(
      diagnostic(
        'warn',
        'ccusage_negative_remainder',
        `Row ${periodKey}: row ${label} (${rowValue}) is smaller than the sum of its model entries (${modelSum}); the aggregate record leaves ${label} unknown.`,
      ),
    );
    return unknown<number>();
  }
  return known(remainder);
};

const hasNonZeroRemainder = (tokens: TokenCounts): boolean =>
  (['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'total'] as const).some((key) => {
    const value = tokens[key];
    return value.state === 'known' ? value.value !== 0 : true;
  });

/**
 * Normalizes a parsed report into usage records.
 */
export const normalizeReport = (
  report: ParsedReport,
  options: CcusageNormalizeOptions,
): { records: UsageRecord[]; diagnostics: Diagnostic[] } => {
  const records: UsageRecord[] = [];
  const diagnostics: Diagnostic[] = [...report.diagnostics];
  const unpriced = new Set(report.unpricedModels);

  for (const row of report.rows) {
    const agent = row.agent ?? options.agent;
    const grain: UsageRecord['grain'] = report.kind === 'session' ? 'session' : 'daily';

    const modelTokens: TokenCounts[] = [];
    for (const entry of row.models) {
      const tokens = tokensForModel(entry, unpriced.has(entry.model));
      modelTokens.push(tokens);
      records.push(
        buildRecord(options, {
          agent,
          model: known(entry.model),
          grain,
          periodKey: row.periodKey,
          ...(row.projectLabel === undefined ? {} : { projectLabel: row.projectLabel }),
          tokens,
          estimatedCost: modelCost(entry, unpriced.has(entry.model)),
          ...(row.lastActivity === undefined ? {} : { lastActivity: row.lastActivity }),
        }),
      );
    }

    // Remainders of the row's own counters, compared against the counters we
    // stored per model (not against the raw report fields), so that the record
    // totals always sum to the row total.
    const storedTotals = modelTokens.map((tokens) => (tokens.total.state === 'known' ? tokens.total.value : undefined));

    const aggregateTokens = withComputedTotal(
      tokenCounts({
        input: remainderMetric(row.rowInput, row.models.map((entry) => entry.input), diagnostics, 'input tokens', row.periodKey),
        output: remainderMetric(row.rowOutput, row.models.map((entry) => entry.output), diagnostics, 'output tokens', row.periodKey),
        reasoning: remainderMetric(
          row.rowReasoning,
          row.models.map((entry) => entry.reasoning),
          diagnostics,
          'reasoning tokens',
          row.periodKey,
        ),
        cacheRead: remainderMetric(
          row.rowCacheRead,
          row.models.map((entry) => entry.cacheRead),
          diagnostics,
          'cache read tokens',
          row.periodKey,
        ),
        cacheWrite: remainderMetric(
          row.rowCacheWrite,
          row.models.map((entry) => entry.cacheWrite),
          diagnostics,
          'cache write tokens',
          row.periodKey,
        ),
        total: remainderMetric(row.rowTotal, storedTotals, diagnostics, 'total tokens', row.periodKey),
      }),
    );

    // A row total larger than the sum of its parts means the source counts
    // tokens its own per-model breakdown never attributes (observed with
    // opencode). The remainder is preserved in the aggregate record, and the
    // anomaly is reported so it is visible instead of silently absorbed.
    const totalRemainder = aggregateTokens.total;
    const componentRemainders = [aggregateTokens.input, aggregateTokens.output, aggregateTokens.cacheRead, aggregateTokens.cacheWrite];
    if (
      totalRemainder.state === 'known' &&
      totalRemainder.value > 0 &&
      componentRemainders.every((metric) => metric.state === 'known' && metric.value === 0)
    ) {
      diagnostics.push(
        diagnostic(
          'info',
          'ccusage_unattributed_total_remainder',
          `Row ${row.periodKey}: the reported total exceeds the sum of the token counters by ${totalRemainder.value}; kept as an unattributed remainder.`,
        ),
      );
    }

    const aggregateCost = aggregateCostFor(row, unpriced, diagnostics);

    const needsAggregate =
      aggregateCost !== null || (row.models.length > 0 && hasNonZeroRemainder(aggregateTokens));
    if (!needsAggregate) continue;

    records.push(
      buildRecord(options, {
        agent,
        model: notApplicable<string>(),
        grain,
        periodKey: row.periodKey,
        ...(row.projectLabel === undefined ? {} : { projectLabel: row.projectLabel }),
        tokens: aggregateTokens,
        estimatedCost: aggregateCost,
        ...(row.lastActivity === undefined ? {} : { lastActivity: row.lastActivity }),
      }),
    );
  }

  return { records, diagnostics };
};

/**
 * The aggregate record's cost:
 *  - `null` when the row reported no cost at all;
 *  - the row-level cost when ccusage gives one, with two important exceptions
 *    that keep "unpriced" from looking like "free":
 *      * the row contains models ccusage could not price and the row cost is 0
 *        -> the amount is recorded as *unknown* (`missing_pricing`), because
 *           ccusage charges unpriced usage at 0 in its totals;
 *      * the row cost is positive but excludes unpriced models
 *        -> recorded as a known lower bound noted `excludes_unpriced_models`
 *           with low confidence;
 *  - when the row has no row-level cost, the sum of the model costs (noted
 *    `sum_of_model_costs`) so per-model pricing is not lost.
 */
const aggregateCostFor = (row: ParsedRow, unpriced: Set<string>, diagnostics: Diagnostic[]): CostValue | null => {
  const rowHasUnpricedModels = row.models.some((entry) => entry.missingPricing || unpriced.has(entry.model));

  if (row.rowCost !== undefined) {
    if (rowHasUnpricedModels && row.rowCost === 0) {
      return money('estimated', unknown<number>(), 'estimated', 'unknown', { note: 'missing_pricing' });
    }
    if (rowHasUnpricedModels) {
      return money('estimated', known(row.rowCost), 'estimated', 'low', { note: 'excludes_unpriced_models' });
    }
    const note = row.models.some((entry) => entry.cost === undefined) ? 'row_total_includes_unpriced_models' : 'row_total';
    return money('estimated', known(row.rowCost), 'estimated', 'medium', { note });
  }
  if (row.models.length === 0) return null;
  const perModel = row.models.map((entry) => modelCost(entry, unpriced.has(entry.model)));
  const priced = perModel.filter((cost) => cost.amount.state === 'known');
  if (priced.length === 0) {
    if (!rowHasUnpricedModels) return null;
    return money('estimated', unknown<number>(), 'estimated', 'unknown', { note: 'missing_pricing' });
  }
  const summed = sumCosts('estimated', 'USD', priced);
  if (summed.amount.state !== 'known') {
    diagnostics.push(
      diagnostic('warn', 'ccusage_cost_sum_incomplete', `Row ${row.periodKey}: per-model costs were only partially known.`),
    );
  }
  return { ...summed, note: 'sum_of_model_costs' };
};

/** Natural key for a normalized ccusage record (exposed for tests). */
export const ccusageRecordKey = (record: UsageRecord): string => naturalKey(record);
