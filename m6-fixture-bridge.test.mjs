import {test} from 'node:test';import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {openGenerationStore} from './v3-native/generation-store.mjs';
import {readCompleteGeneration} from './src/desktop/shared/generation-reader.ts';
import {admitFixtureSnapshot,fixtureSettingsPatch} from './src/desktop/shared/fixture-generation.ts';
import {defaultDesktopSettings} from './src/desktop/settings.ts';
const dto=JSON.parse(readFileSync(new URL('./temp/batch13-fixture.json',import.meta.url),'utf8'));
test('actual fixture generation reconstructs and admits expected snapshot',async()=>{const db=new DatabaseSync(':memory:');try{const s=openGenerationStore(db);s.publish(0,dto);const r=await readCompleteGeneration({head:async()=>s.head(),readPage:async(...a)=>s.readPage(...a)});assert.deepEqual(JSON.parse(JSON.stringify(admitFixtureSnapshot(r.snapshot,dto.metadata.range))),dto);}finally{db.close();}});
test('malformed or wrong-range fixture cannot replace display',()=>{assert.throws(()=>admitFixtureSnapshot({...dto,billing:null},dto.metadata.range),/Invalid/);assert.throws(()=>admitFixtureSnapshot(dto,{from:'2026-01-01',to:'2026-01-02'}),/Invalid/);});
test('fixture operational settings cannot silently diverge',()=>{const s=defaultDesktopSettings({offline:true});for(const p of [{refreshIntervalMinutes:5},{offline:false},{runInBackground:false},{refreshOnLaunch:false},{startAtLogin:true}])assert.throws(()=>fixtureSettingsPatch(p,s),/read-only/);assert.equal(fixtureSettingsPatch({theme:'dark'},s).theme,'dark');});
test('actual Rust fixture page responses reconstruct in TypeScript reader',async()=>{
 const wire=JSON.parse(readFileSync(new URL('./temp/batch13-native-wire.json',import.meta.url),'utf8'));
 const result=await readCompleteGeneration({head:async()=>wire.head,readPage:async(g,s,p)=>wire.pages.find(x=>x.generation===g&&x.section===s&&x.page===p)});
 assert.deepEqual(JSON.parse(JSON.stringify(admitFixtureSnapshot(result.snapshot,dto.metadata.range))),dto);
});