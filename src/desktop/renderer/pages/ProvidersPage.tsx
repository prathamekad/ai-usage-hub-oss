/**
 * Providers page: integration catalog + collected provider evidence.
 *
 * Connection state comes only from the credential vault or explicit local
 * collection evidence. Collected lanes remain independent and fail closed.
 */
import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import type {
  CredentialStatus,
  DashboardSnapshot,
  DesktopCredentialName,
  DesktopSettingsV1,
} from '../../shared/protocol.ts';
import type { DashboardRange } from '../../shared/ranges.ts';
import { ProviderSyncHealthPanel } from '../components/ProviderSyncHealthPanel.tsx';
import { ApiAccountsPanel } from '../components/ApiAccountsPanel.tsx';
import { buildProviderSyncOverview } from '../../shared/provider-sync-health.ts';
import { rangeLabel } from '../../shared/ranges.ts';
import {
  CAPABILITY_LABELS,
  PROVIDER_INTEGRATIONS,
} from '../../shared/integrations.ts';
import type {
  IntegrationCapability,
  ProviderIntegrationDefinition,
} from '../../shared/integrations.ts';
import { buildProviderCards, laneField } from '../../shared/providers.ts';
import type { ProviderCard } from '../../shared/providers.ts';
import { ProviderLogo } from '../components/ProviderLogo.tsx';
import { EmptyState, FieldValue, Notice, Panel, StatusChip } from '../components/primitives.tsx';

const SOURCE_LABELS: Record<CredentialStatus['source'], string> = {
  session: 'Session only',
  app_store: 'Encrypted app vault',
  environment: 'Environment',
  missing: 'Missing',
};

const mergeCredentialStatus = (
  current: readonly CredentialStatus[],
  next: CredentialStatus,
): readonly CredentialStatus[] => {
  const index = current.findIndex((entry) => entry.name === next.name);
  if (index < 0) return [...current, next];
  return current.map((entry) => entry.name === next.name ? next : entry);
};

const capabilityTone = (capability: IntegrationCapability): string =>
  capability === 'local_history'
    ? 'local'
    : capability === 'billing'
      ? 'billing'
      : capability === 'provider_usage'
        ? 'usage'
        : capability;

const latestRunFor = (
  snapshot: DashboardSnapshot,
  sourceIds: readonly string[],
): DashboardSnapshot['collection']['runs'][number] | undefined => {
  const allowed = new Set(sourceIds);
  return snapshot.collection.runs.find((run) => allowed.has(run.sourceId));
};

const connectionLabel = (
  integration: ProviderIntegrationDefinition,
  credential: CredentialStatus | undefined,
  snapshot: DashboardSnapshot,
): { text: string; tone: 'ok' | 'warn' | 'unavailable' | 'bad' } => {
  if (integration.support === 'not_supported') return { text: 'Not supported', tone: 'unavailable' };
  if (integration.support === 'adapter_required') return { text: 'Adapter required', tone: 'unavailable' };
  if (integration.support === 'local_detected') {
    const run = latestRunFor(snapshot, integration.sourceIds);
    if (run === undefined) return { text: 'Not detected', tone: 'unavailable' };
    if (run.status === 'ok' || run.status === 'partial' || run.status === 'empty') {
      return { text: 'Detected', tone: run.status === 'partial' ? 'warn' : 'ok' };
    }
    return { text: 'Unavailable', tone: 'warn' };
  }
  if (credential?.configured !== true) return { text: 'Needs credential', tone: 'warn' };
  const health = buildProviderSyncOverview(snapshot,[credential]).providers.find((entry)=>entry.id===integration.id);
  switch (health?.outcome) {
    case 'ok': return {text:'Reporting observed',tone:'ok'};
    case 'empty': return {text:'Reports empty',tone:'unavailable'};
    case 'partial': return {text:'Partially reported',tone:'warn'};
    case 'error': return {text:'Collection error',tone:'bad'};
    case 'unavailable': return {text:'Reports unavailable',tone:'warn'};
    case 'stale': return {text:'Reports stale',tone:'warn'};
    case 'no_recent_run': return {text:'Configured · not verified',tone:'warn'};
    default: return {text:'Configured · not verified',tone:'warn'};
  }
};

const ProviderCardPanel = ({ card }: { card: ProviderCard }): ReactElement => (
  <Panel
    title={card.name}
    subtitle="Collected provider evidence"
  >
    <div className="provider-detail-brand">
      <ProviderLogo integrationId={card.id} name={card.name} fallback={card.name.slice(0, 1)} />
      <span>{card.name}</span>
    </div>
    <dl className="def-list">
      <div className="def-row">
        <dt>Latest collection</dt>
        <dd>
          {card.latestCollection === undefined ? (
            <FieldValue field={{ state: 'no_data', text: 'no collection run recorded' }} />
          ) : (
            <>
              <StatusChip tone={card.latestCollection.tone}>{card.latestCollection.statusText}</StatusChip>{' '}
              <span className="muted">{card.latestCollection.finishedAtText}</span>
            </>
          )}
        </dd>
      </div>
      <div className="def-row">
        <dt>Quota</dt>
        <dd><FieldValue label={card.quotaLane.text} field={laneField(card.quotaLane)} /></dd>
      </div>
      <div className="def-row">
        <dt>Balance</dt>
        <dd><FieldValue label={card.balanceLane.text} field={laneField(card.balanceLane)} /></dd>
      </div>
      <div className="def-row">
        <dt>Provider usage</dt>
        <dd>
          <FieldValue
            label={card.providerUsageLane.text}
            field={
              card.providerUsageLane.state === 'known'
                ? { state: 'known', text: card.providerUsage.inRange + ' in range / ' + card.providerUsage.records + ' stored' }
                : laneField(card.providerUsageLane)
            }
          />
        </dd>
      </div>
      <div className="def-row">
        <dt>Billing</dt>
        <dd>
          {card.billing.costReports + card.billing.invoices === 0 ? (
            <FieldValue field={laneField(card.billingLane)} />
          ) : (
            <span>
              cost reports: <strong>{card.billing.costReportsInRange}</strong> · invoices:{' '}
              <strong>{card.billing.invoicesInRange}</strong> in range
            </span>
          )}
        </dd>
      </div>
    </dl>

    {card.quotas.length > 0 ? (
      <div className="table-wrap compact">
        <table>
          <caption>Latest quota snapshots · provider-native units</caption>
          <thead>
            <tr>
              <th>Window</th><th>Unit</th><th>Mode</th><th className="num">Allowance</th>
              <th className="num">Consumed</th><th className="num">Remaining</th><th>Observed</th>
            </tr>
          </thead>
          <tbody>
            {card.quotas.map((quota, index) => (
              <tr key={card.id + '-quota-' + index}>
                <th>{quota.windowKind}</th>
                <td>{quota.unit}</td>
                <td><FieldValue field={quota.limitMode} /></td>
                <td className="num"><FieldValue field={quota.allowance} /></td>
                <td className="num"><FieldValue field={quota.consumed} /></td>
                <td className="num"><FieldValue field={quota.remaining} /></td>
                <td>{quota.observedAtText}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ) : null}

    {card.balances.length > 0 ? (
      <div className="table-wrap compact">
        <table>
          <caption>Latest balance snapshots · native settlement units</caption>
          <thead><tr><th>Kind</th><th className="num">Balance</th><th>Unit</th><th>Observed</th></tr></thead>
          <tbody>
            {card.balances.map((balance, index) => (
              <tr key={card.id + '-balance-' + index}>
                <th>{balance.balanceKind}</th>
                <td className="num"><FieldValue field={balance.balance} /></td>
                <td>{balance.currency}</td>
                <td>{balance.observedAtText}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ) : null}

    {card.note === undefined ? null : <p className="panel-foot">{card.note}</p>}
  </Panel>
);

interface ProvidersPageProps {
  readonly snapshot: DashboardSnapshot;
  readonly range: DashboardRange;
  readonly onRefresh: () => Promise<void>;
}

export const ProvidersPage = ({ snapshot, range, onRefresh }: ProvidersPageProps): ReactElement => {
  const cards = useMemo(
    () => buildProviderCards(snapshot, range).filter((card) => card.kind === 'api'),
    [snapshot, range],
  );
  const [statuses, setStatuses] = useState<readonly CredentialStatus[]>([]);
  const [syncSettings, setSyncSettings] = useState<DesktopSettingsV1 | undefined>();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState('openai');
  const [busyCredential, setBusyCredential] = useState<DesktopCredentialName | undefined>();
  const [message, setMessage] = useState<string | undefined>();

  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      void window.aiUsageHub.getCredentialStatuses()
        .then((next) => {
          if (!cancelled) setStatuses(next);
        })
        .catch(() => {
          if (!cancelled) setStatuses([]);
        });
    };
    load();
    void window.aiUsageHub.getSettings().then((next)=>{if(!cancelled)setSyncSettings(next);}).catch(()=>undefined);
    const timer = window.setInterval(load, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const credentialByName = useMemo(
    () => new Map(statuses.map((status) => [status.name, status] as const)),
    [statuses],
  );

  const filteredIntegrations = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (normalized === '') return PROVIDER_INTEGRATIONS;
    return PROVIDER_INTEGRATIONS.filter((integration) =>
      (integration.name + ' ' + integration.description + ' ' + integration.kind)
        .toLowerCase()
        .includes(normalized),
    );
  }, [query]);

  const selected =
    PROVIDER_INTEGRATIONS.find((integration) => integration.id === selectedId) ??
    PROVIDER_INTEGRATIONS[0];

  useEffect(() => {
    setMessage(undefined);
  }, [selectedId]);

  const openSecureEntry = async (): Promise<void> => {
    if (selected?.credential === undefined) return;
    setBusyCredential(selected.credential.name);
    setMessage(undefined);
    try {
      await window.aiUsageHub.openCredentialWindow(selected.credential.name);
      setMessage('Secure credential window opened. The browser never receives the credential value.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The secure credential window could not be opened.');
    } finally {
      setBusyCredential(undefined);
    }
  };

  const disconnect = async (integration: ProviderIntegrationDefinition): Promise<void> => {
    if (integration.credential === undefined) return;
    setBusyCredential(integration.credential.name);
    setMessage(undefined);
    try {
      const next = await window.aiUsageHub.clearCredential(integration.credential.name);
      setStatuses((current) => mergeCredentialStatus(current, next));
      await onRefresh();
      setMessage(integration.name + ' local credential cleared.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The credential could not be cleared.');
    } finally {
      setBusyCredential(undefined);
    }
  };

  return (
    <div className="page providers-page">
      <Panel
        title="Integrations"
        subtitle="Connect supported providers now; future adapters plug into the same catalog."
        actions={
          <button className="primary provider-add-button" type="button" onClick={() => setCatalogOpen((current) => !current)}>
            {catalogOpen ? 'Close catalog' : '+ Add provider'}
          </button>
        }
      >
        <div className="integration-summary-grid">
          {PROVIDER_INTEGRATIONS
            .filter((integration) => integration.support === 'supported' || integration.support === 'local_detected')
            .map((integration) => {
              const credential =
                integration.credential === undefined
                  ? undefined
                  : credentialByName.get(integration.credential.name);
              const state = connectionLabel(integration, credential, snapshot);
              return (
                <article key={integration.id} className="integration-summary-card">
                  <ProviderLogo integrationId={integration.id} fallback={integration.mark} name={integration.name} />
                  <div className="integration-summary-copy">
                    <strong>{integration.name}</strong>
                    <span>{integration.description}</span>
                  </div>
                  <StatusChip tone={state.tone}>{state.text}</StatusChip>
                  {integration.credential !== undefined && credential?.configured === true ? (
                    <button
                      type="button"
                      className="text-action"
                      disabled={busyCredential === integration.credential.name}
                      onClick={() => void disconnect(integration)}
                    >
                      Disconnect
                    </button>
                  ) : null}
                </article>
              );
            })}
        </div>
      </Panel>
      <ProviderSyncHealthPanel snapshot={snapshot} credentials={statuses}
        settings={syncSettings} onRefresh={onRefresh} />
      <ApiAccountsPanel />

      {catalogOpen ? (
        <Panel title="Add provider" subtitle="Choose an integration. Unsupported adapters cannot store credentials.">
          <div className="integration-catalog-controls">
            <input
              type="search"
              placeholder="Search providers…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <select value={selectedId} onChange={(event) => setSelectedId(event.target.value)}>
              {filteredIntegrations.map((integration) => (
                <option key={integration.id} value={integration.id}>
                  {integration.name}
                </option>
              ))}
            </select>
          </div>

          {selected === undefined ? null : (
            <div className="integration-connect-card">
              <div className="integration-connect-head">
                <ProviderLogo integrationId={selected.id} fallback={selected.mark} name={selected.name} large />
                <div>
                  <h3>{selected.name}</h3>
                  <p>{selected.description}</p>
                </div>
                <StatusChip
                  tone={connectionLabel(
                    selected,
                    selected.credential === undefined ? undefined : credentialByName.get(selected.credential.name),
                    snapshot,
                  ).tone}
                >
                  {connectionLabel(
                    selected,
                    selected.credential === undefined ? undefined : credentialByName.get(selected.credential.name),
                    snapshot,
                  ).text}
                </StatusChip>
              </div>

              <div className="capability-row">
                {selected.capabilities.length === 0 ? (
                  <span className="capability-chip unavailable">No active data lanes</span>
                ) : selected.capabilities.map((capability) => (
                  <span key={capability} className="capability-chip" data-capability={capabilityTone(capability)}>
                    {CAPABILITY_LABELS[capability]}
                  </span>
                ))}
              </div>

              {selected.support === 'supported' && selected.credential !== undefined ? (
                <div className="provider-secure-entry">
                  <div className="provider-secure-copy">
                    <strong>{selected.credential.label}</strong>
                    <span>{selected.credential.help}</span>
                    <small>
                      Current source:{' '}
                      {SOURCE_LABELS[
                        credentialByName.get(selected.credential.name)?.source ?? 'missing'
                      ]}
                    </small>
                  </div>
                  <button
                    className="primary"
                    type="button"
                    disabled={busyCredential !== undefined}
                    onClick={() => void openSecureEntry()}
                  >
                    {busyCredential === selected.credential.name
                      ? 'Opening secure window…'
                      : credentialByName.get(selected.credential.name)?.configured === true
                        ? 'Manage securely'
                        : 'Open secure credential window'}
                  </button>
                  <p>
                    Credential entry happens in an isolated native window. The browser dashboard
                    receives only connection status.
                  </p>
                </div>
              ) : selected.support === 'local_detected' ? (
                <Notice tone="neutral">Local integrations are detected automatically and never need an API credential.</Notice>
              ) : selected.support === 'not_supported' ? (
                <Notice tone="neutral">This subscription integration is intentionally unavailable until a documented programmatic source exists.</Notice>
              ) : (
                <Notice tone="neutral">The catalog entry exists, but a typed provider adapter must be implemented before credentials can be accepted.</Notice>
              )}

              {message === undefined ? null : <p className="integration-message">{message}</p>}
            </div>
          )}
        </Panel>
      ) : null}

      <Panel title="Integration catalog" subtitle="Supported, detected, unsupported and future adapters are kept explicit.">
        <div className="integration-catalog-grid">
          {filteredIntegrations.map((integration) => {
            const credential =
              integration.credential === undefined
                ? undefined
                : credentialByName.get(integration.credential.name);
            const state = connectionLabel(integration, credential, snapshot);
            return (
              <button
                key={integration.id}
                type="button"
                className="integration-catalog-item"
                onClick={() => {
                  setSelectedId(integration.id);
                  setCatalogOpen(true);
                }}
              >
                <ProviderLogo integrationId={integration.id} fallback={integration.mark} name={integration.name} />
                <span className="integration-catalog-copy">
                  <strong title={integration.name}>{integration.name}</strong>
                  <small>{integration.kind}</small>
                </span>
                <StatusChip tone={state.tone}>{state.text}</StatusChip>
              </button>
            );
          })}
        </div>
      </Panel>

      <Notice tone="neutral">
        Provider data stays separated by lane. Connecting a provider never makes provider usage additive to local history.
      </Notice>
      <Notice tone="neutral">
        Range {rangeLabel(range)} filters provider usage and billing records; latest quota and balance snapshots remain point-in-time state.
      </Notice>

      {cards.length === 0 ? (
        <EmptyState title="No API provider families are registered">Add a supported provider integration first.</EmptyState>
      ) : (
        <div className="grid-2">
          {cards.map((card) => <ProviderCardPanel key={card.id} card={card} />)}
        </div>
      )}
    </div>
  );
};
