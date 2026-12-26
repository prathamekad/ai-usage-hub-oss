import {useCallback,useEffect,useState} from 'react';
import type {ReactElement} from 'react';
import type {T3CodeGrokActivity} from '../../shared/protocol.ts';
import {formatSystemStamp} from '../../shared/common.ts';
import {Panel,Notice} from './primitives.tsx';
import {ProviderLogo} from './ProviderLogo.tsx';

/** Discrete activity counts, never silently added to token/cost totals. */
export const T3CodeGrokPanel=():ReactElement=>{
  const [summary,setSummary]=useState<T3CodeGrokActivity>();
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState(false);
  const refresh=useCallback(async()=>{
    setLoading(true);
    try{
      const next=await window.aiUsageHub.getT3CodeGrokActivity();
      setSummary(next);setError(false);
    }catch{setError(true);}
    finally{setLoading(false);}
  },[]);
  useEffect(()=>{
    void refresh();
    const interval=window.setInterval(()=>{void refresh();},60_000);
    return ()=>window.clearInterval(interval);
  },[refresh]);
  return <Panel title="T3Code · Grok activity"
    subtitle="Completed local Grok turns, counted separately from measured token totals.">
    <div className="t3-grok-heading">
      <div className="t3-grok-heading-text">
        <ProviderLogo integrationId="xai" name="Grok" fallback="G"/>
        <strong>
          {summary?.status==='ok'
            ? summary.completedTurns.toLocaleString('en-IN')+' completed turns'
            : loading?'Checking local T3Code activity…':'Local activity unavailable'}
        </strong>
      </div>
      <button type="button" disabled={loading} onClick={()=>void refresh()}>
        {loading?'Checking…':'Check T3Code'}
      </button>
    </div>
    {error||summary?.status==='unavailable'
      ? <Notice tone="neutral">Unable to read T3Code local activity right now. No usage totals were modified.</Notice>:null}
    {summary?.status==='db_missing'
      ? <Notice tone="neutral">T3Code's local state database was not found on this Windows account.</Notice>:null}
    {summary?.status==='ok'&&summary.completedTurns===0
      ? <p className="muted">No completed Grok turns recorded in T3Code yet.</p>:null}
    {summary?.status==='ok'&&summary.completedTurns>0?<>
      <div className="t3-grok-models">
        {summary.models.map(model=><div className="t3-grok-model" key={model.model}>
          <div><strong>{model.model}</strong><small className="muted">
            {model.lastCompletedAt?'Last used '+formatSystemStamp(model.lastCompletedAt):'Time unavailable'}
          </small></div>
          <span><strong>{model.completedTurns}</strong> {model.completedTurns===1?'turn':'turns'}</span>
          <small className="muted t3-grok-tokens">
            {model.reportedTotalTokens===undefined
              ? 'Token counts unavailable in T3Code'
              : model.reportedTotalTokens.toLocaleString('en-IN')+' reported tokens'}
            {model.turnsWithoutTokenData>0
              ? ' · '+model.turnsWithoutTokenData+' without token telemetry':''}
          </small>
        </div>)}
      </div>
      {summary.turnsWithoutTokenData>0?<Notice tone="neutral">
        T3Code recorded {summary.turnsWithoutTokenData} Grok {summary.turnsWithoutTokenData===1?'turn':'turns'}
        {' '}without token counters. Those turns are shown as activity, not guessed tokens or API costs.
      </Notice>:null}
    </>:null}
    <p className="panel-foot">
      Read-only local T3Code metadata. Does not collect prompts, code or credentials.
      These are turn counts, not Grok subscription allowances or xAI API billing.
    </p>
  </Panel>;
};
