import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { nodeFileIo } from '../src/desktop/atomic-file.ts';
import {
  createUniversalSubscriptionLedger, LEDGER_FILE, LEDGER_ERROR, LEDGER_INPUT_ERROR,
  validateSubscriptionProfile, validateSubscriptionReading,
} from '../src/desktop/subscription-ledger.ts';
const UUIDS = Array.from({length:12},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
const now=()=>new Date('2026-11-10T06:30:00.000Z');
const make = (dir:string) => {
  let count=0;
  return createUniversalSubscriptionLedger({
    dataDir:dir,io:nodeFileIo,now,newId:()=>UUIDS[count++]!,
  });
};
const profile = {provider:'Claude',plan:'Pro',accountLabel:'Personal'};
const usage = (id:string) => ({
  subscriptionId:id,metricLabel:'Model allowance',windowLabel:'Weekly',
  measure:'remaining' as const,unit:'percent' as const,value:72.5,
  resetAt:'2026-11-15T00:00:00.000Z',model:'Opus',agent:'Claude Code',
});
test('dynamic provider catalog supports multiple plans and accounts without cross-provider aggregation',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'aiuh-universal-'));
  try {
    const store=make(dir);await store.load();
    const a=await store.createProfile(profile);
    const b=await store.createProfile({...profile,accountLabel:'Second account'});
    const c=await store.createProfile({provider:'Grok',plan:'Premium',accountLabel:'Personal'});
    const d=await store.createProfile({provider:'ChatGPT',plan:'Plus',accountLabel:'Personal'});
    const e=await store.createProfile({provider:'Perplexity',plan:'Pro',accountLabel:'Personal'});
    assert.equal(store.state().subscriptions.length,5);
    assert.equal(new Set([a.id,b.id,c.id,d.id,e.id]).size,5);
    await assert.rejects(()=>store.createProfile(profile),/Subscription already exists/);
    const [x,y]=await Promise.all([
      store.addReading(usage(a.id)),
      store.addReading({...usage(c.id),metricLabel:'Monthly credits',
        measure:'used',unit:'credits',value:14,limit:100,model:'Grok',agent:'Hermes'}),
    ]);
    assert.equal(x.evidence,'manually_recorded');
    assert.equal(y.value,14);
    assert.equal(store.state().readings.length,2);
    assert.equal(store.state().readings[0]?.subscriptionId,c.id);
    const next=make(dir);await next.load();
    assert.equal(next.state().subscriptions.length,5);
    assert.deepEqual(next.state().readings,store.state().readings);
    assert.equal((await readFile(path.join(dir,LEDGER_FILE),'utf8')).includes('subscription-ledger-v2'),false);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('validates provider, plan, account alias, model, agent and metric separately',()=>{
  assert.deepEqual(validateSubscriptionProfile(profile),profile);
  for(const bad of [
    {...profile,token:'unsafe'}, {...profile,accountLabel:'name@example.com'},
    {...profile,provider:''},{...profile,provider:'https://example.com'},
    {...profile,accountLabel:'sk-not-valid'}, {...profile,plan:'bearer key'},
  ])assert.throws(()=>validateSubscriptionProfile(bad),new RegExp(LEDGER_INPUT_ERROR));
  for(const bad of [
    {...usage(UUIDS[0]!),value:-1},{...usage(UUIDS[0]!),value:101},
    {...usage(UUIDS[0]!),value:NaN},{...usage(UUIDS[0]!),unit:'unknown'},
    {...usage(UUIDS[0]!),model:'name@example.com'},
    {...usage(UUIDS[0]!),resetAt:'2026-02-30T00:00:00.000Z'},
    {...usage(UUIDS[0]!),extraField:'unsafe'},
    {...usage(UUIDS[0]!),limit:100},
  ])assert.throws(()=>validateSubscriptionReading(bad),new RegExp(LEDGER_INPUT_ERROR));
});
test('keeps legacy ChatGPT snapshots unchanged and upgrades only to a separate v2 file',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'aiuh-legacy-'));
  const legacy=[{
    id:UUIDS[5],accountLabel:'ChatGPT primary',window:'five_hour',
    remainingPercent:38.7,resetAt:'2026-11-10T10:00:00.000Z',
    observedAt:'2026-11-10T05:00:00.000Z',evidence:'manually_recorded',
  }];
  const raw=JSON.stringify(legacy)+'\n';
  try {
    await writeFile(path.join(dir,'subscription-observations-v1.json'),raw);
    const store=make(dir);await store.load();
    assert.equal(store.state().subscriptions.length,1);
    assert.equal(store.state().subscriptions[0]?.provider,'ChatGPT');
    assert.equal(store.state().readings[0]?.value,38.7);
    assert.equal(store.state().readings[0]?.observedAt,legacy[0]!.observedAt);
    assert.equal(store.state().readings[0]?.evidence,'legacy_import');
    assert.equal(await readFile(path.join(dir,'subscription-observations-v1.json'),'utf8'),raw);
    assert.equal(JSON.parse(await readFile(path.join(dir,LEDGER_FILE),'utf8')).version,2);
    const reopened=make(dir);await reopened.load();
    assert.equal(reopened.state().readings.length,1);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('corrupt ledger refuses writes and preserves original bytes',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'aiuh-corrupt-v2-'));
  try {
    const invalid='{"version":2,"subscriptions":[],"readings":[{"unknown":"record"}]}';
    await writeFile(path.join(dir,LEDGER_FILE),invalid);
    const store=make(dir);
    await assert.rejects(()=>store.load(),new RegExp(LEDGER_ERROR));
    await assert.rejects(()=>store.createProfile(profile),new RegExp(LEDGER_ERROR));
    assert.equal(await readFile(path.join(dir,LEDGER_FILE),'utf8'),invalid);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('profile edits preserve identity and readings and reject invalid or duplicate labels', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aiuh-edit-profile-'));
  try {
    const store = make(dir);
    await store.load();
    const original = await store.createProfile(profile);
    await store.createProfile({...profile, accountLabel: 'Second account'});
    const reading = await store.addReading(usage(original.id));
    const edited = await store.updateProfile(original.id, {...profile, plan: 'New plan'});
    assert.deepEqual(edited, {...original, plan: 'New plan'});
    const reopened = make(dir);
    await reopened.load();
    assert.deepEqual(reopened.state().subscriptions[0], edited);
    assert.deepEqual(reopened.state().readings, [reading]);

    const file = path.join(dir, LEDGER_FILE);
    const before = await readFile(file, 'utf8');
    await assert.rejects(store.updateProfile(original.id, {...profile, accountLabel: 'SECOND ACCOUNT'}), /Subscription already exists/);
    await assert.rejects(store.updateProfile(original.id, {...profile, accountLabel: 'test@example.com'}), new RegExp(LEDGER_INPUT_ERROR));
    await assert.rejects(store.updateProfile(UUIDS[10]!, profile), new RegExp(LEDGER_INPUT_ERROR));
    assert.equal(await readFile(file, 'utf8'), before);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('failed atomic replacement leaves the old ledger intact; failed readback withholds success', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aiuh-edit-readback-'));
  try {
    let blockRename = false;
    let blockReadback = false;
    const store = createUniversalSubscriptionLedger({dataDir: dir, now, io: {
      ...nodeFileIo,
      async rename(from, to) {
        if (blockRename) throw new Error('Synthetic rename failure');
        await nodeFileIo.rename(from, to);
      },
      async readText(file) {
        if (blockReadback) return undefined;
        return nodeFileIo.readText(file);
      },
    }});
    await store.load();
    const original = await store.createProfile(profile);
    const file = path.join(dir, LEDGER_FILE);
    const before = await readFile(file, 'utf8');
    blockRename = true;
    await assert.rejects(store.updateProfile(original.id, {...profile, plan: 'Not published'}), /Synthetic rename failure/);
    assert.equal(await readFile(file, 'utf8'), before);
    assert.deepEqual(await readdir(dir), [LEDGER_FILE]);
    assert.deepEqual(store.state().subscriptions, [original]);

    blockRename = false;
    blockReadback = true;
    await assert.rejects(store.updateProfile(original.id, {...profile, plan: 'Published but unverified'}), new RegExp(LEDGER_ERROR));
    assert.throws(() => store.state(), new RegExp(LEDGER_ERROR));
    const reopened = make(dir);
    await reopened.load();
    assert.deepEqual(reopened.state().subscriptions, [{...original, plan: 'Published but unverified'}]);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('reading edits preserve owner and observation metadata and validate amounts and reset dates', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aiuh-edit-reading-'));
  try {
    const store = make(dir);
    await store.load();
    const owner = await store.createProfile(profile);
    const other = await store.createProfile({...profile, accountLabel: 'Other account'});
    const original = await store.addReading(usage(owner.id));
    const replacement = {
      subscriptionId: owner.id, metricLabel: 'Subscription fee', windowLabel: '2026-11-01 to 2026-11-30',
      measure: 'used', unit: 'INR', value: 1532.75,
    } as const;
    const edited = await store.updateReading(original.id, replacement);
    assert.deepEqual(edited, {...replacement, id: original.id, evidence: original.evidence, observedAt: original.observedAt});
    const reopened = make(dir);
    await reopened.load();
    assert.deepEqual(reopened.state().readings, [edited]);

    const file = path.join(dir, LEDGER_FILE);
    const before = await readFile(file, 'utf8');
    for (const bad of [
      {...replacement, value: -1}, {...replacement, value: NaN}, {...replacement, value: 1_000_000_000_001},
      {...replacement, limit: 0}, {...replacement, unit: 'percent', value: 200},
      {...replacement, resetAt: '2026-02-30T00:00:00.000Z'}, {...replacement, subscriptionId: other.id},
      {...replacement, observedAt: original.observedAt},
    ]) await assert.rejects(store.updateReading(original.id, bad), new RegExp(LEDGER_INPUT_ERROR));
    await assert.rejects(store.updateReading('invalid-id', replacement), new RegExp(LEDGER_INPUT_ERROR));
    assert.equal(await readFile(file, 'utf8'), before);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('deleting a profile requires removing every linked reading without cascading to other profiles', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aiuh-delete-profile-'));
  try {
    const store = make(dir);
    await store.load();
    const owner = await store.createProfile(profile);
    const other = await store.createProfile({...profile, accountLabel: 'Other account'});
    const otherReading = await store.addReading(usage(other.id));
    const first = await store.addReading(usage(owner.id));
    const [last] = await Promise.all([
      store.addReading({...usage(owner.id), metricLabel: 'Last reading'}),
      assert.rejects(() => store.deleteProfile(owner.id), /Delete the subscription.*readings first/),
    ]);
    const file = path.join(dir, LEDGER_FILE);
    const before = await readFile(file, 'utf8');
    await assert.rejects(() => store.deleteReading(UUIDS[10]!), new RegExp(LEDGER_INPUT_ERROR));
    await assert.rejects(() => store.deleteProfile('invalid-id'), new RegExp(LEDGER_INPUT_ERROR));
    assert.equal(await readFile(file, 'utf8'), before);

    await store.deleteReading(first.id);
    await assert.rejects(() => store.deleteProfile(owner.id), /Delete the subscription.*readings first/);
    await Promise.all([store.deleteReading(last.id), store.deleteProfile(owner.id)]);
    const reopened = make(dir);
    await reopened.load();
    assert.deepEqual(reopened.state(), {subscriptions: [other], readings: [otherReading]});
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
