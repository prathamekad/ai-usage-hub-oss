/** Universal AI subscription tracker; manually recorded facts, no login or provider credentials. */
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import type {
  SubscriptionLedgerState, SubscriptionProfile, SubscriptionReadingInput,
  SubscriptionMeasure, SubscriptionUnit,
} from '../../shared/subscription-ledger-types.ts';
import { SUBSCRIPTION_UNITS } from '../../shared/subscription-ledger-types.ts';
import { formatSystemStamp } from '../../shared/common.ts';
import { Notice, Panel, StatusChip } from '../components/primitives.tsx';
import { ProviderLogo } from '../components/ProviderLogo.tsx';

const empty: SubscriptionLedgerState = { subscriptions:[], readings:[] };
const numberDisplay = (value: number) => new Intl.NumberFormat('en-IN', { maximumFractionDigits:2 }).format(value);
const displayValue = (value: number, unit: SubscriptionUnit) =>
  unit === 'percent' ? `${numberDisplay(value)}%` :
  unit === 'USD' ? `$${numberDisplay(value)}` :
  unit === 'INR' ? `₹${numberDisplay(value)}` :
  `${numberDisplay(value)} ${unit}`;

export const SubscriptionsPage = (): ReactElement => {
  const [state,setState] = useState<SubscriptionLedgerState>(empty);
  const [loading,setLoading] = useState(true);
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState('');
  const [success,setSuccess] = useState('');
  const [provider,setProvider] = useState('');
  const [plan,setPlan] = useState('');
  const [alias,setAlias] = useState('');
  const [selectedId,setSelectedId] = useState('');
  const [metric,setMetric] = useState('');
  const [windowLabel,setWindowLabel] = useState('');
  const [measure,setMeasure] = useState<SubscriptionReadingInput['measure']>('remaining');
  const [unit,setUnit] = useState<SubscriptionUnit>('percent');
  const [amount,setAmount] = useState('');
  const [limit,setLimit] = useState('');
  const [model,setModel] = useState('');
  const [agent,setAgent] = useState('');
  const [reset,setReset] = useState('');

  const reload = async () => {
    try {
      const next = await window.aiUsageHub.getSubscriptionLedger();
      setState(next);
      setSelectedId((existing) => existing || next.subscriptions[0]?.id || '');
      setError('');
    } catch {
      setError('Local subscription ledger unavailable. No existing records have been overwritten.');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void reload(); }, []);
  const latest = useMemo(() => {
    const keys = new Set<string>();
    return state.readings.filter((r) => {
      const key = [r.subscriptionId,r.metricLabel,r.windowLabel,r.measure,r.unit,r.model ?? '',r.agent ?? ''].join('|').toLowerCase();
      if (keys.has(key)) return false;
      keys.add(key); return true;
    });
  }, [state.readings]);

  const addProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setError('');setSuccess('');setSaving(true);
    try {
      const p = await window.aiUsageHub.createSubscriptionProfile({
        provider:provider.trim(), plan:plan.trim(), accountLabel:alias.trim(),
      });
      const next = await window.aiUsageHub.getSubscriptionLedger();
      setState(next);setSelectedId(p.id);
      setPlan('');setAlias('');
      setSuccess('Subscription added locally. No provider sign-in or automatic synchronization was performed.');
    } catch {
      setError('Unable to add this subscription. Use short labels, without account addresses or secrets; exact duplicates are not allowed.');
    } finally {setSaving(false);}
  };
  const addReading = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const value=Number(amount);
    const numericLimit=limit.trim() === '' ? undefined : Number(limit);
    if (!selectedId || amount.trim() === '' || !Number.isFinite(value) || value < 0 ||
      (unit === 'percent' && value > 100) ||
      (numericLimit !== undefined && (!Number.isFinite(numericLimit) || numericLimit <= 0))) {
      setError('Select a subscription and enter a valid, nonnegative reading (percentage max 100).');
      return;
    }
    const when=reset ? new Date(reset) : undefined;
    if (when && !Number.isFinite(when.getTime())) {setError('Invalid reset time.');return;}
    setError('');setSuccess('');setSaving(true);
    try {
      await window.aiUsageHub.addSubscriptionReading({
        subscriptionId:selectedId, metricLabel:metric.trim(), windowLabel:windowLabel.trim(),
        measure,unit,value,
        ...(unit !== 'percent' && numericLimit !== undefined ? { limit:numericLimit } : {}),
        ...(when ? { resetAt:when.toISOString() } : {}),
        ...(model.trim() ? {model:model.trim()} : {}),
        ...(agent.trim() ? {agent:agent.trim()} : {}),
      });
      const next = await window.aiUsageHub.getSubscriptionLedger();
      setState(next);setAmount('');setLimit('');setReset('');
      setSuccess('Usage reading saved as manual evidence. It is not an automatic provider measurement.');
    } catch {setError('Unable to save the reading. Review its labels and values.');}
    finally {setSaving(false);}
  };
  const selected = state.subscriptions.find((p) => p.id === selectedId);
  const profileFor = (id:string): SubscriptionProfile | undefined =>
    state.subscriptions.find((p) => p.id === id);

  return (
    <div className="page subscriptions-page">
      <Panel title="AI subscriptions" subtitle="Track any AI provider, plan, model or agent from one workspace. Separate accounts stay separate.">
        <div className="sub-identity">
          <div><strong>Universal subscription ledger</strong>
            <p className="muted">ChatGPT, Claude, Grok, Gemini, Perplexity, coding agents and other services — add any provider by name.</p>
          </div>
          <StatusChip tone="warn">Manual evidence</StatusChip>
        </div>
        <Notice tone="neutral">
          No subscription account is signed in. Add a plan and record only values the provider actually displays.
          Reported percentages, token counts, messages, credits and spending are different units and are never added together.
          Stored activity, API billing and subscription allowances remain separate.
        </Notice>
      </Panel>
      <div className="sub-layout">
        <Panel title="Add a subscription" subtitle="Several accounts or plans under the same provider are supported.">
          <form className="sub-form" onSubmit={(event) => void addProfile(event)}>
            <label>Provider / service
              <input required maxLength={64} autoComplete="off" value={provider} onChange={(e) => setProvider(e.target.value)}
                list="sub-provider-examples" placeholder="e.g. OpenAI, Anthropic, xAI" />
              <datalist id="sub-provider-examples">
                {['ChatGPT','Claude','Grok','Gemini','Perplexity','Copilot','Cursor','Windsurf','DeepSeek','Qwen'].map((x) => <option key={x} value={x}/>)}
              </datalist>
            </label>
            <label>Plan
              <input required maxLength={64} autoComplete="off" value={plan} onChange={(e) => setPlan(e.target.value)}
                placeholder="e.g. Plus, Pro, Premium" />
            </label>
            <label>Account alias (not an email)
              <input required maxLength={48} autoComplete="off" value={alias} onChange={(e) => setAlias(e.target.value)}
                placeholder="e.g. Personal, Second account" />
            </label>
            <button className="primary" type="submit" disabled={saving||loading}>{saving?'Saving…':'Add subscription'}</button>
          </form>
        </Panel>
        <Panel title="Record a provider reading" subtitle="Any quota, cost or capacity metric, optionally scoped to a model or agent.">
          {state.subscriptions.length===0 ? (
            <p className="muted">Add a subscription to begin recording its usage.</p>
          ) : (
            <form className="sub-form" onSubmit={(event) => void addReading(event)}>
              <label>Subscription
                <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)} required>
                  {state.subscriptions.map((p) => <option key={p.id} value={p.id}>
                    {p.provider} · {p.plan} · {p.accountLabel}
                  </option>)}
                </select>
              </label>
              <div className="sub-two">
                <label>Metric
                  <input value={metric} onChange={(e) => setMetric(e.target.value)} required maxLength={72}
                    placeholder="e.g. Messages, Tokens, Credits" autoComplete="off" />
                </label>
                <label>Reporting window
                  <input value={windowLabel} onChange={(e) => setWindowLabel(e.target.value)} required maxLength={72}
                    placeholder="e.g. 5 hours, Weekly, Monthly" autoComplete="off" />
                </label>
              </div>
              <div className="sub-two">
                <label>Measure
                  <select value={measure} onChange={(e) => setMeasure(e.target.value as SubscriptionMeasure)}>
                    <option value="remaining">Remaining</option><option value="used">Used</option>
                  </select>
                </label>
                <label>Unit
                  <select value={unit} onChange={(e) => {setUnit(e.target.value as SubscriptionUnit);setLimit('');}}>
                    {SUBSCRIPTION_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                </label>
              </div>
              <div className="sub-two">
                <label>Reported value
                  <input required type="number" min="0" max={unit==='percent'?'100':undefined} step="any"
                    value={amount} onChange={(e) => setAmount(e.target.value)} />
                </label>
                {unit==='percent' ? <p className="muted">Percentage shown by the provider; not an estimate.</p> : (
                  <label>Allowance / cap (optional)
                    <input type="number" min="0.0001" step="any" value={limit}
                      onChange={(e) => setLimit(e.target.value)} placeholder="Only if provider shows a cap"/>
                  </label>
                )}
              </div>
              <div className="sub-two">
                <label>Model (optional)
                  <input maxLength={64} value={model} onChange={(e) => setModel(e.target.value)}
                    placeholder="e.g. any or a model name"/>
                </label>
                <label>Agent (optional)
                  <input maxLength={64} value={agent} onChange={(e) => setAgent(e.target.value)}
                    placeholder="e.g. Codex, Hermes"/>
                </label>
              </div>
              <label>Next reset in Windows local time (optional)
                <input type="datetime-local" value={reset} onChange={(e) => setReset(e.target.value)} />
              </label>
              <button className="primary" type="submit" disabled={saving||loading}>Save manual reading</button>
            </form>
          )}
        </Panel>
      </div>
      {error ? <p role="alert" className="banner error">{error}</p> : null}
      {success ? <p role="status" className="settings-note">{success}</p> : null}
      <Panel title="Tracked subscriptions" subtitle="Each plan and account has its own ledger; no cross-provider totals or guessed limits.">
        {loading ? <p className="muted">Loading subscription ledger…</p> :
          state.subscriptions.length===0 ? <p className="muted">No subscriptions yet. Add one above.</p> :
          <div className="sub-profiles">{state.subscriptions.map((p) => {
            const list = latest.filter((r) => r.subscriptionId===p.id);
            return <section className="sub-profile" key={p.id}>
              <div className="sub-reading-head">
                <div className="sub-profile-title">
                  <ProviderLogo integrationId={p.provider.toLowerCase()} name={p.provider} fallback={p.provider[0] ?? '?'} />
                  <div><strong>{p.provider} · {p.plan}</strong><small>{p.accountLabel}</small></div>
                </div>
                <button type="button" className="sub-select" onClick={() => setSelectedId(p.id)}>
                  {selected?.id===p.id?'Selected':'Record usage'}
                </button>
              </div>
              {list.length===0 ? <p className="muted">No readings yet · subscription tracked</p> :
                <div className="sub-readings">{list.slice(0,8).map((r) => {
                  const ratio=r.unit==='percent' ? r.value : r.limit !== undefined
                    ? Math.min(100,(r.value/r.limit)*100) : undefined;
                  return <div className="sub-reading" key={r.id}>
                    <div className="sub-reading-head"><strong>{r.metricLabel} · {r.windowLabel}</strong>
                      <StatusChip tone="unavailable">Manual</StatusChip></div>
                    <strong>{displayValue(r.value,r.unit)} {r.measure}</strong>
                    {r.limit!==undefined ? <small>Limit: {displayValue(r.limit,r.unit)}</small> : null}
                    {ratio!==undefined ?
                      <div className="sub-meter" role="meter" aria-label={r.metricLabel+' '+r.measure}
                        aria-valuenow={ratio} aria-valuemin={0} aria-valuemax={100}>
                        <span style={{width:`${ratio}%`}}/></div> : null}
                    {r.model ? <small>Model: {r.model}</small>:null}
                    {r.agent ? <small>Agent: {r.agent}</small>:null}
                    <small>Observed: {formatSystemStamp(r.observedAt)}</small>
                    <small>Reset: {r.resetAt ? formatSystemStamp(r.resetAt) : 'Not reported'}</small>
                    {r.resetAt && Date.parse(r.resetAt)<=Date.now() ?
                      <small className="muted">Past reset — historical observation, not current availability</small> : null}
                  </div>;
                })}</div>}
            </section>;
          })}</div>}
      </Panel>
      <Panel title="Observation history" subtitle="Reported facts only, with evidence, units, and optional model/agent scope.">
        {state.readings.length===0 ? <p className="muted">No readings recorded yet.</p> :
          <div className="table-wrap compact"><table>
            <thead><tr><th>Provider / account</th><th>Metric</th><th>Reading</th><th>Model / agent</th><th>Observed (system time)</th><th>Evidence</th></tr></thead>
            <tbody>{state.readings.slice(0,60).map((r) => {
              const p=profileFor(r.subscriptionId);
              return <tr key={r.id}>
                <td>{p ? p.provider+' · '+p.accountLabel : 'Unknown'}</td>
                <td>{r.metricLabel} · {r.windowLabel}</td><td>{displayValue(r.value,r.unit)} {r.measure}</td>
                <td>{[r.model,r.agent].filter(Boolean).join(' / ')||'All / unspecified'}</td>
                <td>{formatSystemStamp(r.observedAt)}</td><td>{r.evidence==='legacy_import'?'Imported manual':'Manually recorded'}</td>
              </tr>;
            })}</tbody>
          </table></div>}
      </Panel>
    </div>
  );
};
