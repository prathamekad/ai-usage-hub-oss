import type { SubscriptionReading, SubscriptionProfile } from './subscription-ledger-types.ts';
import type { QuotaSnapshot } from '../../domain/records.ts';
import type { ExchangeRateProvenance } from './currency.ts';
import type { DashboardRange } from './ranges.ts';
import { rangeLabel } from './ranges.ts';
import { latestQuotaReadings, quotaResetLabel } from './quota-display.ts';

export const ROI_FEE = 'Subscription fee';
export const ROI_VALUE = 'Subscription API value';
export const roiPeriodLabel = rangeLabel;
export const isRoiAllocation = (r: SubscriptionReading): boolean => r.metricLabel === ROI_VALUE || r.metricLabel === ROI_FEE;
export function latestRoiReading(readings: readonly SubscriptionReading[], profileId:string, label:string, range:DashboardRange): SubscriptionReading | undefined {
  const rows = readings.filter(r=>r.subscriptionId===profileId && r.metricLabel===label && r.windowLabel===roiPeriodLabel(range) && (r.unit==='USD'||r.unit==='INR') && !r.model && !r.agent && Number.isFinite(Date.parse(r.observedAt))).sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt));
  const first = rows[0];
  if (!first) return undefined;
  const tied = rows.filter(r => Date.parse(r.observedAt) === Date.parse(first.observedAt));
  if (tied.some(r=>r.unit!==first.unit||r.value!==first.value||r.measure!==first.measure||r.limit!==first.limit)) return undefined;
  return first;
}
const validAllocation = (r: SubscriptionReading | undefined): r is SubscriptionReading =>
  !!r && Number.isFinite(r.value) && r.value >= 0 && r.measure === 'used' && r.limit === undefined && r.resetAt === undefined;

// This is a manual period allocation, not evidence of an actual payment.
// Untyped monetary observations, credit balances and budget limits are excluded.
export function periodFeeAllocations(profiles:readonly SubscriptionProfile[],readings:readonly SubscriptionReading[],range:DashboardRange,filtered:boolean) {
  const accepted = filtered ? [] : [...new Set(profiles.map(p=>p.id))].map(id=>latestRoiReading(readings,id,ROI_FEE,range)).filter(validAllocation);
  const total=(unit:'USD'|'INR')=>{const rows=accepted.filter(r=>r.unit===unit);const n=rows.reduce((sum,r)=>sum+r.value,0);return rows.length&&Number.isFinite(n)?n:null;};
  return {usdTotal:total('USD'),inrTotal:total('INR'),readingCount:accepted.length,note:'Manually attributed fees for the exact selected period only; not verified cash expenditure. Balances, budgets and unrelated periods excluded.'};
}
export interface RoiSummary { ratio: number | null; valueUsd: number | null; spendUsd: number | null; currency: 'USD'|'INR'|null; valueAmount:number|null; spendAmount:number|null; matched: number; profiles: number; reason: string; }
export function subscriptionRoi(profiles: readonly SubscriptionProfile[], readings: readonly SubscriptionReading[], range: DashboardRange, _displayFx: ExchangeRateProvenance, filtered: boolean): RoiSummary {
  const ids=[...new Set(profiles.map(p=>p.id))];
  const unavailable = (reason: string): RoiSummary => ({ratio:null,valueUsd:null,spendUsd:null,currency:null,valueAmount:null,spendAmount:null,matched:0,profiles:ids.length,reason});
  if (filtered) return unavailable('Clear usage filters for period ROI');
  let spend=0,value=0,matched=0;
  let currency:'USD'|'INR'|null=null;
  let missingFx=false;
  for(const id of ids){
    const fee=latestRoiReading(readings,id,ROI_FEE,range), api=latestRoiReading(readings,id,ROI_VALUE,range);
    if(!validAllocation(fee)||!validAllocation(api))continue;
    if(fee.unit!==api.unit){missingFx=true;continue;}
    if(fee.unit!=='USD'&&fee.unit!=='INR')continue;
    if(currency!==null&&currency!==fee.unit)return unavailable('Multiple currencies: pinned period FX required for aggregate ROI');
    currency=fee.unit;spend+=fee.value;value+=api.value;matched++;
  }
  if(missingFx)return unavailable('Mixed-currency period evidence requires pinned historical FX; display FX is not used');
  if(!matched)return unavailable('Record matching fee and API value in the same currency');
  if(!(spend>0)||!Number.isFinite(spend)||!Number.isFinite(value)||!Number.isFinite(value/spend))return {...unavailable('Positive subscription fee required'),matched};
  return {ratio:value/spend,valueUsd:currency==='USD'?value:null,spendUsd:currency==='USD'?spend:null,currency,valueAmount:value,spendAmount:spend,matched,profiles:ids.length,reason:'Manually attributed same-period, same-currency API-equivalent value / fees; not realized savings.'};
}
type QuotaState = 'ready'|'low'|'exhausted'|'unknown';
interface Window { state: QuotaState; reset?: string; }
export interface QuotaWindowCounts {ready:number;low:number;exhausted:number;unknown:number;total:number;nextReset:string;}
export interface QuotaSummary { providerWindows:QuotaWindowCounts; manualWindows:QuotaWindowCounts; ready:number; low:number; exhausted:number; unknown:number; total:number; statusOnly:number; source:'provider'|'manual'|'none'; nextReset:string; }
const classify = (remaining:number, allowance:number, threshold:number): QuotaState => {
  if (!Number.isFinite(remaining)||!Number.isFinite(allowance)||allowance<=0||remaining<0||remaining>allowance) return 'unknown';
  return remaining===0?'exhausted':(100*(1-remaining/allowance)>=threshold-1e-9?'low':'ready');
};
const fresh = (stamp:string,reset:string|undefined,now:number) => {
  const ts=Date.parse(stamp), end=reset===undefined?null:Date.parse(reset);
  return Number.isFinite(ts)&&ts<=now+60000&&now-ts<=15*60000&&(end===null||(Number.isFinite(end)&&end>now));
};
// Hermes status is a routing observation, not measured provider capacity.
export function hermesPoolStatus(quotas:readonly QuotaSnapshot[],now:number) {
 let available=0,blocked=0,unknown=0;
 for(const q of quotas.filter(q=>q.sourceId==='hermes-auth-pool')){
  if(!fresh(q.observedAt,undefined,now)||q.limitMode.state!=='known'){unknown++;continue;}
  const mode=q.limitMode.value;
  if(mode==='available')available++;
  else if(['exhausted','rate_limited','auth_invalid','disabled'].includes(mode))blocked++;
  else unknown++;
 }
 return {available,blocked,unknown,total:available+blocked+unknown};
}
export function quotaAvailability(quotas:readonly QuotaSnapshot[], profiles:readonly {profile:SubscriptionProfile;allReadings:readonly SubscriptionReading[]}[], threshold:number, now:number):QuotaSummary {
  const statusOnly=quotas.filter(q=>q.sourceId==='hermes-auth-pool').length;
  const automatic=quotas.filter(q=>q.sourceId!=='hermes-auth-pool' && q.unit!=='usd' && q.account.state==='known');
  const providerWindows:Window[]=[];
  const manualWindows:Window[]=[];
  // Do not mix manual and automatic observations: the same pool could appear in both.
  // Account aliases are not verified identities. Keep both evidence lanes separate.
  if (automatic.length) {
    for (const q of automatic) {
      const reset=q.resetAt.state==='known'?q.resetAt.value:undefined;
      const usable=fresh(q.observedAt,reset,now) && q.limitMode.state==='known' && q.limitMode.value==='limited' &&
        // A statusline receipt without provider timestamp is not verified current capacity.
        !(q.sourceId==='antigravity-quota-statusline' && q.provenance!=='exact_local');
      const state=usable&&q.allowance.state==='known'&&q.remaining.state==='known'?classify(q.remaining.value,q.allowance.value,threshold):'unknown';
      providerWindows.push({state,...(state!=='unknown'&&reset?{reset}:{})});
    }
  }
  {
    for(const p of profiles) {
      for(const r of latestQuotaReadings(p.allReadings)) {
        const cap=r.unit==='percent'?100:r.limit;
        const usable=fresh(r.observedAt,r.resetAt,now)&&cap!==undefined;
        const state=usable?classify(r.measure==='remaining'?r.value:cap!-r.value,cap!,threshold):'unknown';
        manualWindows.push({state,...(state!=='unknown'&&r.resetAt?{reset:r.resetAt}:{})});
      }
    }
  }
  const summarize=(windows:Window[]):QuotaWindowCounts=>{
    const count=(state:QuotaState)=>windows.filter(w=>w.state===state).length;
    const next=windows.flatMap(w=>w.reset?[w.reset]:[]).sort((a,b)=>Date.parse(a)-Date.parse(b))[0];
    return {ready:count('ready'),low:count('low'),exhausted:count('exhausted'),unknown:count('unknown'),total:windows.length,nextReset:next?quotaResetLabel(next,now):'Reset not reported'};
  };
  const provider=summarize(providerWindows), manual=summarize(manualWindows);
  const measured=(s:QuotaWindowCounts)=>s.ready+s.low+s.exhausted;
  const source=measured(provider)>0?'provider':measured(manual)>0?'manual':provider.total?'provider':manual.total?'manual':'none';
  const primary=source==='manual'?manual:provider;
  return {...primary,statusOnly,source,providerWindows:provider,manualWindows:manual};
}