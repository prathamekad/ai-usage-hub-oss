import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// The release main must not link a path to the withdrawn developer host/CLI.
// This guard is static: compiled parser tests separately verify the dispatch decision.
const main = readFileSync(new URL('./v3-native/src-tauri/src/main.rs',import.meta.url),'utf8');
test('release host does not link the mutable native host or legacy GUI dispatcher',()=>{
  assert.doesNotMatch(main,/\bmod (?:native_host|synthetic_gui);/);
});
test('release host does not link an OS credential client',()=>{
  assert.doesNotMatch(main,/\bmod credential_store;/);
});
