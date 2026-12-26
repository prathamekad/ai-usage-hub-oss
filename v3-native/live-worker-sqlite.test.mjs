import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync as Writer} from 'node:sqlite';
import {test} from 'node:test';
import {DatabaseSync as Snapshot,withSnapshotDirectory} from './live-worker-sqlite.mjs';

function fixture(t, pageSize=4096, update='UPDATE sessions SET tokens=99') {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aiuh-sqlite-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const producer=path.join(dir,'producer');
  fs.mkdirSync(producer);
  const source=path.join(producer,'state.db');
  const db=new Writer(source);
  try {
    db.exec(`PRAGMA page_size=${pageSize}; CREATE TABLE sessions(tokens INTEGER,data BLOB);
      CREATE TABLE private_notes(secret TEXT); INSERT INTO sessions VALUES (10,NULL);
      PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0`);
    db.exec('UPDATE sessions SET tokens=41');
    const main=fs.readFileSync(source), committed=fs.readFileSync(source+'-wal');
    db.exec(update);
    const wal=fs.readFileSync(source+'-wal');
    assert.deepEqual(fs.readFileSync(source),main,'fixture transactions must exist only in WAL');
    assert.deepEqual(wal.subarray(0,committed.length),committed);
    const file=path.join(dir,'state.db');
    fs.writeFileSync(file,main);
    fs.writeFileSync(file+'-wal',wal);
    return {file,dir,main,committed,wal,pageSize};
  } finally { db.close(); }
}

function query(file) {
  const db=new Snapshot(file,{readOnly:true});
  try { return db.prepare('SELECT tokens FROM sessions ORDER BY tokens').all().map(row=>row.tokens); }
  finally { db.close(); }
}

// Reseal deliberately modified fixture bytes, so semantic negatives are not
// refused just because the checksum happened to become invalid first.
function reseal(wal, pageSize) {
  const little=wal.readUInt32BE(0)===0x377f0682;
  let a=0,b=0;
  const accumulate=words=>{
    const data=new DataView(words.buffer,words.byteOffset,words.byteLength);
    for (let i=0;i<data.byteLength;i+=8) {
      a=(a+b+data.getUint32(i,little))>>>0;
      b=(b+a+data.getUint32(i+4,little))>>>0;
    }
  };
  accumulate(wal.subarray(0,24));
  wal.writeUInt32BE(a,24);
  wal.writeUInt32BE(b,28);
  for (let i=32;i<wal.length;i+=24+pageSize) {
    accumulate(wal.subarray(i,i+8));
    accumulate(wal.subarray(i+24,i+24+pageSize));
    wal.writeUInt32BE(a,i+16);
    wal.writeUInt32BE(b,i+20);
  }
  return wal;
}

const unavailable=/^Local SQLite snapshot unavailable$/;

test('SQLite replays the last committed pages, including growth with 64 KiB SQLite pages', t=>{
  const {file,dir,main,wal,pageSize}=fixture(t,65536,'INSERT INTO sessions VALUES (99,zeroblob(250000))');
  const finalFrame=wal.length-24-pageSize;
  assert.ok(wal.readUInt32BE(finalFrame+4)>main.length/pageSize,'fixture must grow past main file');
  assert.deepEqual(query(file),[41,99]);
  assert.deepEqual(fs.readFileSync(file),main);
  assert.deepEqual(fs.readFileSync(file+'-wal'),wal);
  assert.deepEqual(fs.readdirSync(dir).sort(),['producer','state.db','state.db-wal']);
});

test('SQLite replays a committed shrink followed by regrowth', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aiuh-sqlite-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'state.db');
  const db=new Writer(file);
  try {
    db.exec(`PRAGMA auto_vacuum=FULL; CREATE TABLE sessions(tokens INTEGER,data BLOB);
      INSERT INTO sessions VALUES (10,zeroblob(50000)); PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0`);
    const mainPages=fs.statSync(file).size/4096;
    db.exec('DELETE FROM sessions');
    const shrink=fs.readFileSync(file+'-wal');
    const pages=bytes=>bytes.readUInt32BE(bytes.length-4096-24+4);
    assert.ok(pages(shrink)<mainPages);
    db.exec('INSERT INTO sessions VALUES (41,zeroblob(50000))');
    const grow=fs.readFileSync(file+'-wal');
    assert.ok(pages(grow)>pages(shrink));
    assert.deepEqual(query(file),[41]);
  } finally { db.close(); }
});

test('SQLite validates but never overlays a complete uncommitted WAL suffix', t=>{
  const {file,committed,wal,pageSize}=fixture(t);
  assert.equal(wal.length-committed.length,24+pageSize,'fixture must have exactly one later frame');
  assert.deepEqual(query(file),[99]);
  wal.writeUInt32BE(0,committed.length+4);
  fs.writeFileSync(file+'-wal',reseal(wal,pageSize));
  assert.deepEqual(query(file),[41]);
});

test('SQLite ignores page-aligned remnants of an older WAL epoch after restart', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aiuh-sqlite-restart-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'state.db');
  const db=new Writer(file);
  try {
    db.exec(`CREATE TABLE sessions(tokens INTEGER,data BLOB); INSERT INTO sessions VALUES (10,NULL);
      PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0`);
    for (const n of [21,22,23,24]) db.exec(`UPDATE sessions SET tokens=${n}`);
    const old=fs.readFileSync(file+'-wal');
    db.exec('PRAGMA wal_checkpoint(RESTART); UPDATE sessions SET tokens=77');
    const main=fs.readFileSync(file), wal=fs.readFileSync(file+'-wal');
    assert.equal(wal.length,old.length);
    assert.equal(wal.readUInt32BE(16),(old.readUInt32BE(16)+1)>>>0);
    assert.deepEqual(wal.subarray(32+4120),old.subarray(32+4120));
    assert.deepEqual(query(file),[77]);
    assert.deepEqual(fs.readFileSync(file),main);
    assert.deepEqual(fs.readFileSync(file+'-wal'),wal);
    // A second one-frame RESTART completely overwrites the previous epoch.
    db.exec('PRAGMA wal_checkpoint(RESTART); UPDATE sessions SET tokens=88');
    const restarted=fs.readFileSync(file+'-wal');
    assert.equal((restarted.readUInt32BE(16)-restarted.readUInt32BE(32+4120+8))>>>0,2);
    assert.deepEqual(query(file),[88]);
    assert.deepEqual(fs.readFileSync(file+'-wal'),restarted);
  } finally { db.close(); }
});

test('SQLite handles both WAL checksum byte orders', t=>{
  const {file,wal,pageSize}=fixture(t);
  assert.deepEqual(query(file),[99]);
  wal.writeUInt32BE(wal.readUInt32BE(0)===0x377f0682 ? 0x377f0683 : 0x377f0682,0);
  fs.writeFileSync(file+'-wal',reseal(wal,pageSize));
  assert.deepEqual(query(file),[99]);
});

test('SQLite refuses torn or inconsistent WAL bytes even after a valid earlier commit', async t=>{
  const {file,wal,committed,pageSize}=fixture(t);
  assert.deepEqual(query(file),[99]);
  const last=committed.length;
  const mutate=(value,offset,seal=true)=>{
    const next=Buffer.from(wal);
    next.writeUInt32BE(value,offset);
    return seal ? reseal(next,pageSize) : next;
  };
  const firstUncommitted=Buffer.from(committed);
  firstUncommitted.writeUInt32BE(0,36);
  for (const [name,bytes] of [
    ['nonempty WAL with no commit',reseal(firstUncommitted,pageSize)],
    ['partial final frame',wal.subarray(0,-1)],
    ['torn header checksum',mutate((wal.readUInt32BE(24)^1)>>>0,24,false)],
    ['incorrect format version',mutate(0,4)],
    ['incorrect page size',mutate(2*pageSize,8)],
    ['wrong frame salt',mutate((wal.readUInt32BE(last+8)+1)>>>0,last+8)],
    ['corrupt frame payload',mutate(0xfefefefe,last+24,false)],
    ['zero page number',mutate(0,last)],
    ['page beyond the cap',mutate(0xffffffff,last)],
    ['snapshot size beyond the cap',mutate(0xffffffff,last+4)],
    ['missing newly claimed page',mutate(wal.readUInt32BE(last+4)+1,last+4)],
  ]) await t.test(name,()=>{
    fs.writeFileSync(file+'-wal',bytes);
    assert.throws(()=>query(file),{message:unavailable});
    assert.deepEqual(fs.readFileSync(file+'-wal'),bytes);
  });
});

test('SQLite keeps clean rollback admission gated and refuses unsafe sidecars', t=>{
  const {file,main,wal}=fixture(t);
  fs.rmSync(file+'-wal');
  assert.deepEqual(query(file),[10],'checkpointed WAL-mode main with no WAL');
  fs.writeFileSync(file+'-wal',Buffer.alloc(0));
  const rollback=Buffer.from(main);
  rollback[18]=rollback[19]=1;
  fs.writeFileSync(file,rollback);
  assert.deepEqual(query(file),[10],'clean rollback-mode database with an empty WAL');
  fs.writeFileSync(file+'-wal',wal);
  assert.throws(()=>query(file),{message:unavailable});
  fs.writeFileSync(file,main);
  fs.writeFileSync(file+'-journal',Buffer.from('nonempty journal'));
  assert.throws(()=>query(file),{message:unavailable});
  fs.rmSync(file+'-journal');
  const alias=file+'-alias';
  fs.linkSync(file+'-wal',alias);
  assert.throws(()=>query(file),{message:unavailable});
  fs.rmSync(alias);
  assert.deepEqual(query(file),[99]);
});

test('non-Hermes SQLite retains its size cap before opening any source content', t=>{
  const {file}=fixture(t);
  assert.deepEqual(query(file),[99]);
  const other=path.join(path.dirname(file),'statev2.sqlite');
  fs.renameSync(file,other);
  fs.truncateSync(other,128*1024*1024+4096);
  const open=t.mock.method(fs,'openSync');
  assert.throws(()=>query(other),{message:unavailable});
  assert.equal(open.mock.callCount(),0);
});

test('private large snapshot verifies main bytes and never unlinks a replaced scratch file', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aiuh-large-custody-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const producer=path.join(dir,'source'), scratch=path.join(dir,'scratch');
  fs.mkdirSync(producer); fs.mkdirSync(scratch);
  const file=path.join(producer,'state.db'), writer=new Writer(file);
  try {
    writer.exec('CREATE TABLE sessions(tokens INTEGER); INSERT INTO sessions VALUES(99); CREATE TABLE padding(data BLOB); INSERT INTO padding VALUES(zeroblob(134217728))');
  } finally { writer.close(); }
  withSnapshotDirectory(scratch,()=>{
    const db=new Snapshot(file,{readOnly:true});
    assert.equal(db.prepare('SELECT tokens FROM sessions').get().tokens,99);
    assert.throws(()=>db.exec('SELECT * FROM padding'),/not authorized|prohibited/i);
    const tmp=db.location();
    // Inject replacement after SQLite releases the private copy, before unlink.
    const close=Writer.prototype.close;
    const hook=t.mock.method(Writer.prototype,'close',function(){
      close.call(this);
      fs.renameSync(tmp,tmp+'.saved');
      fs.writeFileSync(tmp,'unrelated');
    });
    assert.throws(()=>db.close());
    hook.mock.restore();
    assert.equal(fs.readFileSync(tmp,'utf8'),'unrelated');
    const before=fs.readdirSync(scratch);
    const read=fs.readSync; let passes=0;
    t.mock.method(fs,'readSync',(fd,buf,off,len,pos)=>{
      const n=read(fd,buf,off,len,pos);
      if (pos===0 && len>=1024 && ++passes===2) buf[off]^=1;
      return n;
    });
    assert.throws(()=>query(file),{message:unavailable});
    assert.equal(passes,2);
    assert.deepEqual(fs.readdirSync(scratch),before);
  });
});

test('SQLite refuses equal-length read disagreement even when file metadata is stable', t=>{
  const {file,wal}=fixture(t);
  assert.deepEqual(query(file),[99]);
  const read=fs.readSync;
  let walReads=0;
  t.mock.method(fs,'readSync',(fd,buffer,offset,length,position)=>{
    const used=read(fd,buffer,offset,length,position);
    if (position===0 && used===wal.length && buffer.subarray(0,used).equals(wal) && ++walReads===2) {
      buffer[used-1]^=1;
    }
    return used;
  });
  assert.throws(()=>query(file),{message:unavailable});
  assert.equal(walReads,2);
});

test('SQLite admits only the data column of Antigravity workspace metadata', t=>{
  const {file}=fixture(t,4096,"CREATE TABLE trajectory_metadata_blob(data BLOB, private_text TEXT); INSERT INTO trajectory_metadata_blob VALUES (x'0102','unrelated')");
  const db=new Snapshot(file,{readOnly:true});
  try {
    assert.deepEqual([...db.prepare('SELECT CASE WHEN length(data) BETWEEN 1 AND 1048576 THEN data END AS data FROM trajectory_metadata_blob LIMIT 2').get().data],[1,2]);
    assert.throws(()=>db.prepare('SELECT private_text FROM trajectory_metadata_blob'),/prohibited|not authorized/i);
  } finally {db.close();}
});

test('SQLite applies the untrusted SQL authorizer to deserialized WAL data', t=>{
  const {file}=fixture(t);
  const db=new Snapshot(file,{readOnly:true});
  try {
    assert.equal(db.prepare('SELECT tokens FROM sessions').get().tokens,99);
    for (const sql of ['SELECT secret FROM private_notes','DELETE FROM sessions',"ATTACH ':memory:' AS other",
      'PRAGMA query_only=OFF','SELECT random()']) {
      assert.throws(()=>db.exec(sql),/not authorized|prohibited/i,sql);
    }
  } finally { db.close(); }
});
