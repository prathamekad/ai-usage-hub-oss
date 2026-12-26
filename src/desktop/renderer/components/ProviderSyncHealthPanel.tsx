/** M5.1 operational reporting status — no secret values and no extra collector. */
import type { ReactElement } from 'react';
import type { DashboardSnapshot, CredentialStatus, DesktopSettingsV1 } from '../../shared/protocol.ts';
import {buildProviderSyncOverview} from '../../shared/provider-sync-health.ts';
import type {SyncOutcome} from '../../shared/provider-sync-health.ts';
import {formatSystemStamp} from '../../shared/common.ts';
import {Panel, StatusChip, Notice} from './primitives.tsx';
import {ProviderLogo} from './ProviderLogo.tsx';

const state: Readonly<Record<SyncOutcome,{label:string;tone:'ok'|'warn'|'bad'|'unavailable'}>> = {
  ok:{label:'Completed',tone:'ok'},
  empty:{label:'Completed · no records',tone:'unavailable'},
  partial:{label:'Partial result',tone:'warn'},
  error:{label:'Collection error',tone:'bad'},
  unavailable:{label:'Unavailable',tone:'warn'},
  stale:{label:'Older than expected',tone:'warn'},
  no_recent_run:{label:'No recent run recorded',tone:'unavailable'},
  offline:{label:'Offline',tone:'unavailable'},
  needs_credential:{label:'Needs API credential',tone:'warn'},
};
const sources:Readonly<Record<string,string>> = {
  'bai-quota':'Quota', 'bai-balance':'Balance',
  'xai-management-balance':'Prepaid balance',
  'xai-management-billing':'Billing',
  'xai-management-usage-costs':'Historical usage cost',
  'openai-org-costs':'Organization costs',
  'openai-org-usage':'Organization usage',
  'anthropic-org-cost-report':'Organization costs',
  'anthropic-org-usage':'Organization usage',
};
export const ProviderSyncHealthPanel = ({
  snapshot, credentials, settings, onRefresh,
}:{
  readonly snapshot:DashboardSnapshot;
  readonly credentials:readonly CredentialStatus[];
  readonly settings?:DesktopSettingsV1;
  readonly onRefresh:()=>Promise<void>;
}):ReactElement => {
  const model=buildProviderSyncOverview(snapshot,credentials,settings);
  return <Panel title="Provider API sync health"
    subtitle="Existing read-only API collectors, individual reporting endpoints, and evidence from actual completed runs."
    actions={<button type="button" className="text-action" onClick={()=>void onRefresh()}>
      Refresh all collectors
    </button>}>
    {model.offline?<Notice tone="neutral">Offline mode is enabled. Provider network requests are disabled; existing evidence remains stored.</Notice>:null}
    <p className="muted">
      {model.refreshIntervalMinutes===undefined
        ? 'Scheduled refresh: availability is loading from Settings.'
        : `Configured cadence: every ${model.refreshIntervalMinutes} minutes while the Hub is running and online.`}
      {' '}An exact next-run time is not available.
    </p>
    <div className="m5-sync-grid">
      {model.providers.map((provider)=><section className="m5-sync-card" key={provider.id}>
        <div className="m5-sync-head">
          <div className="m5-sync-brand">
            <ProviderLogo integrationId={provider.id} name={provider.provider} fallback={provider.provider[0]??'?'} />
            <strong>{provider.provider} API</strong>
          </div>
          <StatusChip tone={state[provider.outcome].tone}>{state[provider.outcome].label}</StatusChip>
        </div>
        <p className="muted">
          Credential: {provider.credentialConfigured
            ? ({session:'Session only',app_store:'Encrypted local vault',environment:'Environment',missing:'Missing'} as const)[provider.credentialSource]
            : 'Not configured'}
          {' '}— presence alone does not confirm successful API access.
        </p>
        <div className="m5-sync-sources">
          {provider.sources.map((source)=><div className="m5-sync-source" key={source.id}>
            <span>{sources[source.id]??source.id}</span>
            <StatusChip tone={state[source.outcome].tone}>{state[source.outcome].label}</StatusChip>
            <small className="muted">
              {source.finishedAt ? `Last: ${formatSystemStamp(source.finishedAt)}` : 'No recent completion'}
              {source.records===undefined?'':` · ${source.records} records`}
            </small>
          </div>)}
        </div>
      </section>)}
    </div>
    <p className="panel-foot">These are API-platform reports, not consumer ChatGPT, Claude or Grok subscription allowances. The current secure vault supports one active credential per API provider; multi-account API profiles are a future extension.</p>
  </Panel>;
};
