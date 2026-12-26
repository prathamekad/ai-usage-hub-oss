/**
 * Display helpers for the D1 shell. Unavailable values stay labels, never 0.
 */

import { describeMetric, sumMetrics } from '../../domain/availability.ts';
import type { Metric } from '../../domain/availability.ts';
import type { TokenCounts } from '../../domain/tokens.ts';

export const PROVIDER_USAGE_NOT_ADDITIVE =
  'Provider-reported usage is not additive to local agent history.';

export const PROVIDER_USAGE_DISCLAIMER = PROVIDER_USAGE_NOT_ADDITIVE;

export const BILLING_INVOICE_COST_SEPARATE =
  'Invoices and cost reports stay separate. They are never totaled together.';

export const BILLING_SEPARATION_COPY = BILLING_INVOICE_COST_SEPARATE;

/** Page and section copy that tests assert on directly. */
export const LOCAL_USAGE_SECTION_TITLE = 'Local observed usage';
export const PROVIDER_USAGE_SECTION_TITLE = 'Provider-reported organization usage';
export const COST_REPORTS_SECTION_TITLE = 'Provider cost reports';
export const INVOICES_SECTION_TITLE = 'Invoices';

/**
 * Daily and session rows describe the same work at different resolutions; the
 * Usage page shows them in separate tables and never adds them together.
 */
export const GRAIN_SEPARATION_NOTE =
  'Daily rows and session rows describe the same usage at different resolutions and are never summed together.';

/** D4 Settings page copy, kept here so the page and its tests share one source. */
export const SETTINGS_SECTIONS = [
  'General',
  'Background refresh',
  'Credentials',
  'Alerts',
  'Data & diagnostics',
  'About',
] as const;

/**
 * Pause/Resume lives in the tray and in this process only. The persisted
 * setting is whether the app starts refreshing at launch, which is a different
 * decision, so the page says so explicitly.
 */
export const SETTINGS_PAUSE_NOTE =
  'Pause/Resume from the tray applies to this running process only. It is not the persisted start setting.';

export const SETTINGS_CREDENTIAL_NOTE =
  'Credential entry opens in an isolated native window. Stored values are never displayed; only source and connection status return to the dashboard.';

export const SETTINGS_NO_BALANCE_COPY =
  'No provider balance has been observed yet. A provider balance must be collected before its threshold can be configured.';

export const SETTINGS_ABOUT_COPY =
  'AI Usage Hub is local-first. Usage history stays in your own data directory on this machine, and the app only reaches the network to collect usage from the providers you configured.';

/**
 * D5 data retention copy, shown where the data directory is. The installer and
 * its uninstaller never touch this directory, so the only way to remove local
 * data is for the user to do it themselves — which is what this says.
 */
export const SETTINGS_DATA_RETENTION_COPY =
  'Uninstalling AI Usage Hub removes the application but keeps local usage data, settings and app-stored credentials. Users can remove the data directory manually if they want all local data deleted.';

export const formatMetricDisplay = (metric: Metric<number | string>): string => {
  if (metric.state !== 'known') return describeMetric(metric);
  return typeof metric.value === 'number' ? metric.value.toLocaleString('en-US') : metric.value;
};

export const localTokenTotals = (
  rows: readonly { readonly tokens: TokenCounts }[],
): { total: Metric<number>; input: Metric<number>; output: Metric<number> } => ({
  total: sumMetrics(rows.map((row) => row.tokens.total)),
  input: sumMetrics(rows.map((row) => row.tokens.input)),
  output: sumMetrics(rows.map((row) => row.tokens.output)),
});

export interface LocalCostDisplay {
  readonly label: 'actual' | 'estimated' | 'not provided' | 'unknown' | 'n/a';
  readonly text: string;
}

export const localCostDisplay = (
  input:
    | readonly { readonly estimatedCostUsd: Metric<number>; readonly actualCostUsd: Metric<number> }[]
    | { readonly byAgent: readonly { readonly estimatedCostUsd: Metric<number>; readonly actualCostUsd: Metric<number> }[] },
): LocalCostDisplay => {
  const rows = 'byAgent' in input ? input.byAgent : input;
  const actual = sumMetrics(rows.map((row) => row.actualCostUsd));
  const estimated = sumMetrics(rows.map((row) => row.estimatedCostUsd));
  if (actual.state === 'known') return { label: 'actual', text: `$${actual.value.toFixed(4)}` };
  if (estimated.state === 'known') return { label: 'estimated', text: `$${estimated.value.toFixed(4)}` };
  if (actual.state === 'not_applicable' || estimated.state === 'not_applicable') {
    return { label: 'n/a', text: 'n/a' };
  }
  if (actual.state === 'unknown' || estimated.state === 'unknown') {
    return { label: 'unknown', text: 'unknown' };
  }
  return { label: 'not provided', text: 'not provided' };
};
