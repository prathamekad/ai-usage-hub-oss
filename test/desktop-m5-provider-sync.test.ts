import {test} from 'node:test';
import assert from 'node:assert/strict';
import type { DashboardSnapshot } from '../src/application/snapshot.ts';
import type { CredentialStatus } from '../src/desktop/credentials.ts';
import {buildProviderSyncOverview} from '../src/desktop/shared/provider-sync-health.ts';

const at = new Date('2026-11-10T13:00:00.000Z');
const run = (sourceId:string,status:string,minutesAgo:number,records=1) => ({
  sourceId,status,startedAt:new Date(at.getTime()-(minutesAgo+1)*60000).toISOString(),
  finishedAt:new Date(at.getTime()-minutesAgo*60000).toISOString(),records,
});
const snapshot = (...runs: ReturnType<typeof run>[]) => ({
  collection: {runs},
}) as Pick<DashboardSnapshot,'collection'>;
const credentials: CredentialStatus[] = [
  {name:'OPENAI_ADMIN_KEY',configured:true,source:'app_store'},
  {name:'ANTHROPIC_ADMIN_KEY',configured:true,source:'session'},
  {name:'XAI_MANAGEMENT_API_KEY',configured:false,source:'missing'},
  {name:'BAI_API_KEY',configured:false,source:'missing'},
];
const settings = {offline:false,refreshIntervalMinutes:15 as const,refreshOnLaunch:true};

test('M5 provider sync reports per-collector evidence, not credential possession as success',()=>{
  const view=buildProviderSyncOverview(snapshot(
    run('openai-org-costs','ok',1,2),run('openai-org-usage','empty',2,0),
    run('anthropic-org-cost-report','partial',3,1),
    run('anthropic-org-usage','error',4,0),
  ),credentials,settings,at);
  const openai=view.providers.find((x)=>x.id==='openai')!;
  const anthropic=view.providers.find((x)=>x.id==='anthropic')!;
  assert.equal(openai.credentialSource,'app_store');
  assert.equal(openai.outcome,'empty');
  assert.deepEqual(openai.sources.map((s)=>s.outcome),['ok','empty']);
  assert.equal(anthropic.outcome,'error');
  assert.deepEqual(anthropic.sources.map((s)=>s.outcome),['partial','error']);
  assert.equal(view.providers.find((x)=>x.id==='xai')?.outcome,'needs_credential');
  assert.equal(view.providers.find((x)=>x.id==='b-ai')?.outcome,'needs_credential');
  assert.equal(view.refreshIntervalMinutes,15);
  assert.equal('nextRefreshAt' in view,false);
});

test('stale and absent collection runs never appear connected just because a key exists',()=>{
  const view=buildProviderSyncOverview(snapshot(
    run('openai-org-costs','ok',65),
    run('openai-org-usage','ok',5),
  ),credentials,settings,at);
  const openai=view.providers.find((x)=>x.id==='openai')!;
  assert.deepEqual(openai.sources.map((s)=>s.outcome),['stale','ok']);
  assert.equal(openai.outcome,'stale');
  assert.equal(view.providers.find((x)=>x.id==='anthropic')?.outcome,'no_recent_run');
});

test('offline mode masks reporting as paused without wiping historic observations',()=>{
  const view=buildProviderSyncOverview(snapshot(run('openai-org-usage','ok',2)),
    credentials,{...settings,offline:true},at);
  assert.equal(view.offline,true);
  const p=view.providers.find((x)=>x.id==='openai')!;
  assert.equal(p.outcome,'offline');
  assert.ok(p.sources.every((s)=>s.rawStatus===undefined));
});

test('unknown status fails closed, and newest run for a repeated source takes precedence',()=>{
  const view=buildProviderSyncOverview(snapshot(
    run('openai-org-costs','error',1),run('openai-org-costs','ok',35),
    run('openai-org-usage','mystery',1),
  ),credentials,settings,at);
  const p=view.providers.find((x)=>x.id==='openai')!;
  assert.equal(p.sources[0]?.rawStatus,'error');
  assert.equal(p.sources[1]?.outcome,'unavailable');
  assert.equal(p.outcome,'error');
});

test('provider health never exports credential material, balances or raw diagnostics',()=>{
  const raw=JSON.stringify(buildProviderSyncOverview(snapshot(
    run('openai-org-costs','ok',2),
  ),credentials,settings,at));
  for(const field of ['tokenValue','secret','requestBody','balanceAmount','authorization','rawPayload'])
    assert.equal(raw.toLowerCase().includes(field.toLowerCase()),false);
});
