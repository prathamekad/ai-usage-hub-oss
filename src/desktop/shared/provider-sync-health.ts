/**
 * M5.1 read-only provider sync health. Uses only existing recorded collection
 * outcomes, credential PRESENCE, and the current global desktop settings.
 * No network call, credential access, invented account identity or new timer.
 */
import type { DashboardSnapshot } from '../../application/snapshot.ts';
import type { CredentialStatus } from '../credentials.ts';
import type { DesktopSettingsV1 } from '../settings.ts';
import { PROVIDER_INTEGRATIONS } from './integrations.ts';
import type { ProviderIntegrationDefinition } from './integrations.ts';

export type SyncOutcome = 'offline' | 'needs_credential' | 'no_recent_run' |
  'ok' | 'empty' | 'partial' | 'unavailable' | 'error' | 'stale';
export interface ProviderSourceSync {
  readonly id: string;
  readonly outcome: SyncOutcome;
  readonly rawStatus?: string;
  readonly finishedAt?: string;
  readonly records?: number;
}
export interface ProviderSyncHealth {
  readonly id: string;
  readonly provider: string;
  readonly credentialConfigured: boolean;
  readonly credentialSource: CredentialStatus['source'];
  readonly outcome: SyncOutcome;
  readonly latestAt?: string;
  readonly sources: readonly ProviderSourceSync[];
  readonly credentialName?: string;
}
export interface ProviderSyncOverview {
  readonly providers: readonly ProviderSyncHealth[];
  readonly offline: boolean;
  readonly refreshIntervalMinutes?: number;
  readonly refreshOnLaunch?: boolean;
  readonly nextRefreshAt?: never; // scheduler doesn't publish its next exact deadline
  readonly latestGlobalRefresh?: string;
}
const classified = (status: string): SyncOutcome => {
  switch (status) {
    case 'ok': return 'ok';
    case 'empty': return 'empty';
    case 'partial': return 'partial';
    case 'error': return 'error';
    case 'unavailable': return 'unavailable';
    default: return 'unavailable';
  }
};
const severity: Readonly<Record<SyncOutcome, number>> = {
  error: 9, partial: 8, unavailable: 7, stale: 6, no_recent_run: 5,
  needs_credential: 4, offline: 3, empty: 2, ok: 1,
};
const maxOutcome = (items: readonly SyncOutcome[]): SyncOutcome =>
  items.reduce((highest, item) => severity[item] > severity[highest] ? item : highest,'ok' as SyncOutcome);

export const buildProviderSyncOverview = (
  snapshot: Pick<DashboardSnapshot,'collection'>,
  credentialStatuses: readonly CredentialStatus[],
  settings?: Pick<DesktopSettingsV1, 'offline' | 'refreshIntervalMinutes' | 'refreshOnLaunch'>,
  now = new Date(),
): ProviderSyncOverview => {
  const credentials = new Map(credentialStatuses.map((s) => [s.name, s] as const));
  const runs = new Map(snapshot.collection.runs.map((run) => [run.sourceId, run] as const).reverse());
  const offline = settings?.offline === true;
  const staleMs = Math.max(60, (settings?.refreshIntervalMinutes ?? 15) * 3) * 60_000;
  const providers = PROVIDER_INTEGRATIONS
    .filter((provider): provider is ProviderIntegrationDefinition =>
      provider.kind === 'api' && provider.support === 'supported' && provider.credential !== undefined)
    .map((provider): ProviderSyncHealth => {
      const name = provider.credential!.name;
      const credential = credentials.get(name);
      const configured = credential?.configured === true;
      const sources = provider.sourceIds.map((id): ProviderSourceSync => {
        const run = runs.get(id);
        if (offline) return { id, outcome:'offline' };
        if (!configured) return { id, outcome:'needs_credential' };
        if (!run) return { id, outcome:'no_recent_run' };
        const finish = run.finishedAt ?? undefined;
        let outcome = classified(run.status);
        const time = finish === undefined ? NaN : Date.parse(finish);
        if (outcome === 'ok' || outcome === 'empty') {
          if (!Number.isFinite(time) || now.getTime() - time > staleMs) outcome = 'stale';
        }
        return {id, outcome, rawStatus: run.status,
          ...(finish === undefined ? {} : {finishedAt:finish}), records:run.records};
      });
      const latestAt = sources.map((s) => s.finishedAt).filter((x): x is string => x !== undefined)
        .sort((a,b) => Date.parse(b)-Date.parse(a))[0];
      return {
        id:provider.id,provider:provider.name,credentialConfigured:configured,
        credentialSource:credential?.source ?? 'missing',credentialName:name,
        outcome:maxOutcome(sources.map((s)=>s.outcome)),
        sources,
        ...(latestAt === undefined ? {} : {latestAt}),
      };
    });
  return {
    providers,offline,
    ...(settings === undefined ? {} : {
      refreshIntervalMinutes:settings.refreshIntervalMinutes,
      refreshOnLaunch:settings.refreshOnLaunch,
    }),
    ...(snapshot.collection.lastRefresh?.finishedAt === undefined ? {} : {
      latestGlobalRefresh:snapshot.collection.lastRefresh.finishedAt,
    }),
  };
};
