/**
 * Overview page: the locked Option B composition over the existing read model.
 * Data semantics remain unchanged and non-additive across lanes.
 */
import { useMemo } from 'react';
import type { ReactElement } from 'react';
import type { DashboardSnapshot } from '../../shared/protocol.ts';
import type { DashboardRange, RangePresetId } from '../../shared/ranges.ts';
import { RANGE_PRESETS, rangeDays, rangeLabel } from '../../shared/ranges.ts';
import { buildOverviewModel } from '../../shared/overview.ts';
import { buildOverviewDeltas } from '../../shared/overview-deltas.ts';
import { PROVIDER_USAGE_NOT_ADDITIVE } from '../../shared/display.ts';
import { formatSystemStamp } from '../../shared/common.ts';
import { timeOfDayGreeting } from '../../shared/greeting.ts';
import { composeAgentTokenParts } from '../../shared/token-composition.ts';
import { estimateMagnitude, relativePercent } from '../../shared/cost-bars.ts';
import { EmptyState, Notice, Panel, StatusChip } from '../components/primitives.tsx';
import type { CollectorRunEvidence } from '../../shared/collector-health.ts';
import { AdaptiveOverviewUsageChart } from '../components/OverviewUsageChart.tsx';
import { overviewUsageChartMode } from '../../shared/chart-axis.ts';
import { MetricDelta } from '../components/MetricDelta.tsx';
import { HeroArt } from '../components/HeroArt.tsx';
import { ProviderLogo } from '../components/ProviderLogo.tsx';
import { TokenCompositionBar } from '../components/TokenCompositionBar.tsx';

type OverviewTargetPage = 'usage' | 'providers' | 'billing' | 'settings';

interface OverviewPageProps {
  readonly snapshot: DashboardSnapshot;
  readonly priorSnapshot?: DashboardSnapshot;
  readonly range: DashboardRange;
  readonly preset: RangePresetId;
  readonly customFrom: string;
  readonly customTo: string;
  readonly customError?: string;
  readonly refreshLabel: string;
  readonly refreshDisabled: boolean;
  readonly onPresetChange: (id: RangePresetId) => void;
  readonly onCustomChange: (from: string, to: string) => void;
  readonly onRefresh: () => void;
  readonly onNavigate: (page: OverviewTargetPage) => void;
  readonly onInspectRun?: (run: CollectorRunEvidence) => void;
}

export const OverviewPage = ({
  snapshot,
  priorSnapshot,
  range,
  preset,
  customFrom,
  customTo,
  customError,
  refreshLabel,
  refreshDisabled,
  onPresetChange,
  onCustomChange,
  onRefresh,
  onNavigate,
  onInspectRun,
}: OverviewPageProps): ReactElement => {
  const model = useMemo(() => buildOverviewModel(snapshot, range), [snapshot, range]);
  const deltas = useMemo(() => buildOverviewDeltas(snapshot, priorSnapshot), [snapshot, priorSnapshot]);
  const previousPeriodLabel = preset === 'today'
    ? 'yesterday'
    : 'previous ' + rangeDays(range) + ' days';
  const apiProviderCards = model.providerCards.filter((card) => card.kind === 'api');
  const activeProviderCards = apiProviderCards.filter((card) => {
    const successfulRun =
      card.latestCollection !== undefined &&
      ['ok', 'partial', 'empty'].includes(card.latestCollection.status);
    const hasKnownLane =
      card.quotaLane.state === 'known' ||
      card.balanceLane.state === 'known' ||
      card.providerUsageLane.state === 'known' ||
      card.billingLane.state === 'known';
    return successfulRun || hasKnownLane;
  });
  const observedProviders = activeProviderCards.length;
  const usageChartMode = overviewUsageChartMode(model.daily.length);
  const usageChartLabel =
    usageChartMode === 'bars'
      ? 'Daily'
      : usageChartMode === 'bars_average'
        ? 'Daily + 7d avg'
        : 'Calendar';
  const recentRuns = useMemo(
    () =>
      [...snapshot.collection.runs]
        .sort((a, b) => (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt))
        .slice(0, 5),
    [snapshot],
  );
  const alertRuns = recentRuns.filter(
    (run) => run.status !== 'ok' && run.status !== 'unavailable',
  ).slice(0, 3);
  const greeting = timeOfDayGreeting(new Date().getHours());
  const composition = useMemo(() => composeAgentTokenParts(snapshot.localUsage.byAgent), [snapshot]);
  const costMax = model.modelCosts.reduce((max, row) => {
    const value = estimateMagnitude(row.estimate.text);
    return value === undefined ? max : Math.max(max, value);
  }, 0);

  return (
    <div className="page overview-page">
      <section className="overview-hero" aria-label="AI Usage Hub overview">
        <div className="overview-hero-copy">
          <span className="overview-kicker">AI Usage Hub</span>
          <div className="overview-hero-title-row">
            <h2>{greeting}</h2>
            <div className="hero-actions">
              <label className="hero-range-select">
                <span className="sr-only">Date range</span>
                <select value={preset} onChange={(event) => onPresetChange(event.target.value as RangePresetId)}>
                  {RANGE_PRESETS.map((entry) => (
                    <option key={entry.id} value={entry.id}>{entry.label}</option>
                  ))}
                </select>
              </label>
              <button className="primary hero-refresh" type="button" disabled={refreshDisabled} onClick={onRefresh}>
                {refreshLabel}
              </button>
            </div>
          </div>
          <p>
            Track local AI usage, provider state and costs in one calm workspace.
            Every lane stays separate and evidence-first.
          </p>
          {preset === 'custom' ? (
            <div className="hero-custom-range">
              <label>
                From
                <input type="date" value={customFrom} onChange={(event) => onCustomChange(event.target.value, customTo)} />
              </label>
              <label>
                To
                <input type="date" value={customTo} onChange={(event) => onCustomChange(customFrom, event.target.value)} />
              </label>
              {customError === undefined ? null : <span className="error-text">{customError}</span>}
            </div>
          ) : null}
        </div>
        <div className="overview-hero-art" aria-hidden="true">
          <HeroArt />
        </div>
      </section>

      <div className="cards overview-kpis">
        <article className="card metric-card" data-accent="blue">
          <div className="metric-icon" aria-hidden="true">↗</div>
          <div className="card-label">Total usage</div>
          <div className="card-value" title={model.totalTokens.title}>{model.totalTokens.text}</div>
          <div className="card-meta">local tokens</div>
          <MetricDelta delta={deltas.total} period={previousPeriodLabel} />
        </article>
        <article className="card metric-card" data-accent="violet">
          <div className="metric-icon" aria-hidden="true">◫</div>
          <div className="card-label">Cache-read tokens</div>
          <div className="card-value" title={model.cacheReadTokens.title}>{model.cacheReadTokens.text}</div>
          <div className="card-meta">{model.cacheReadShare.text} cache-read share</div>
          <MetricDelta delta={deltas.cacheShare} period={previousPeriodLabel} />
        </article>
        <article
          className="card metric-card cost-card"
          data-accent="teal"
          title={
            model.apiEquivalentCost.unpricedModels.length === 0
              ? 'Approximate public API-equivalent cost. Unresolved tiered prices use the midpoint of their published range; this is not actual billing.'
              : 'Approximate priced subtotal. Unpriced models: ' + model.apiEquivalentCost.unpricedModels.join(', ')
          }
        >
          <div className="metric-icon" aria-hidden="true">$</div>
          <div className="card-label">
            {model.apiEquivalentCost.complete
              ? 'Estimated API-equivalent cost'
              : 'Estimated priced API subtotal'}
          </div>
          <div className="card-value cost-range">
            {model.apiEquivalentCost.estimate.state === 'known'
              ? (model.apiEquivalentCost.estimateBasis === 'midpoint_of_unresolved_tiers' ? '~' : '')
                + model.apiEquivalentCost.estimate.text
              : model.apiEquivalentCost.estimate.text}
          </div>
          <div className="card-meta">
            {model.apiEquivalentCost.minimum.text === model.apiEquivalentCost.maximum.text
              ? model.apiEquivalentCost.coverage.text + ' coverage · rates ' + model.apiEquivalentCost.pricingDate
              : 'Range ' + model.apiEquivalentCost.minimum.text + '–' + model.apiEquivalentCost.maximum.text
                + ' · ' + model.apiEquivalentCost.coverage.text + ' coverage'}
          </div>
          <div className="cost-actual-line">Actual: <strong>{model.actualCost.text}</strong></div>
          <MetricDelta delta={deltas.estimatedCost} period={previousPeriodLabel} />
        </article>
        <article className="card metric-card" data-accent="peach">
          <div className="metric-icon" aria-hidden="true">◎</div>
          <div className="card-label">Active providers</div>
          <div className="card-value">{observedProviders} / {apiProviderCards.length}</div>
          <div className="card-meta">with collection evidence</div>
          <MetricDelta delta={deltas.providers} period={previousPeriodLabel} />
        </article>
      </div>

      <Notice tone="neutral">
        Local figures cover agent history only. {PROVIDER_USAGE_NOT_ADDITIVE}
      </Notice>

      <Panel title="Token composition" subtitle="Fresh input, output and cache-read from local agent history">
        <TokenCompositionBar composition={composition} />
        <p className="composition-share">Cache-read share of the input side: {model.cacheReadShare.text}</p>
      </Panel>

      <div className="overview-main-grid">
        <Panel
          title="Usage Overview"
          subtitle={rangeLabel(range) + ' · ' + rangeDays(range) + ' days · ' + model.dailyDaysWithObservation + ' with observations'}
          actions={<span className="mini-tab active">{usageChartLabel}</span>}
        >
          <AdaptiveOverviewUsageChart
            points={model.daily}
            knownMax={model.dailyKnownMax}
            title="Local tokens by day"
          />
        </Panel>

        <Panel
          title="Estimated cost by model"
          subtitle={'API-equivalent · rates ' + model.apiEquivalentCost.pricingDate}
          actions={<button className="text-action" type="button" onClick={() => onNavigate('usage')}>View usage →</button>}
        >
          {model.modelCosts.length === 0 ? (
            <EmptyState title="No priced models in this range" />
          ) : (
            <ul className="model-cost-list">
              {model.modelCosts.map((row) => {
                const tiered = row.estimateBasis === 'midpoint_of_unresolved_tiers';
                const costText = (tiered ? '~' : '') + row.estimate.text;
                const rangeText =
                  row.minimum.text === row.maximum.text
                    ? row.minimum.text
                    : row.minimum.text + '–' + row.maximum.text;
                const basisText = tiered
                  ? 'midpoint estimate of unresolved pricing tiers'
                  : 'fixed public API rates';
                const width = relativePercent(estimateMagnitude(row.estimate.text), costMax);
                return (
                  <li
                    key={row.key}
                    className="model-cost-row"
                    title={[row.source, 'Possible range ' + rangeText, basisText]
                      .filter(Boolean)
                      .join(' · ')}
                  >
                    <ProviderLogo source={row.source} modelKey={row.key} name={row.label} fallback={row.label.slice(0, 1)} size="sm" />
                    <span className="model-cost-copy">
                      <span className="model-cost-name">{row.label}</span>
                      <span className="cost-basis" data-basis={row.estimateBasis}>{tiered ? 'Tier estimate' : 'Fixed rate'}</span>
                      {width === undefined ? (
                        <span className="cost-compare-missing">Magnitude unavailable</span>
                      ) : (
                        <span className="cost-compare-track" aria-hidden="true">
                          <span className="cost-compare-fill" data-basis={row.estimateBasis} style={{ width: width + '%' }} />
                        </span>
                      )}
                    </span>
                    <strong>{costText}</strong>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      </div>

      <Panel
        title="Providers"
        subtitle="Connected provider data"
        actions={<button className="text-action" type="button" onClick={() => onNavigate('providers')}>View all →</button>}
      >
        {activeProviderCards.length === 0 ? (
          <EmptyState title="No connected provider data yet">
            Open Providers to connect an API integration, then refresh.
          </EmptyState>
        ) : (
          <ul className="provider-strip compact-provider-strip">
            {activeProviderCards.map((card) => {
              const usageText =
                card.providerUsageLane.state === 'known'
                  ? card.providerUsage.inRange.toLocaleString('en-US') + ' records'
                  : card.providerUsageLane.state === 'no_data'
                    ? 'No data'
                    : 'Unavailable';
              const billingRows = card.billing.costReportsInRange + card.billing.invoicesInRange;
              const billingText =
                billingRows > 0
                  ? billingRows.toLocaleString('en-US') + ' records'
                  : card.billingLane.state === 'known'
                    ? 'No data'
                    : card.billingLane.state === 'no_data'
                      ? 'No data'
                      : 'Unavailable';
              return (
                <li key={card.id} className="provider-tile">
                  <div className="provider-tile-head">
                    <ProviderLogo integrationId={card.id} name={card.name} fallback={card.name.slice(0, 1)} />
                    <div>
                      <span className="health-name">{card.name}</span>
                      <StatusChip
                        tone={card.latestCollection?.tone ?? 'unavailable'}
                        title={card.latestCollection?.finishedAtText}
                      >
                        {card.latestCollection?.statusText ?? 'no data'}
                      </StatusChip>
                    </div>
                  </div>
                  <div className="provider-mini-metrics">
                    <span title={card.providerUsageLane.text}>usage <strong>{usageText}</strong></span>
                    <span title={card.billingLane.text}>billing <strong>{billingText}</strong></span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      <div className="overview-bottom-grid">
        <Panel
          title="Recent Activity"
          actions={<button className="text-action" type="button" onClick={() => onNavigate('providers')}>View all →</button>}
        >
          <ul className="activity-list">
            {recentRuns.length === 0 ? (
              <li className="activity-empty">No collection runs yet.</li>
            ) : recentRuns.map((run) => (
              <li key={run.sourceId + ':' + run.startedAt}>
                <button type="button" className="activity-inspect" onClick={() => onInspectRun?.(run)}>
                <span className="activity-dot" data-status={run.status} aria-hidden="true" />
                <span className="activity-copy">
                  <strong>{run.sourceId}</strong>
                  <span className="activity-status" data-status={run.status}>{run.status}</span>
                </span>
                <time className="activity-time">{formatSystemStamp(run.finishedAt ?? run.startedAt)}</time>
                </button>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel title="Alerts" actions={<span className={alertRuns.length > 0 ? 'alert-count active' : 'alert-count'}>{alertRuns.length} active</span>}>
          {alertRuns.length === 0 ? (
            <div className="all-clear">
              <span className="all-clear-icon" aria-hidden="true">✓</span>
              <div className="all-clear-copy">
                <strong>All systems clear</strong>
                <p>No recent error or partial collection runs.</p>
              </div>
              <span className="all-clear-state">Healthy</span>
            </div>
          ) : (
            <ul className="alert-list">
              {alertRuns.map((run) => (
                <li key={run.sourceId + ':' + run.startedAt}>
                  <span aria-hidden="true">!</span>
                  <div>
                    <strong>{run.sourceId}</strong>
                    <p>{run.status} · {formatSystemStamp(run.finishedAt ?? run.startedAt)}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Quick Actions">
          <div className="quick-actions">
            <button className="quick-action-card primary" type="button" disabled={refreshDisabled} onClick={onRefresh}>
              <strong>{refreshLabel}</strong>
              <span>Sync latest data</span>
            </button>
            <button className="quick-action-card" type="button" onClick={() => onNavigate('usage')}>
              <strong>View usage</strong>
              <span>Inspect tokens and models</span>
            </button>
            <button className="quick-action-card" type="button" onClick={() => onNavigate('providers')}>
              <strong>Manage providers</strong>
              <span>Connections and status</span>
            </button>
            <button className="quick-action-card" type="button" onClick={() => onNavigate('settings')}>
              <strong>Settings</strong>
              <span>App and collection options</span>
            </button>
          </div>
        </Panel>
      </div>

      {model.skippedObservations > 0 ? (
        <p className="overview-footnote">
          {model.skippedObservations} duplicate-source rows were skipped by the source-precedence rule and are counted once, not summed.
        </p>
      ) : null}
    </div>
  );
};
