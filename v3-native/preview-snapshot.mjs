import {createHmac} from 'node:crypto';
import {loadDashboardSnapshot} from '../src/application/dashboard.ts';
export function makePreviewSnapshot(db,range,now,salt){
const anon=(kind,v)=>typeof v==='string'&&v?kind+'-'+createHmac('sha256',salt).update(v).digest('hex').slice(0,12):v;
const redactMetric=(v,kind='account')=>v?.state==='known'?{...v,value:anon(kind,v.value)}:v;
const safeDiagnosticMessages=new Map([['perf_source_incomplete','Performance source incomplete; prior observations may remain available.'],['usage_regression_preserved','Regressive incoming token observations were withheld; prior records retained.']]);
function redact(value){
 if(Array.isArray(value))return value.map(redact);
 if(!value||typeof value!=='object')return value;
 const o={};
 for(const [k,v] of Object.entries(value)){
  if(k==='diagnostics'){o[k]=Array.isArray(v)?v.map(d=>({level:d.level,code:d.code,message:safeDiagnosticMessages.get(d.code)??(['hermes_model_reconciliation','hermes_daily_attribution','hermes_turn_attribution','hermes_ledger_baseline','hermes_ledger_primary','hermes_ledger_ambiguous','hermes_ledger_auxiliary','hermes_auxiliary_task','hermes_perf_cache','agy_native_coverage','agy_unverified_generation','agy_native_read','agy_preview_preserved','agy_quota_not_connected','hermes_auth_pool_read','hermes_cli_not_found','hermes_auth_list_failed'].includes(d.code)?d.message:'Diagnostic detail withheld in read-only preview')})):undefined;continue;}
  if(k==='invoiceId'){o[k]=typeof v==='string'?anon(k,v):redactMetric(v,k);continue;}
  if(k==='account'){o[k]=typeof v==='string'?anon('account',v):redactMetric(v);continue;}
  if(['projectId','projectLabel','sessionId','sessionKey','naturalKey','eventSeq','rawHash','organizationId','workspaceId','accountId','accountLabel','recordKey'].includes(k)){o[k]=anon(k,v);continue;}
  o[k]=redact(v);
 }
 return o;
}
 const s=redact(loadDashboardSnapshot(db,range,{now:()=>now,timeZone:'Asia/Kolkata'}));
 for(const lane of ['byProject','bySession'])s.localUsage[lane]=s.localUsage[lane].map(r=>({...r,key:anon(lane,r.key),label:anon(lane,r.label)}));
 const has=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='preview_reasoning_config'").get();
 if(has)s.reasoningConfig=db.prepare('SELECT model,effort,SUM(sessions) sessions FROM preview_reasoning_config WHERE day>=? AND day<=? GROUP BY model,effort ORDER BY sessions DESC,model,effort').all(range.from,range.to);
 return s;
}