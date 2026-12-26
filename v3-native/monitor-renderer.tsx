import {useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Activity, X, ExternalLink, RefreshCw} from 'lucide-react';
import type {QuotaWindowCounts} from '../src/desktop/shared/overview-subscription-kpis.ts';
import './monitor-flyout.css';
type Event={model:string|null;completedAt:string;kind:string;tps:number|null;ttftMs:number|null;e2eMs:number|null;reasoningMs:number|null;contextPct:number|null};
type Usage={model:string|null;observedAt:string;promptTokens:number|null;completionTokens:number|null;apiCalls:number|null;cacheReadPct:number|null;turnMs:number|null;turnAt:string|null;events:Event[]};
type StreamEvent=Event & {promptTokens:number|null;outputTokens:number|null;reasoningTokens:number|null};
type Source={id:string;label:string;state:string;detail:string;events:Event[];usage?:Usage|null;stream?:StreamEvent[]};
type Report={checkedAt:string;sources:Source[];quota?:{availability?:unknown;roi?:unknown;forecasts?:unknown}|null};
type Host={__TAURI__?:{core:{invoke:<T>(name:string,args?:Record<string,unknown>)=>Promise<T>}}};
const invoke=<T,>(name:string)=>{const host=(window as unknown as Host).__TAURI__;return host?host.core.invoke<T>(name):Promise.reject(Error('Native host unavailable'));};
const MODES=['compact','performance','quota'] as const;
type DisplayMode=(typeof MODES)[number];
const MODE_KEY='aiuh-monitor-display-v1';
const readMode=():DisplayMode=>{try{const raw=window.localStorage.getItem(MODE_KEY);return raw&&(MODES as readonly string[]).includes(raw)?raw as DisplayMode:'compact';}catch{return 'compact';}};
const writeMode=(mode:DisplayMode)=>{try{window.localStorage.setItem(MODE_KEY,mode);}catch{/* preference is lost, not data */}};
const duration=(ms:number|null)=>ms===null?'—':ms>=1000?(ms/1000).toFixed(2)+'s':Math.round(ms)+'ms';
const number=(v:number|null,suffix='')=>v===null?'—':v.toFixed(1)+suffix;
const age=(iso:string,now:number)=>{const at=Date.parse(iso);if(!Number.isFinite(at))return null;const n=Math.max(0,Math.floor((now-at)/1000));return n<60?n+'s ago':n<3600?Math.floor(n/60)+'m ago':Math.floor(n/3600)+'h ago';};
const QUOTA_STATES=[['ready','Ready'],['low','Low'],['exhausted','Exhausted'],['unknown','Unknown']] as const;

function quotaCounts(value:unknown):QuotaWindowCounts|null{
 if(!value||typeof value!=='object')return null;
 const row=value as Record<string,unknown>;
 const counts=['total',...QUOTA_STATES.map(([key])=>key)];
 return counts.every(key=>typeof row[key]==='number'&&Number.isSafeInteger(row[key])&&row[key]>=0)&&typeof row.nextReset==='string'?value as QuotaWindowCounts:null;
}

function QuotaLane({label,counts}:{label:string;counts:QuotaWindowCounts|null}){
 return <section className="monitor-quota-lane" aria-label={label}>
  <h3>{label}</h3>
  {!counts?.total?<p className="monitor-detail">{counts?'No windows reported':'Window data unavailable'}</p>:<>
   <dl>{QUOTA_STATES.map(([key,title])=><div key={key}><dt>{title}</dt><dd>{counts[key]}</dd></div>)}</dl>
   <p className="monitor-detail">{counts.nextReset}</p>
  </>}
 </section>;
}
function Monitor(){
 const [dark,setDark]=useState(true),[report,setReport]=useState<Report|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[selected,setSelected]=useState('auto'),[now,setNow]=useState(Date.now()),[mode,setMode]=useState<DisplayMode>(readMode);
 const pending=useRef(false);

 const read=async()=>{if(pending.current)return;pending.current=true;setBusy(true);try{const r=await invoke<Report|null>('monitor_sample');if(r){setReport(r);setError('');setNow(Date.now());}}catch{setError('Local sample unavailable; last observation retained.');}finally{pending.current=false;setBusy(false);}};
 useEffect(()=>{
  const style=()=>void invoke<{theme:string}>('monitor_theme').then(s=>setDark(s.theme==='dark'||(s.theme==='system'&&matchMedia('(prefers-color-scheme: dark)').matches))).catch(()=>{});
  const open=()=>{style();void read();};open();
  // A hidden flyout must not repaint on a timer; reopening resamples immediately.
  const timer=window.setInterval(()=>{if(document.visibilityState==='hidden')return;setNow(Date.now());void read();},20000);
  const visible=()=>{if(document.visibilityState==='visible'){setNow(Date.now());void read();}};
  window.addEventListener('focus',open);document.addEventListener('visibilitychange',visible);
  const esc=(e:KeyboardEvent)=>{if(e.key==='Escape')void invoke('close_live_monitor');};window.addEventListener('keydown',esc);
  return()=>{window.removeEventListener('focus',open);document.removeEventListener('visibilitychange',visible);window.removeEventListener('keydown',esc);clearInterval(timer);};
 },[]);
 const sources=report?.sources??[];
  const activity=(s:Source)=>[s.usage?.observedAt,s.events[0]?.completedAt,s.stream?.[0]?.completedAt].filter(Boolean).sort().at(-1)??'';
 const source=selected==='auto'?[...sources].filter(s=>activity(s)).sort((a,b)=>activity(b).localeCompare(activity(a)))[0]:sources.find(s=>s.id===selected);
 const isHermes=source?.id==='hermes';
 const u=source?.usage;
 const stream=source?.stream?.[0];
 const compact=(v:number|null|undefined)=>v==null?'—':v>=1e6?(v/1e6).toFixed(2)+'M':v>=1000?(v/1000).toFixed(1)+'K':String(v);
  const e=source?.events[0];
 const stamp=stream?.completedAt??u?.observedAt??e?.completedAt;
 const model=stream?.model??(u?u.model:e?.model);
 const stale=stamp?now-Date.parse(stamp)>120000:false;
 const trend=stream?source?.stream??[]:u?u.events:source?.events??[];
 const showTrend=mode==='performance'&&trend.length>1;
 const maxLatency=showTrend?Math.max(1,...trend.map(event=>event.e2eMs??0)):1;
 const trendPoints=showTrend?[...trend].reverse().map(event=>({ms:event.e2eMs,label:event.e2eMs===null?'Timing unavailable':duration(event.e2eMs)})):[];
 const metric=(label:string,value:string)=><div className="monitor-metric"><dt>{label}</dt><dd data-unavailable={value==='—'}>{value}</dd></div>;
 const availability=report?.quota?.availability;
 const quotaRows=Array.isArray(availability)?availability as Array<Record<string,unknown>>:[];
 // The fixture producer publishes a lane summary instead of account-level rows.
 const quota=availability&&typeof availability==='object'&&!Array.isArray(availability)?availability as Record<string,unknown>:null;
 const providerWindows=quotaCounts(quota?.providerWindows),manualWindows=quotaCounts(quota?.manualWindows);
 const statusOnly=typeof quota?.statusOnly==='number'&&Number.isSafeInteger(quota.statusOnly)&&quota.statusOnly>0?quota.statusOnly:0;
 const checkedAge=report?age(report.checkedAt,now):null;
 const modeLabel:Record<DisplayMode,string>={compact:'Compact',performance:'Performance',quota:'Quota'};
 const chooseMode=(next:DisplayMode)=>{setMode(next);writeMode(next);};
 return <main className="monitor-flyout" data-theme={dark?'dark':'light'} data-mode={mode} data-monitor-ready="true">
 <header className="monitor-header">
  <Activity className="monitor-mark" size={16}/><h1>Live Monitor</h1>
  <button type="button" className="monitor-icon" aria-label="Refresh local sample" title="Refresh local sample" disabled={busy} onClick={()=>void read()}><RefreshCw size={14} className={busy?'monitor-spinning':undefined}/></button>
  <button type="button" className="monitor-icon" aria-label="Close Live Monitor" title="Close (Esc)" onClick={()=>void invoke('close_live_monitor')}><X size={16}/></button>
 </header>
 <div className="monitor-modes" role="group" aria-label="Display mode">{MODES.map(id=><button key={id} type="button" aria-pressed={mode===id} onClick={()=>chooseMode(id)}>{modeLabel[id]}</button>)}</div>
 {mode!=='quota'&&<div className="monitor-sources" role="group" aria-label="Telemetry source">{['auto','antigravity','hermes'].map(id=><button key={id} type="button" aria-pressed={selected===id} onClick={()=>setSelected(id)}>{id==='auto'?'Latest':id==='antigravity'?'Antigravity':'Hermes'}</button>)}</div>}
 <div className="monitor-body" role="region" aria-label={modeLabel[mode]+' observations'} tabIndex={0}>
  {error&&<div role="alert" className="monitor-error">{error}</div>}
  {mode==='quota'?<section className="monitor-card monitor-quota" aria-label="Quota availability">
   <h2>Quota availability</h2>
   {providerWindows?.total||manualWindows?.total||statusOnly?<>
    <QuotaLane label="Provider windows" counts={providerWindows}/>
    <QuotaLane label="Manual windows" counts={manualWindows}/>
    {statusOnly>0&&<p className="monitor-detail">Status-only observations: {statusOnly}. Not measured quota.</p>}
   </>:quotaRows.length>0?
    <ul className="monitor-quota-list">{quotaRows.slice(0,6).map((row,index)=><li key={index}><span>{String(row['provider']??row['alias']??'Account')} · {String(row['windowLabel']??row['window']??'window')}</span><span>{row['remaining']==null?'—':String(row['remaining'])} · {row['resetAt']?new Date(String(row['resetAt'])).toLocaleTimeString():'no reset'}</span></li>)}</ul>:
    <div className="monitor-empty"><strong>No measured quota window</strong><p className="monitor-detail">Manual and provider lanes stay separate; nothing is inferred.</p></div>}
  </section>:<>
   <section className="monitor-card" aria-label="Latest observation">
    <div className="monitor-meta"><span className="monitor-source">{source?.label??'Local telemetry'} · {stamp?(stale?'Last known':stream?'Client stream':u?'Usage observed':'Recent completion'):'No sample'}</span><span className="monitor-age">{stamp?age(stamp,now)??'Time unavailable':'No observation available'}</span></div>
    <h2 className="monitor-model-name" title={model??undefined}>{model??(stamp?'Unattributed model':'Waiting for measurement')}</h2>
    <dl className="monitor-metrics">{isHermes&&stream?<>{metric(mode==='performance'?'Text delivery TPS':'TPS',number(stream.tps,' t/s'))}{metric(mode==='performance'?'First text':'TTFT',duration(stream.ttftMs))}{metric('Request duration',duration(stream.e2eMs))}{mode==='performance'?metric('Output tokens',compact(stream.outputTokens)):metric('Prompt tokens',compact(stream.promptTokens))}</>:isHermes?<>{metric('Last prompt',compact(u?.promptTokens))}{metric('Last completion',compact(u?.completionTokens))}{metric('Recent turn / E2E',duration(u?u.turnMs:e?.e2eMs??null))}{metric('Cache-read share',number(u?.cacheReadPct??null,'%'))}</>:<>{metric('Output TPS',number(e?.tps??null,' t/s'))}{metric('TTFT',duration(e?.ttftMs??null))}{metric('Turn / E2E',duration(e?.e2eMs??null))}{metric('Context used',number(e?.contextPct??null,'%'))}</>}</dl>
    <p className="monitor-detail">{isHermes?stream?`Output ${compact(stream.outputTokens)} · reasoning ${compact(stream.reasoningTokens)}. Client-observed timing; TPS is an estimate.`:u?`${u.apiCalls??'—'} primary calls (group). Cache share cumulative. Stream hook awaiting measurement.`:'Turn timing only; no verified request counts. Stream hook awaiting measurement.':source?.detail??'Local metadata only. No provider requests.'}</p>
   </section>
   {showTrend&&<figure className="monitor-trend">
    <figcaption>Recent completion latency</figcaption>
    <div className="monitor-trend-bars" role="img" aria-label={'Recent completion latency, oldest to newest: '+trendPoints.map(point=>point.label).join(', ')}>
     {trendPoints.map(({ms,label},i)=><div key={i} title={label} data-unavailable={ms===null} style={ms===null?undefined:{height:(100*ms/maxLatency)+'%'}}/>)}
    </div>
   </figure>}
  </>}
 </div>
 <footer className="monitor-footer"><span>{report?checkedAge?'Checked '+checkedAge:'Check time unavailable':'Checking local data'} · 20s polling</span><button type="button" onClick={()=>void invoke('open_hub')}>Open Hub <ExternalLink size={11}/></button></footer>
 </main>;
}
createRoot(document.getElementById('root')!).render(<Monitor/>);
