import type {DashboardSnapshot} from '../../application/snapshot.ts';
import {parseDesktopSettingsPatch,type DesktopSettingsPatch,type DesktopSettingsV1} from '../settings.ts';
const obj=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export function admitFixtureSnapshot(v:Record<string,unknown>,range:{from:string;to:string}):DashboardSnapshot{
 // This is structural lane admission, not validation of every accounting metric.
 const m=v.metadata,l=v.localUsage,c=v.collection;
 if(!obj(m)||!obj(m.range)||m.range.from!==range.from||m.range.to!==range.to||
    typeof m.generatedAt!=='string'||!Number.isFinite(Date.parse(m.generatedAt))||
    !obj(l)||!Array.isArray(l.observations)||!Array.isArray(l.byAgent)||
    !Array.isArray(v.providerUsage)||!obj(v.providerState)||!Array.isArray(v.billing)||
    !obj(c)||!Array.isArray(c.runs))throw Error('Invalid fixture snapshot');
 return v as unknown as DashboardSnapshot;
}
export function fixtureSettingsPatch(patch:DesktopSettingsPatch,current:DesktopSettingsV1,nativeWritableSchedule=false):DesktopSettingsV1{
 // Only the admitted native mode has a durable scheduler settings writer.
 // Sealed fixture controls cannot enable collection or alter the schedule.
 const next=parseDesktopSettingsPatch(patch,current);
 if((!nativeWritableSchedule&&(next.refreshIntervalMinutes!==current.refreshIntervalMinutes||next.runInBackground!==current.runInBackground))||
 next.refreshOnLaunch!==current.refreshOnLaunch||
 next.offline!==current.offline||next.startAtLogin!==current.startAtLogin)
  throw Error('Native fixture operational settings are read-only');
 return next;
}