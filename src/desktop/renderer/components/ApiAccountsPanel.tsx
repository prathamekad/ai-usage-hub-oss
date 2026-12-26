/**
 * M5.2 distinct API account connections: profile metadata is not an API key;
 * secret entry happens only in the existing isolated native window.
 */
import {useEffect,useState} from 'react';
import type {ReactElement} from 'react';
import type {ApiAccountStatus,CreateApiAccountInput} from '../../shared/protocol.ts';
import {PROVIDER_INTEGRATIONS} from '../../shared/integrations.ts';
import {formatSystemStamp} from '../../shared/common.ts';
import {Panel,Notice,StatusChip} from './primitives.tsx';
import {ProviderLogo} from './ProviderLogo.tsx';
const providers=PROVIDER_INTEGRATIONS.filter(x=>x.kind==='api'&&x.support==='supported'&&x.credential);
const labels:Readonly<Record<string,string>>={
  'openai-org-usage':'Usage','openai-org-costs':'Costs',
  'anthropic-org-usage':'Usage','anthropic-org-cost-report':'Costs',
  'xai-management-balance':'Balance','xai-management-billing':'Invoices',
  'xai-management-usage-costs':'Historical costs',
  'bai-quota':'Quota','bai-balance':'Balance',
};
export const ApiAccountsPanel=():ReactElement=>{
  const [items,setItems]=useState<readonly ApiAccountStatus[]>([]);
  const [provider,setProvider]=useState<CreateApiAccountInput['provider']>('openai');
  const [alias,setAlias]=useState('');
  const [scopeId,setScopeId]=useState('');
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const [confirmation,setConfirmation]=useState('');
  const [loaded,setLoaded]=useState(false);
  const load=async()=>setItems(await window.aiUsageHub.listApiAccounts());
  useEffect(()=>{
    let active=true;
    const reload=()=>void window.aiUsageHub.listApiAccounts().then((list)=>{
      if(active){setItems(list);setLoaded(true);setError('');}
    }).catch(()=>{if(active){setLoaded(true);setError('Account status could not be loaded. Existing accounts were not changed.');}});
    reload();
    const timer=window.setInterval(reload,4500);
    return ()=>{active=false;window.clearInterval(timer);};
  },[]);
  const act=async(key:string,fn:()=>Promise<unknown>)=>{
    setBusy(key);setError('');
    try{await fn();await load();}catch{setError('Operation could not be completed. No account credential details are shown.');}
    finally{setBusy('');}
  };
  const create=async()=>{
    const input:CreateApiAccountInput={provider,alias:alias.trim(),
      ...(scopeId.trim()?{scopeId:scopeId.trim()}:{})};
    await act('create',async()=>{await window.aiUsageHub.createApiAccount(input);setAlias('');setScopeId('');});
  };
  return <Panel title="Separate API account connections"
    subtitle="One encrypted credential and one reporting database per account. Legacy provider keys remain unchanged.">
    <Notice tone="neutral">
      These profiles collect <strong>API-platform reports</strong>, not ChatGPT Plus, Claude Pro or Grok subscription quotas.
      Every new account starts without a key. Sync is explicitly started per account; existing global refresh remains independent.
    </Notice>
    <div className="api-account-form">
      <label>Provider
        <select value={provider} onChange={e=>setProvider(e.target.value as CreateApiAccountInput['provider'])}>
          {providers.map(p=><option value={p.id} key={p.id}>{p.name} API</option>)}
        </select>
      </label>
      <label>Account alias
        <input type="text" maxLength={56} autoComplete="off" placeholder="e.g. Work organization"
          value={alias} onChange={e=>setAlias(e.target.value)}/>
      </label>
      <label>{provider==='xai'?'Team ID (when applicable)':'Organization reference (optional)'}
        <input type="text" maxLength={128} autoComplete="off" placeholder="Optional non-secret identifier"
          value={scopeId} onChange={e=>setScopeId(e.target.value)}/>
      </label>
      <button type="button" className="primary" disabled={busy!==''||alias.trim().length<2}
        onClick={()=>void create()}>Create account</button>
    </div>
    {provider==='xai'?<p className="muted">For organization-scoped xAI management keys, enter the appropriate team ID. A conflicting team-scoped key is rejected by the existing collector.</p>:null}
    {error?<p role="alert" className="error-text">{error}</p>:null}
    {!loaded?<p className="muted">Loading account profiles…</p>:
      items.length===0?<p className="muted">No separate API accounts configured yet. Create a profile to start; no API credential is needed until you connect it.</p>:
      <div className="api-account-grid">
        {items.map(item=>{
          const p=item.profile;
          const integration=PROVIDER_INTEGRATIONS.find(x=>x.id===p.provider);
          const inProgress=busy===p.id;
          return <section key={p.id} className="api-account-card">
            <div className="api-account-head">
              <div className="api-account-identity">
                <ProviderLogo integrationId={p.provider} name={integration?.name??p.provider} fallback={p.provider[0]??'?'} />
                <div><strong>{p.alias}</strong><small>{integration?.name??p.provider} API{p.scopeId?' · '+p.scopeId:''}</small></div>
              </div>
              <StatusChip tone={!p.enabled?'unavailable':item.credential.configured?'ok':'warn'}>
                {!p.enabled?'Disabled':item.credential.configured?'Key configured':'Needs credential'}
              </StatusChip>
            </div>
            <p className="muted">
              {item.credential.configured
                ? 'Key source: '+(item.credential.source==='session'?'session only':'encrypted local vault')
                : 'No account-specific key provided'}
              {' '}· Report DB is isolated from other accounts.
            </p>
            <div className="api-account-actions">
              <button type="button" disabled={busy!==''||!p.enabled}
                onClick={()=>void act(p.id,()=>window.aiUsageHub.openApiAccountCredentialWindow(p.id))}>
                {item.credential.configured?'Manage key securely':'Add key securely'}
              </button>
              <button type="button" className="primary"
                disabled={busy!==''||!p.enabled||!item.credential.configured}
                onClick={()=>void act(p.id,()=>window.aiUsageHub.syncApiAccount(p.id))}>
                {inProgress?'Collecting…':'Sync this account'}
              </button>
              <button type="button" disabled={busy!==''}
                onClick={()=>void act(p.id,()=>window.aiUsageHub.setApiAccountEnabled(p.id,!p.enabled))}>
                {p.enabled?'Disable':'Enable'}
              </button>
              {confirmation===p.id?
                <button type="button" disabled={busy!==''}
                  onClick={()=>void act(p.id,async()=>{await window.aiUsageHub.clearApiAccountCredential(p.id);setConfirmation('');})}>
                  Confirm key removal
                </button>:
                <button type="button" disabled={busy!==''||!item.credential.configured}
                  onClick={()=>setConfirmation(p.id)}>Remove key</button>}
            </div>
            <div className="api-account-runs">
              <strong>Latest endpoint results</strong>
              {item.latestRuns.length===0?<small className="muted">No profile-specific reporting run yet.</small>:
                item.latestRuns.map(r=><div className="api-account-run" key={r.sourceId}>
                  <span>{labels[r.sourceId]??r.sourceId}</span>
                  <small className="muted">{r.status} · {r.records} records · {r.finishedAt?formatSystemStamp(r.finishedAt):'No completion'}</small>
                </div>)}
            </div>
          </section>;
        })}
      </div>}
    <p className="panel-foot">Personal API account profiles are currently manually synced. M5.2 does not automatically connect or migrate any existing legacy admin keys.</p>
  </Panel>;
};
