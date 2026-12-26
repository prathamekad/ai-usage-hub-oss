import {test} from 'node:test';
import assert from 'node:assert/strict';
import {subscriptionRoi,quotaAvailability,ROI_FEE,ROI_VALUE,roiPeriodLabel,isRoiAllocation} from '../src/desktop/shared/overview-subscription-kpis.ts';
import type {SubscriptionProfile,SubscriptionReading} from '../src/desktop/shared/subscription-ledger-types.ts';
import type {ExchangeRateProvenance} from '../src/desktop/shared/currency.ts';
import type {QuotaSnapshot} from '../src/domain/records.ts';
import {known,notProvided,unknown} from '../src/domain/availability.ts';
const now=Date.parse('2026-11-30T10:00:00.000Z'), stamp=new Date(now-60000).toISOString();
const p:SubscriptionProfile={id:'p',provider:'Google',plan:'Pro',accountLabel:'Account',createdAt:stamp,source:'manual'};
const range={from:'2026-11-01',to:'2026-11-30'};
const fx={rate:80,isStale:false,status:'manual'} as ExchangeRateProvenance;
const reading=(label:string,value:number,unit:SubscriptionReading['unit']='USD',over:Partial<SubscriptionReading>={}):SubscriptionReading=>({id:label,subscriptionId:p.id,metricLabel:label,windowLabel:roiPeriodLabel(range),measure:'used',unit,value,observedAt:stamp,evidence:'manually_recorded',...over});
test('ROI uses matched periods, latest corrections, same currency and explicit value only',()=>{
 const fee=reading(ROI_FEE,10,'USD'), api=reading(ROI_VALUE,60);
 assert.equal(subscriptionRoi([p],[fee,api],range,fx,false).ratio,6);
 assert.equal(subscriptionRoi([p],[fee,api,reading(ROI_FEE,20,'USD',{observedAt:new Date(now).toISOString()})],range,fx,false).ratio,3);
 assert.equal(subscriptionRoi([p],[fee,api],range,{...fx,isStale:true},false).ratio,6);
 assert.equal(subscriptionRoi([p],[fee,api],range,fx,true).ratio,null);
 assert.equal(subscriptionRoi([p],[fee,{...api,windowLabel:'Monthly'}],range,fx,false).ratio,null);
 assert.equal(subscriptionRoi([p],[fee],range,fx,false).ratio,null);
 assert.equal(subscriptionRoi([p],[{...fee,value:0},api],range,fx,false).ratio,null);
});
const quota=(remaining:number,over:Partial<QuotaSnapshot>={}):QuotaSnapshot=>({sourceId:'antigravity-quota-statusline',collectorId:'q',provider:known('google'),account:known('opaque'),windowKind:'weekly',unit:'percent',limitMode:known('limited'),role:notProvided<string>(),allowance:known(1000),consumed:known(1000-remaining),remaining:known(remaining),windowStart:notProvided<string>(),windowEnd:notProvided<string>(),resetAt:known(new Date(now+3600000).toISOString()),resetIntervalSeconds:notProvided<number>(),provenance:'exact_local',confidence:'high',observedAt:stamp,rawHash:'x',...over});
test('quota counts exclusive states and never promotes standby, stale or receipt-only capacity',()=>{
 const q=[quota(900),quota(200,{windowKind:'low'}),quota(0,{windowKind:'empty'}),quota(900,{windowKind:'stale',observedAt:new Date(now-3600000).toISOString()}),quota(900,{windowKind:'cached',provenance:'reconstructed_local'}),quota(900,{sourceId:'hermes-auth-pool',limitMode:known('available'),allowance:unknown<number>(),remaining:unknown<number>()})];
 const s=quotaAvailability(q,[],80,now);
 assert.deepEqual([s.ready,s.low,s.exhausted,s.unknown,s.total,s.statusOnly],[1,1,1,2,5,1]);
 assert.match(s.nextReset,/1h/);
 assert.equal(quotaAvailability(q,[],80,now+7200000).ready,0);
});
test('manual quota windows work separately and expired values remain unknown',()=>{
 const r=reading('Neon',60,'percent',{measure:'remaining',resetAt:new Date(now+3600000).toISOString()});
 assert.equal(quotaAvailability([],[{profile:p,allReadings:[r]}],80,now).ready,1);
 assert.equal(quotaAvailability([],[{profile:p,allReadings:[{...r,resetAt:stamp}]}],80,now).unknown,1);
 assert.equal(quotaAvailability([quota(0)],[{profile:p,allReadings:[r]}],80,now).total,1);
});

test('ROI allocations and estimated values do not enter the expenditure lane',()=>{
 assert.equal(isRoiAllocation(reading(ROI_FEE,10)),true);
 assert.equal(isRoiAllocation(reading(ROI_VALUE,60)),true);
 assert.equal(isRoiAllocation(reading('Paid invoice',10)),false);
});