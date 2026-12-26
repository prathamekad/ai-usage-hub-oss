import {test} from 'node:test';import assert from 'node:assert/strict';
import {subscriptionRoi,periodFeeAllocations,quotaAvailability,ROI_FEE,ROI_VALUE,roiPeriodLabel} from './src/desktop/shared/overview-subscription-kpis.ts';
import {known,notProvided} from './src/domain/availability.ts';
const now=Date.parse('2026-12-05T10:00:00Z'), stamp=new Date(now-60000).toISOString(), range={from:'2026-11-01',to:'2026-11-30'};
const profile={id:'p',provider:'Google',plan:'Pro',accountLabel:'fixture',createdAt:stamp,source:'manual'};
const read=(metricLabel,value,unit='USD',over={})=>({id:metricLabel,subscriptionId:'p',metricLabel,windowLabel:roiPeriodLabel(range),measure:'used',unit,value,observedAt:stamp,evidence:'manually_recorded',...over});
const fx=rate=>({rate,isStale:false,status:'manual'});
test('FIN-001 prior-period credit and monetary balances never count as period fees',()=>{
 const r=periodFeeAllocations([profile],[read('Balance',200,'USD',{windowLabel:'2026-10-01 to 2026-10-31',measure:'remaining'}),read('Budget',500),read(ROI_VALUE,60)],range,false);
 assert.equal(r.usdTotal,null);assert.equal(r.readingCount,0);
});
test('FIN-001 exact period fees count latest allocation once; other periods, balances and API value excluded',()=>{
 const r=periodFeeAllocations([profile],[read(ROI_FEE,10),read(ROI_FEE,20,'USD',{observedAt:new Date(now).toISOString()}),read(ROI_FEE,50,'USD',{windowLabel:'2026-10-01 to 2026-10-31'}),read(ROI_VALUE,100),read('Balance',200)],range,false);
 assert.equal(r.usdTotal,20);assert.equal(r.readingCount,1);
});
test('FIN-001 invalid allocation and filtered population do not produce a fee',()=>{
 assert.equal(periodFeeAllocations([profile],[read(ROI_FEE,20,'USD',{measure:'remaining'})],range,false).usdTotal,null);
 assert.equal(periodFeeAllocations([profile],[read(ROI_FEE,20)],range,true).usdTotal,null);
});
test('FIN-002 historical cross-currency ROI fails closed until a pinned historical FX exists',()=>{
 for(const rate of [80,100])assert.equal(subscriptionRoi([profile],[read(ROI_FEE,800,'INR'),read(ROI_VALUE,20)],range,fx(rate),false).ratio,null);
});
test('FIN-002 same-currency INR ROI is invariant to current FX',()=>{
 for(const rate of [80,100]){const a=subscriptionRoi([profile],[read(ROI_FEE,800,'INR'),read(ROI_VALUE,1600,'INR')],range,fx(rate),false);assert.equal(a.ratio,2);assert.equal(a.currency,'INR');assert.equal(a.valueAmount,1600);assert.equal(a.spendUsd,null);}
});
test('FIN-002 multiple currencies cannot aggregate into a fabricated global ratio',()=>{
 const b={...profile,id:'b'};const r=[read(ROI_FEE,20),read(ROI_VALUE,40),read(ROI_FEE,800,'INR',{subscriptionId:'b'}),read(ROI_VALUE,1600,'INR',{subscriptionId:'b'})];
 assert.equal(subscriptionRoi([profile,b],r,range,fx(80),false).ratio,null);
});
test('FIN-002 tied conflicting corrections are not arbitrarily selected',()=>{
 assert.equal(subscriptionRoi([profile],[read(ROI_FEE,20),read(ROI_FEE,10),read(ROI_VALUE,40)],range,fx(80),false).ratio,null);
});
const q={sourceId:'antigravity-quota-statusline',collectorId:'q',provider:known('google'),account:known('opaque'),windowKind:'weekly',unit:'percent',limitMode:known('limited'),role:notProvided(),allowance:known(100),consumed:known(10),remaining:known(90),windowStart:notProvided(),windowEnd:notProvided(),resetAt:known(new Date(now+3600000).toISOString()),resetIntervalSeconds:notProvided(),provenance:'exact_local',confidence:'high',observedAt:new Date(now-3600000).toISOString(),rawHash:'x'};
const manual={profile,allReadings:[read('pool',60,'percent',{measure:'remaining',windowLabel:'weekly'})]};
test('FIN-003 stale automatic window does not suppress separate manual observations',()=>{
 const r=quotaAvailability([q],[manual],80,now);assert.equal(r.providerWindows.unknown,1);assert.equal(r.manualWindows.ready,1);assert.equal(r.source,'manual');assert.equal(r.ready,1);
});
test('FIN-003 simultaneous measured and manual windows are separate, never added',()=>{
 const r=quotaAvailability([{...q,observedAt:stamp}],[manual],80,now);assert.equal(r.providerWindows.ready,1);assert.equal(r.manualWindows.ready,1);assert.equal(r.source,'provider');assert.equal(r.total,1);
});