/**
 * Usage page: two clearly separated lanes.
 *
 * A. Local observed usage — existing UsageSummary only.
 * B. Provider-reported organization usage — provider records only, never added
 *    to lane A, never charted together with it.
 */

import { useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import type { DashboardSnapshot, ModelPricingSnapshot } from '../../shared/protocol.ts';
import {T3CodeGrokPanel} from '../components/T3CodeGrokPanel.tsx';
import type { DashboardRange } from '../../shared/ranges.ts';
import { rangeDays, rangeLabel } from '../../shared/ranges.ts';
import { PROVIDER_USAGE_NOT_ADDITIVE } from '../../shared/display.ts';
import { buildLocalUsageModel, buildProviderUsageLane, emptyLocalUsageNote, rangeExcludedNote } from '../../shared/usage.ts';
import type { SummaryTableRow } from '../../shared/usage.ts';
import { EmptyState, FieldValue, Notice, Panel } from '../components/primitives.tsx';
import { redactLabel, useAppearance } from '../appearance.tsx';
import { DonutSummary, HBarList } from '../components/charts.tsx';
import { ProviderLogo } from '../components/ProviderLogo.tsx';

type UsageTab = 'local' | 'provider';
type CostMode = 'source' | 'api';

const sourceCostText = (row: SummaryTableRow): string => {
  switch (row.costLabel) {
    case 'actual':
      return `$${row.actualCost.text} actual`;
    case 'estimated':
      return `$${row.estimatedCost.text} estimated`;
    default:
      return row.costLabel;
  }
};

const apiCostText = (row: SummaryTableRow): string => {
  const cost = row.apiEquivalentCost;
  if (!cost.priced || cost.estimate.state !== 'known') return 'not priced';
  return (cost.estimateBasis === 'midpoint_of_unresolved_tiers' ? '~$' : '$') + cost.estimate.text;
};

const apiCostTitle = (row: SummaryTableRow): string | undefined => {
  const cost = row.apiEquivalentCost;
  if (!cost.priced || cost.source === undefined) return undefined;
  const range =
    cost.minimum.state === 'known' && cost.maximum.state === 'known'
      ? cost.minimum.text === cost.maximum.text
        ? '$' + cost.minimum.text
        : '$' + cost.minimum.text + '–$' + cost.maximum.text
      : 'not available';
  const basis =
    cost.estimateBasis === 'midpoint_of_unresolved_tiers'
      ? 'Approximate midpoint of unresolved pricing tiers'
      : 'Fixed public API rates';
  return cost.source + ' · ' + basis + ' · Possible range ' + range + ' · rates ' + cost.pricingDate;
};

const SummaryTable = ({
  caption,
  rows,
  emptyTitle,
  costMode = 'source',
  showBrand = false,
  redactLabels = false,
}: {
  caption: string;
  rows: readonly SummaryTableRow[];
  emptyTitle: string;
  costMode?: CostMode;
  showBrand?: boolean;
  redactLabels?: boolean;
}): ReactElement => {
  if (rows.length === 0) return <EmptyState title={emptyTitle} />;
  return (
    <div className="table-wrap compact usage-table-wrap">
      <table>
        <colgroup>
          <col className="usage-col-group" />
          <col className="usage-col-total" />
          <col className="usage-col-input" />
          <col className="usage-col-output" />
          <col className="usage-col-cache-read" />
          <col className="usage-col-cache-write" />
          <col className="usage-col-cost" />
          <col className="usage-col-share" />
          <col className="usage-col-rows" />
        </colgroup>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Group</th>
            <th scope="col" className="num">Total</th>
            <th scope="col" className="num">Input</th>
            <th scope="col" className="num">Output</th>
            <th scope="col" className="num">Cache read</th>
            <th scope="col" className="num">Cache write</th>
            <th scope="col">{costMode === 'api' ? 'API equivalent' : 'Cost'}</th>
            <th scope="col" className="num">Share</th>
            <th scope="col" className="num">Rows</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              <th scope="row" className="row-label">
                <span className="identity-label">
                  {showBrand ? (
                    <ProviderLogo
                      modelKey={row.key}
                      source={row.apiEquivalentCost.source}
                      name={row.label}
                      fallback={row.label.slice(0, 1)}
                      size="sm"
                    />
                  ) : null}
                  {redactLabels ? redactLabel(row.label, true) : row.label}
                </span>
              </th>
              <td className="num" title={row.tokens.title}>{row.tokens.text}</td>
              <td className="num" title={row.input.title}>{row.input.text}</td>
              <td className="num" title={row.output.title}>{row.output.text}</td>
              <td className="num" title={row.cacheRead.title}>{row.cacheRead.text}</td>
              <td className="num" title={row.cacheWrite.title}>{row.cacheWrite.text}</td>
              <td
                className="usage-cost-cell"
                title={costMode === 'api' ? apiCostTitle(row) : undefined}
              >
                {costMode === 'api' ? apiCostText(row) : sourceCostText(row)}
              </td>
              <td className="num">{row.share.text}</td>
              <td className="num">{row.observations}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

const UsageTableDisclosure = ({
  title,
  rows,
  emptyTitle,
  defaultOpen = false,
  costMode = 'source',
  showBrand = false,
  redactLabels = false,
}: {
  title: string;
  rows: readonly SummaryTableRow[];
  emptyTitle: string;
  defaultOpen?: boolean;
  costMode?: CostMode;
  showBrand?: boolean;
  redactLabels?: boolean;
}): ReactElement => (
  <details className="usage-table-disclosure" open={defaultOpen}>
    <summary>
      <span>{title}</span>
      <small>{rows.length.toLocaleString('en-US')} rows</small>
    </summary>
    <SummaryTable caption={title} rows={rows} emptyTitle={emptyTitle} costMode={costMode} showBrand={showBrand} redactLabels={redactLabels} />
  </details>
);

export const UsagePage = ({snapshot,range,pricing,onRefreshPricing}:{
  snapshot:DashboardSnapshot;range:DashboardRange;
  pricing?:ModelPricingSnapshot;
  onRefreshPricing?:()=>Promise<void>;
}): ReactElement => {
  const [tab, setTab] = useState<UsageTab>('local');
  const { privacyRedaction } = useAppearance();
  const local = useMemo(() => buildLocalUsageModel(snapshot.localUsage, range), [snapshot, range]);
  const provider = useMemo(() => buildProviderUsageLane(snapshot.providerUsage, range), [snapshot, range]);
  const agentRows = useMemo(
    () =>
      local.agents.map((row) =>
        row.label.toLowerCase() === 'hermes'
          ? { ...row, label: 'Hermes (runtime)' }
          : row,
      ),
    [local.agents],
  );
  const usedModels = useMemo(
    () => local.models.filter((row) => row.rawValue.state === 'known' && row.rawValue.value > 0),
    [local.models],
  );

  return (
    <div className="page usage-page">
      <div className="tabs usage-tabs" role="tablist" aria-label="Usage lanes">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'local'}
          className={tab === 'local' ? 'tab active' : 'tab'}
          onClick={() => setTab('local')}
        >
          Local usage
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'provider'}
          className={tab === 'provider' ? 'tab active' : 'tab'}
          onClick={() => setTab('provider')}
        >
          Provider usage
        </button>
      </div>

      {tab === 'local' ? (
        <div className="page usage-local">
          <div className="pricing-status-inline">
            <span>
              API-equivalent estimates use official pinned rates first.
              {pricing?.checkedAt ? ' · Community cost map checked '+
                new Date(pricing.checkedAt).toLocaleString('en-IN') :
                ' · Community pricing unavailable or not yet checked'}
              {pricing?.state==='offline'?' (offline)':''}.
              Standard API-equivalent costs are calculated from measured token counts, not T3Code cost estimates or subscription charges. Unknown or incomplete rates remain unpriced.
            </span>
            {onRefreshPricing?<button type="button" onClick={()=>void onRefreshPricing()}>
              Refresh model prices
            </button>:null}
          </div>
          <T3CodeGrokPanel />
          <section className="usage-summary">
            <div className="usage-summary-head">
              <div>
                <h2>Local usage</h2>
                <p>{rangeLabel(range)} · {rangeDays(range)} days</p>
              </div>
              <span className="usage-observation-count">
                {local.headline.observations.toLocaleString('en-US')} observations
              </span>
            </div>

            <div className="usage-kpis">
              <article className="usage-kpi" data-accent="blue">
                <span className="usage-kpi-label">Total tokens</span>
                <strong title={local.headline.totalTokens.title}>{local.headline.totalTokens.text}</strong>
                <small>local usage</small>
              </article>
              <article className="usage-kpi" data-accent="violet">
                <span className="usage-kpi-label">Input</span>
                <strong title={local.headline.inputTokens.title}>{local.headline.inputTokens.text}</strong>
                <small>fresh input</small>
              </article>
              <article className="usage-kpi" data-accent="peach">
                <span className="usage-kpi-label">Output</span>
                <strong title={local.headline.outputTokens.title}>{local.headline.outputTokens.text}</strong>
                <small>generated output</small>
              </article>
              <article className="usage-kpi" data-accent="teal">
                <span className="usage-kpi-label">Cache read</span>
                <strong title={local.headline.cacheReadTokens.title}>{local.headline.cacheReadTokens.text}</strong>
                <small>{local.headline.cacheReadShare.text} share</small>
              </article>
            </div>

            {!local.hasData ? <Notice tone="unavailable">{emptyLocalUsageNote()}</Notice> : null}
            <Notice tone="unavailable">Streaming latency is unavailable. Collectors do not record time to first token, tokens per second, or a true percentile latency.</Notice>
            {local.skippedObservations > 0 ? (
              <p className="usage-quiet-note">{local.skippedObservations} duplicate-source rows skipped.</p>
            ) : null}
          </section>

          <div className="grid-2 usage-breakdowns">
            <Panel title="Usage by model" subtitle="Hover a segment for model details">
              <DonutSummary
                items={usedModels.map((row) => ({
                  key: row.key,
                  label: row.label,
                  value: row.rawValue,
                  tokens: row.tokens,
                  share: row.share,
                  agents: row.agents,
                  observations: row.observations,
                }))}
                title="Local usage by model"
                marker={(item) => (
                  <ProviderLogo
                    modelKey={item.key}
                    source={usedModels.find((row) => row.key === item.key)?.apiEquivalentCost.source}
                    name={item.label}
                    fallback={item.label.slice(0, 1)}
                    size="sm"
                  />
                )}
              />
            </Panel>
            <Panel title="By agent">
              <HBarList
                items={agentRows.map((row) => ({
                  key: row.key,
                  label: row.label,
                  value: row.rawValue,
                  tokens: row.tokens,
                  share: row.share,
                  agents: row.agents,
                  observations: row.observations,
                }))}
                emptyTitle="No agent rows"
              />
            </Panel>
          </div>

          <Panel title="Detailed usage" subtitle="Open only the breakdown you need">
            <div className="usage-table-disclosures">
              <UsageTableDisclosure title="By agent" rows={agentRows} emptyTitle="No agent rows in this range" defaultOpen />
              <UsageTableDisclosure title="By model" rows={usedModels} emptyTitle="No used models in this range" costMode="api" showBrand />
              <UsageTableDisclosure title="By project" rows={local.projects} emptyTitle="No project rows in this range" redactLabels={privacyRedaction} />
              <UsageTableDisclosure title="Sessions" rows={local.sessions} emptyTitle="No session rows in this range" costMode="api" redactLabels={privacyRedaction} />
            </div>
          </Panel>

          <div className="grid-2 usage-secondary">
            <Panel title="Cache">
              <dl className="def-list">
                {local.cache.map((row) => (
                  <div className="def-row" key={row.id}>
                    <dt>{row.label}</dt>
                    <dd><FieldValue label={row.note} field={row.value} /></dd>
                  </div>
                ))}
              </dl>
            </Panel>
            <Panel title="Source selection">
              {local.selections.length === 0 ? (
                <EmptyState title="No sources selected" />
              ) : (
                <ul className="source-list">
                  {local.selections.map((selection) => (
                    <li key={selection.agent}>
                      <span className="source-agent">{selection.agent}</span>
                      <span className="source-detail">
                        <code>{selection.selectedSourceId}</code>
                        {selection.skippedSourceIds.length > 0 ? <> · skipped <code>{selection.skippedSourceIds.join(', ')}</code></> : null}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </div>
        </div>
      ) : (
        <Panel
          title="Provider usage"
          subtitle={`${rangeLabel(range)} · ${provider.inRange.toLocaleString('en-US')} records`}
        >
          <Notice tone="neutral">{PROVIDER_USAGE_NOT_ADDITIVE}</Notice>
          {provider.outsideRange > 0 ? <p className="panel-foot">{rangeExcludedNote(provider.outsideRange)}</p> : null}
          {provider.rows.length === 0 ? (
            <EmptyState title="No provider usage in this range">
              Connect a supported provider to collect organization usage.
            </EmptyState>
          ) : (
            <div className="table-wrap compact usage-provider-table">
              <table>
                <caption>Provider organization usage</caption>
                <thead>
                  <tr>
                    <th scope="col">Provider</th>
                    <th scope="col">Period</th>
                    <th scope="col">Model</th>
                    <th scope="col">Service tier</th>
                    <th scope="col" className="num" title="Uncached input tokens as reported by the provider">Input</th>
                    <th scope="col" className="num" title="Provider-reported total input tokens, including cached input">Input + cache</th>
                    <th scope="col" className="num">Cache read</th>
                    <th scope="col" className="num">Cache write</th>
                    <th scope="col" className="num">Output</th>
                    <th scope="col" className="num">Total</th>
                    <th scope="col" className="num">Requests</th>
                    <th scope="col" className="num">Web search</th>
                  </tr>
                </thead>
                <tbody>
                  {provider.rows.map((row) => (
                    <tr key={row.key}>
                      <th scope="row">
                        <span className="identity-label">
                          <ProviderLogo providerName={row.provider} name={row.provider} fallback={row.provider.slice(0, 1)} size="sm" />
                          {row.provider}
                        </span>
                      </th>
                      <td>{row.periodText}</td>
                      <td><FieldValue field={row.model} /></td>
                      <td><FieldValue field={row.serviceTier} /></td>
                      <td className="num"><FieldValue field={row.inputUncached} /></td>
                      <td className="num"><FieldValue field={row.providerInputTotal} /></td>
                      <td className="num"><FieldValue field={row.cacheRead} /></td>
                      <td className="num"><FieldValue field={row.cacheWrite} /></td>
                      <td className="num"><FieldValue field={row.output} /></td>
                      <td className="num"><FieldValue field={row.total} /></td>
                      <td className="num"><FieldValue field={row.modelRequests} /></td>
                      <td className="num"><FieldValue field={row.webSearchRequests} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}
    </div>
  );
};
