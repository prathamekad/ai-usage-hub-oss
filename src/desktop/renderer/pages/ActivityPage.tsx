/** Unified activity entry point: separate evidence lanes; imported ChatGPT is estimated only. */
import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import type { ConnectorDefinition, ChatGptActivitySummary, ChatGptImportResult } from '../../shared/protocol.ts';
import { Panel, Notice, StatusChip } from '../components/primitives.tsx';
import { ProviderLogo } from '../components/ProviderLogo.tsx';

const empty: ChatGptActivitySummary = {
  accounts:[],daily:[],models:[],evidence:'estimated_visible_text',
  method:'visible_chars_divided_by_four_ceiling_per_message',
};
const fmt = (x: number): string => new Intl.NumberFormat('en-IN',{maximumFractionDigits:0}).format(x);
const connectorMode = (def: ConnectorDefinition): string => ({
  local_collector:'Local collector',provider_api:'Provider API',
  file_import:'File import',manual:'Manual observation',
})[def.mode];

export const ActivityPage = (): ReactElement => {
  const [catalog,setCatalog] = useState<readonly ConnectorDefinition[]>([]);
  const [summary,setSummary] = useState<ChatGptActivitySummary>(empty);
  const [alias,setAlias] = useState('ChatGPT personal');
  const [working,setWorking] = useState(false);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState('');
  const [result,setResult] = useState<ChatGptImportResult | undefined>();
  const refresh = async () => {
    const [connectors,activity] = await Promise.all([
      window.aiUsageHub.getConnectorCatalog(),window.aiUsageHub.getChatGptActivity(),
    ]);
    setCatalog(connectors);setSummary(activity);
  };
  useEffect(() => {
    void refresh().catch(() => setError('Local activity data is unavailable.')).finally(() => setLoading(false));
  }, []);
  const importZip = async () => {
    if (working) return;
    setError('');setResult(undefined);setWorking(true);
    try {
      const imported = await window.aiUsageHub.importChatGptExport(alias.trim());
      if (imported.status === 'imported') {
        setResult(imported);
        await refresh();
      }
    } catch {
      setError('Import failed. Choose an official ChatGPT export ZIP containing conversations JSON. Corrupt or unsupported files are rejected without partial data changes.');
    } finally {setWorking(false);}
  };
  const peak = useMemo(() => Math.max(1,...summary.daily.map((x) => x.estimatedVisibleTokens)),[summary.daily]);
  return <div className="page activity-page">
    <Panel title="AI activity — every source, evidence kept separate"
      subtitle="Measured local history, official provider reporting and imported ChatGPT estimates are different types of evidence.">
      <div className="activity-lead">
        <strong>One workspace, without invented total tokens</strong>
        <p className="muted">Hermes/Codex measured activity remains under Usage. Subscription allowances remain under Subscriptions.
          This page adds exported ChatGPT conversation activity and the connector catalog.</p>
      </div>
      <Notice tone="neutral">
        Imported ChatGPT tokens are <strong>visible-text estimates (approximately four characters per token)</strong>,
        not API billing, reasoning tokens, image/audio tokens, or a ChatGPT subscription quota. No login or browser session is accessed.
      </Notice>
    </Panel>
    <div className="activity-top">
      <Panel title="Import official ChatGPT export ZIP"
        subtitle="Local streaming ZIP import. No archive contents are sent to an external service; the archive itself is never modified.">
        <div className="sub-form">
          <label>Account alias (to keep exports from different accounts separate)
            <input type="text" required maxLength={48} value={alias} autoComplete="off"
              onChange={(e) => setAlias(e.target.value)} placeholder="e.g. ChatGPT personal"/>
          </label>
          <button type="button" className="primary" disabled={working || loading || alias.trim().length<2}
            onClick={() => void importZip()}>{working?'Importing locally…':'Choose ZIP and import'}</button>
          <p className="muted">In ChatGPT: Settings → Data controls → Export data. Select the original ZIP when it arrives.
            You can import later exports again; repeated messages are deduplicated, and superseded conversation branches are excluded from the active totals.</p>
          <p className="muted">Privacy: chat text, conversation titles, attachments, session artifacts and account identifiers are not retained.
            The Hub stores message hashes and aggregate counts in a separate local database.</p>
          {error ? <p role="alert" className="error-text">{error}</p>:null}
          {result ? <p role="status" className="settings-note">
            Import complete for {result.accountAlias}: {fmt(result.totalMessagesInExport)} visible-text messages,
            {fmt(result.inserted)} new, {fmt(result.changed)} updated, {fmt(result.deactivated)} superseded, {fmt(result.unchanged)} unchanged.
            {result.skippedConversations>0 ? ` ${fmt(result.skippedConversations)} conversations skipped for incomplete or unsupported structure.` : ''}
          </p>:null}
        </div>
      </Panel>
      <Panel title="Imported ChatGPT accounts" subtitle="Estimates and activity counts; never added to measured local tokens.">
        {loading?<p className="muted">Loading local imports…</p>:
          summary.accounts.length===0?<p className="muted">No ChatGPT exports imported yet.</p>:
          <div className="activity-account-list">{summary.accounts.map((a)=>
            <div key={a.accountAlias} className="activity-account">
              <div className="sub-reading-head"><strong>{a.accountAlias}</strong><StatusChip tone="unavailable">Estimated text</StatusChip></div>
              <strong className="activity-big">{fmt(a.estimatedVisibleTokens)}</strong>
              <span className="muted">Estimated visible-text tokens · {fmt(a.messages)} messages</span>
              <small>{fmt(a.userMessages)} user · {fmt(a.assistantMessages)} assistant messages</small>
              <small>Last observed date: {a.lastObservedDay ?? 'Unavailable'} (UTC)</small>
            </div>)}</div>}
      </Panel>
    </div>
    <Panel title="Daily ChatGPT activity" subtitle="UTC reporting days. Estimates count visible text only; missing days are not treated as zero.">
      {summary.daily.length===0?<p className="muted">Import an official ZIP to see daily activity.</p>:
        <div className="activity-daily">
          {summary.daily.slice(0,35).map((x)=><div className="activity-day" key={x.accountAlias+x.day}>
            <span>{x.day}</span><span className="activity-bar" aria-label={fmt(x.estimatedVisibleTokens)+' estimated tokens'}>
              <span style={{width:((x.estimatedVisibleTokens/peak)*100)+'%'}}/></span>
            <strong>{fmt(x.estimatedVisibleTokens)}</strong><small>{x.accountAlias}</small>
          </div>)}
        </div>}
    </Panel>
    <Panel title="Models visible in exported conversations" subtitle="Assistant-model metadata only when available; unknown models remain unspecified.">
      {summary.models.length===0?<p className="muted">No identified assistant models in local imports.</p>:
        <div className="table-wrap compact"><table><thead><tr>
          <th>Account</th><th>Model</th><th>Assistant messages</th><th>Estimated visible tokens</th>
        </tr></thead><tbody>{summary.models.map((x)=><tr key={x.accountAlias+x.model}>
          <td>{x.accountAlias}</td><td>{x.model}</td><td>{fmt(x.messages)}</td>
          <td>{fmt(x.estimatedVisibleTokens)}</td></tr>)}</tbody></table></div>}
    </Panel>
    <Panel title="Connector catalog" subtitle="Supported connectors are explicit; an available definition is not proof of observed data.">
      <div className="activity-catalog">{catalog.map((c)=><div className="activity-connector" key={c.id}>
        <div className="sub-reading-head">
          <div className="activity-identity"><ProviderLogo integrationId={c.provider.toLowerCase()} name={c.provider}
            fallback={c.provider[0]??'?'} /><strong>{c.label}</strong></div>
          <StatusChip tone={c.state==='available'?'ok':'unavailable'}>{c.state.replaceAll('_',' ')}</StatusChip>
        </div>
        <span className="muted">{connectorMode(c)} · {c.evidence.replaceAll('_',' ')}</span>
        <small>{c.description}</small>
      </div>)}</div>
    </Panel>
  </div>;
};
