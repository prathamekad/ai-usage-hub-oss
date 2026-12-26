// File admission for the existing JSON/JSONL owners. Raw text never becomes
// an IPC result; the collector's own parser selects telemetry metadata.
import path from 'node:path';
import {readdirSync as readDir} from 'node:fs';
import {checkedPath,readFixtureFile} from './hermes-stream-reader.mjs';
export {existsSync,statSync} from 'node:fs';

export function readdirSync(p,options) {
  return readDir(checkedPath(p,'directory').abs,options);
}

export function readFileSync(p,encoding) {
  if (encoding!=='utf8') throw Error('Unexpected local telemetry encoding');
  const name = path.basename(p);
  const cap = name==='usage-scan-cache-v17.json' ? 16 * 1024 * 1024
    : name.endsWith('.jsonl') ? 64 * 1024 * 1024 : 0;
  if (!cap) throw Error('Unexpected local telemetry source');
  return new TextDecoder('utf-8',{fatal:true}).decode(readFixtureFile(p,cap));
}
