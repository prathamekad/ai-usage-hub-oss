/**
 * Parsing ccusage JSON reports.
 *
 * ccusage emits several report shapes, all of which must be understood without
 * silently mis-reading them:
 *
 *  - unified:            { "daily": [ { agent, agents?, period, ... } ], "totals": {...} }
 *  - focused daily:      { "daily": [ { date, models|modelBreakdowns, costUSD|totalCost, ... } ], "totals": {...} }
 *  - focused session:    { "session": [ { period, metadata, ... } ], "totals": {...} }
 *  - session (focused):  { "sessions": [ { sessionId, messageCount, ... } ], "totals": {...} }   (hermes)
 *  - project grouped:    { "projects": { "<project>": [ ...daily rows... ] }, "totals": {...} } (--instances)
 *  - legacy:             { "type": "...", "data": [ ... ], "summary": {...} }
 *
 * Design rules:
 *  - numbers are only accepted when finite and non-negative; anything else is
 *    treated as "not provided" and reported as a diagnostic;
 *  - unknown/extra fields are ignored (forward compatibility with new ccusage
 *    releases), but a row with no recognizable period key is skipped and
 *    reported, so schema drift is visible instead of silently losing data;
 *  - `missingPricing` is preserved per model entry so cost can be recorded as
 *    "unknown" rather than "0".
 */

import { diagnostic } from '../types.ts';
import type { Diagnostic } from '../types.ts';

export interface ParsedModelUsage {
  readonly model: string;
  readonly input?: number;
  readonly output?: number;
  readonly reasoning?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly total?: number;
  readonly cost?: number;
  readonly missingPricing: boolean;
}

export interface ParsedRow {
  readonly periodKey: string;
  /** Agent name from unified reports; undefined in focused reports. */
  readonly agent?: string;
  readonly projectLabel?: string;
  readonly models: readonly ParsedModelUsage[];
  readonly modelsUsed: readonly string[];
  /** Row-level counters (covering all models of the row). */
  readonly rowInput?: number;
  readonly rowOutput?: number;
  readonly rowReasoning?: number;
  readonly rowCacheRead?: number;
  readonly rowCacheWrite?: number;
  readonly rowTotal?: number;
  readonly rowCost?: number;
  readonly lastActivity?: string;
  readonly messageCount?: number;
  /** Agents listed in the row's `metadata.agents` (unified reports). */
  readonly metadataAgents?: readonly string[];
}

export interface ParsedReport {
  readonly kind: 'daily' | 'session' | 'monthly' | 'weekly' | 'unknown';
  readonly rows: readonly ParsedRow[];
  readonly unpricedModels: readonly string[];
  readonly legacyShape: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

const ARRAY_KEYS: ReadonlyArray<{ key: string; kind: ParsedReport['kind'] }> = [
  { key: 'daily', kind: 'daily' },
  { key: 'session', kind: 'session' },
  { key: 'sessions', kind: 'session' },
  { key: 'monthly', kind: 'monthly' },
  { key: 'weekly', kind: 'weekly' },
  { key: 'data', kind: 'daily' },
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
};

const asString = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);

const countInvalidNumbers = (row: Record<string, unknown>, keys: readonly string[]): number => {
  let invalid = 0;
  for (const key of keys) {
    const value = row[key];
    if (value === undefined || value === null) continue;
    if (asNumber(value) === undefined) invalid += 1;
  }
  return invalid;
};

const NUMERIC_KEYS = [
  'inputTokens',
  'outputTokens',
  'cacheCreationTokens',
  'cacheReadTokens',
  'totalTokens',
  'reasoningOutputTokens',
  'cost',
  'costUSD',
  'totalCost',
  'messageCount',
];

const MODEL_CONTAINER_KEYS = ['modelBreakdowns', 'models', 'breakdown'];

/**
 * Extracts per-model entries from the various containers ccusage uses:
 *  - `modelBreakdowns`: array of { modelName, ... }
 *  - `models`:          map of name -> counters (codex focused reports)
 *  - `breakdown`:       legacy map of name -> counters
 */
const parseModelEntries = (row: Record<string, unknown>, diagnostics: Diagnostic[]): ParsedModelUsage[] => {
  const entries: ParsedModelUsage[] = [];
  for (const containerKey of MODEL_CONTAINER_KEYS) {
    const container = row[containerKey];
    if (container === undefined) continue;

    if (Array.isArray(container)) {
      for (const item of container) {
        if (!isRecord(item)) continue;
        const model = asString(item['modelName']) ?? asString(item['model']);
        if (!model) {
          diagnostics.push(diagnostic('warn', 'ccusage_model_entry_without_name', `Ignored a ${containerKey} entry without a model name.`));
          continue;
        }
        entries.push(modelUsage(model, item));
      }
      continue;
    }

    if (isRecord(container)) {
      for (const [model, item] of Object.entries(container)) {
        if (!isRecord(item)) continue;
        entries.push(modelUsage(model, item));
      }
    }
  }

  // A row may legitimately carry no per-model data; a single `modelsUsed` name
  // is enough to attribute it without inventing a split.
  if (entries.length === 0) {
    const used = row['modelsUsed'];
    if (Array.isArray(used) && used.length === 1 && typeof used[0] === 'string') {
      entries.push({
        model: used[0],
        input: asNumber(row['inputTokens']),
        output: asNumber(row['outputTokens']),
        reasoning: asNumber(row['reasoningOutputTokens']),
        cacheRead: asNumber(row['cacheReadTokens']),
        cacheWrite: asNumber(row['cacheCreationTokens']),
        total: asNumber(row['totalTokens']),
        cost: asNumber(row['totalCost']) ?? asNumber(row['costUSD']),
        missingPricing: false,
      });
    }
  }

  return entries;
};

const modelUsage = (model: string, item: Record<string, unknown>): ParsedModelUsage => ({
  model,
  input: asNumber(item['inputTokens']),
  output: asNumber(item['outputTokens']),
  reasoning: asNumber(item['reasoningOutputTokens']),
  cacheRead: asNumber(item['cacheReadTokens']),
  cacheWrite: asNumber(item['cacheCreationTokens']),
  total: asNumber(item['totalTokens']),
  cost: asNumber(item['cost']) ?? asNumber(item['costUSD']),
  missingPricing: item['missingPricing'] === true,
});

const parseRow = (
  raw: unknown,
  context: { projectLabel?: string; index: number },
  diagnostics: Diagnostic[],
): ParsedRow | undefined => {
  if (!isRecord(raw)) {
    diagnostics.push(diagnostic('warn', 'ccusage_row_not_object', `Skipped a report row that was not an object.`));
    return undefined;
  }

  const periodKey =
    asString(raw['period']) ??
    asString(raw['date']) ??
    asString(raw['month']) ??
    asString(raw['week']) ??
    asString(raw['sessionId']) ??
    asString(raw['session']) ??
    asString(raw['id']);
  if (!periodKey) {
    diagnostics.push(
      diagnostic('warn', 'ccusage_row_without_period', `Skipped a ${context.projectLabel ?? 'report'} row #${context.index} with no recognizable period key.`),
    );
    return undefined;
  }

  const invalidNumbers = countInvalidNumbers(raw, NUMERIC_KEYS);
  if (invalidNumbers > 0) {
    diagnostics.push(
      diagnostic(
        'warn',
        'ccusage_invalid_numeric_field',
        `Row ${periodKey} contained ${invalidNumbers} non-numeric usage field(s); they were treated as not provided.`,
      ),
    );
  }

  const modelsUsed = Array.isArray(raw['modelsUsed'])
    ? raw['modelsUsed'].filter((value): value is string => typeof value === 'string')
    : [];

  const metadata = isRecord(raw['metadata']) ? raw['metadata'] : undefined;

  return {
    periodKey,
    ...(asString(raw['agent']) === undefined ? {} : { agent: asString(raw['agent'])! }),
    ...(context.projectLabel === undefined ? {} : { projectLabel: context.projectLabel }),
    models: parseModelEntries(raw, diagnostics),
    modelsUsed,
    rowInput: asNumber(raw['inputTokens']),
    rowOutput: asNumber(raw['outputTokens']),
    rowReasoning: asNumber(raw['reasoningOutputTokens']),
    rowCacheRead: asNumber(raw['cacheReadTokens']),
    rowCacheWrite: asNumber(raw['cacheCreationTokens']),
    rowTotal: asNumber(raw['totalTokens']),
    rowCost: asNumber(raw['totalCost']) ?? asNumber(raw['costUSD']),
    ...(metadata && asString(metadata['lastActivity']) ? { lastActivity: asString(metadata['lastActivity'])! } : {}),
    ...(asNumber(raw['messageCount']) === undefined ? {} : { messageCount: asNumber(raw['messageCount'])! }),
    ...(metadata && Array.isArray(metadata['agents'])
      ? {
          metadataAgents: metadata['agents'].filter((value): value is string => typeof value === 'string'),
        }
      : {}),
  };
};

const extractUnpricedModels = (totals: unknown): string[] => {
  if (!isRecord(totals)) return [];
  const list = totals['unpricedModels'];
  if (!Array.isArray(list)) return [];
  return list.filter((value): value is string => typeof value === 'string');
};

/** Parses a ccusage JSON document (already-decoded value). */
export const parseReport = (value: unknown): ParsedReport => {
  const diagnostics: Diagnostic[] = [];
  if (!isRecord(value)) {
    return {
      kind: 'unknown',
      rows: [],
      unpricedModels: [],
      legacyShape: false,
      diagnostics: [diagnostic('error', 'ccusage_unexpected_root', 'Report root was not a JSON object.')],
    };
  }

  const legacyShape = typeof value['type'] === 'string' && Array.isArray(value['data']);
  if (legacyShape && isRecord(value['type']) === false) {
    diagnostics.push(
      diagnostic('info', 'ccusage_legacy_shape', 'Report used the legacy {type,data,summary} shape; fields were mapped best-effort.'),
    );
  }

  const rows: ParsedRow[] = [];
  let kind: ParsedReport['kind'] = 'unknown';

  for (const { key, kind: candidateKind } of ARRAY_KEYS) {
    const list = value[key];
    if (!Array.isArray(list)) continue;
    kind = candidateKind;
    list.forEach((item, index) => {
      const parsed = parseRow(item, { index }, diagnostics);
      if (parsed) rows.push(parsed);
    });
    break;
  }

  if (kind === 'unknown') {
    const projects = value['projects'];
    if (isRecord(projects)) {
      kind = 'daily';
      for (const [label, list] of Object.entries(projects)) {
        if (!Array.isArray(list)) continue;
        list.forEach((item, index) => {
          const parsed = parseRow(item, { projectLabel: label, index }, diagnostics);
          if (parsed) rows.push(parsed);
        });
      }
    }
  }

  if (kind === 'unknown') {
    diagnostics.push(
      diagnostic(
        'error',
        'ccusage_unrecognized_shape',
        `Unrecognized ccusage report shape (keys: ${Object.keys(value).slice(0, 8).join(', ')}).`,
      ),
    );
  }

  return {
    kind,
    rows,
    unpricedModels: extractUnpricedModels(value['totals'] ?? value['summary']),
    legacyShape,
    diagnostics,
  };
};

/** Parses raw stdout text, classifying empty/garbage output explicitly. */
export const parseReportText = (text: string): ParsedReport & { jsonError?: string } => {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return {
      kind: 'unknown',
      rows: [],
      unpricedModels: [],
      legacyShape: false,
      diagnostics: [diagnostic('error', 'ccusage_empty_output', 'ccusage produced no JSON output.')],
      jsonError: 'empty',
    };
  }
  try {
    const parsed = JSON.parse(stripBom(trimmed)) as unknown;
    return parseReport(parsed);
  } catch (error) {
    return {
      kind: 'unknown',
      rows: [],
      unpricedModels: [],
      legacyShape: false,
      diagnostics: [
        diagnostic(
          'error',
          'ccusage_invalid_json',
          `ccusage output was not valid JSON (${error instanceof Error ? error.message.slice(0, 120) : 'parse error'}).`,
        ),
      ],
      jsonError: 'invalid',
    };
  }
};

const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
