import type {CollectorStatusItem} from './neon-adapter.ts';
const localIds=new Set(['hermes-statedb','antigravity-native','hermes-auth-pool']);
export const previewCollectorScope=(items:readonly CollectorStatusItem[])=>{
 const optional=items.find(c=>c.catalog.id==='antigravity-quota-statusline');
 const connected=optional?.status==='ok'||optional?.status==='partial'||optional?.status==='empty'||optional?.status==='error'||optional?.status==='stale';
 const active=items.filter(c=>localIds.has(c.catalog.id)||(connected&&c.catalog.id==='antigravity-quota-statusline'));
 const healthy=active.filter(c=>c.status==='ok'||c.status==='empty').length;
 const partial=active.filter(c=>c.status==='partial').length;
 const failed=active.length-healthy-partial;
 return {active,healthy,partial,failed,outside:items.length-active.length,optionalConnected:Boolean(connected)};
};