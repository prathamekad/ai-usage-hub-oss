// Build-time replacement for node:sqlite in local collectors only. SQLite
// never receives a source filename or opens, creates, or locks its sidecars.
import path from 'node:path';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {DatabaseSync as NativeDatabase,constants as sqlite} from 'node:sqlite';
import {checkedPath,readFixtureFile} from './hermes-stream-reader.mjs';

const MEMORY_LIMIT = 128 * 1024 * 1024;
const HERMES_DISK_LIMIT = 8 * 1024 ** 3;
const snapshotRoot = new AsyncLocalStorage();
export const withSnapshotDirectory = (dir,fn) => snapshotRoot.run(dir,fn);
export function checkedSqliteSource(file) {
  const cap = path.basename(file).toLowerCase()==='state.db' ? HERMES_DISK_LIMIT : MEMORY_LIMIT;
  const source = checkedPath(file,'file',cap);
  if (!source.stat.size || source.stat.size%512n!==0n) refuse();
  return {...source,cap};
}
const functions = new Set(['coalesce','count','json_extract','json_type','json_valid','length','like','lower','trim']);
const tables = new Set([
  'sessions','messages','steps','gen_metadata','projection_turns',
  'orchestration_v2_projection_provider_turns','orchestration_v2_projection_nodes','orchestration_v2_projection_runs',
  'cursorDiskKV','message','session_message',
]);
const same = (a,b) => !a || !b ? a===b : ['dev','ino','size','mtimeNs','ctimeNs'].every(k=>a[k]===b[k]);
const refuse = () => {throw Error('Local SQLite snapshot unavailable');};

function optionalStat(file, cap) {
  try { return checkedPath(file,'file',cap).stat; }
  catch (error) { if (error.code!=='ENOENT') throw error; return null; }
}

function pageSizeOf(bytes, length=bytes.length) {
  if (bytes.length<100 || bytes.toString('latin1',0,16)!=='SQLite format 3\0' ||
      ![1,2].includes(bytes[18]) || bytes[19]!==bytes[18]) refuse();
  const encoded = bytes.readUInt16BE(16);
  const size = encoded===1 ? 65536 : encoded;
  if (size<512 || (size & (size-1))!==0 || size-bytes[20]<480 ||
      bytes[21]!==64 || bytes[22]!==32 || bytes[23]!==32 || length%size!==0) refuse();
  return size;
}

function checkPageCount(bytes, pages) {
  // SQLite ignores this field if it is zero or the version-valid-for stamp differs.
  const declared = bytes.readUInt32BE(28);
  if (declared!==0 && bytes.readUInt32BE(24)===bytes.readUInt32BE(92) && declared!==pages) refuse();
}

// The header and every frame use cumulative checksums over 8-byte pairs. All
// stored fields are big-endian, but the magic selects the checksum input order.
// https://sqlite.org/fileformat2.html#the_write_ahead_log
function committedPages(wal, pageSize, mainLength, cap) {
  const headerSize = 32, frameHeaderSize = 24, frameSize = frameHeaderSize+pageSize;
  const maxPages = cap/pageSize;
  if (wal.length<headerSize || (wal.length-headerSize)%frameSize!==0) refuse();
  const magic = wal.readUInt32BE(0);
  if ((magic!==0x377f0682 && magic!==0x377f0683) ||
      wal.readUInt32BE(4)!==3007000 || wal.readUInt32BE(8)!==pageSize) refuse();
  const word = magic===0x377f0682 ? i=>wal.readUInt32LE(i) : i=>wal.readUInt32BE(i);
  let s1=0, s2=0;
  const checksum = (start,end) => {
    for (let i=start;i<end;i+=8) {
      s1=(s1+word(i)+s2)>>>0;
      s2=(s2+word(i+4)+s1)>>>0;
    }
  };
  const verify = i => { if (s1!==wal.readUInt32BE(i) || s2!==wal.readUInt32BE(i+4)) refuse(); };
  checksum(0,24);
  verify(24);
  const salt1 = wal.readUInt32BE(16), salt2 = wal.readUInt32BE(20);
  let lastCommit=0, pages=0, priorEpoch=0, priorSalt=0;
  for (let i=headerSize;i<wal.length;i+=frameSize) {
    const page=wal.readUInt32BE(i), count=wal.readUInt32BE(i+4);
    if (page===0 || page>maxPages || count>maxPages || count!==0 && page>count) refuse();
    const epoch=(salt1-wal.readUInt32BE(i+8))>>>0;
    const salt=wal.readUInt32BE(i+12);
    if (epoch!==0 || salt!==salt2) {
      // SQLite RESTART advances salt-1 and can overwrite only the beginning
      // of the prior WAL. A nonempty committed prefix can be followed by
      // older epochs (short intervening epochs may be entirely overwritten).
      // Ignore their pages; check the local chain within each residual epoch.
      if (!lastCommit || salt===salt2 || epoch===0 || epoch>0x7fffffff || epoch<priorEpoch) refuse();
      if (epoch===priorEpoch) {
        if (salt!==priorSalt) refuse();
        checksum(i,i+8);
        checksum(i+frameHeaderSize,i+frameSize);
        verify(i+16);
      } else {
        priorEpoch=epoch;
        priorSalt=salt;
        s1=wal.readUInt32BE(i+16);
        s2=wal.readUInt32BE(i+20);
      }
      continue;
    }
    if (priorEpoch!==0) refuse();
    checksum(i,i+8);
    checksum(i+frameHeaderSize,i+frameSize);
    verify(i+16);
    if (count!==0) { lastCommit=i; pages=count; }
  }
  if (!lastCommit) refuse();

  // Walk backwards from the last commit. A shrink discards older frames and
  // main pages above its boundary; any subsequent growth must supply them anew.
  const offsets = new Uint32Array(pages+1);
  let ceiling=pages;
  for (let i=lastCommit;i>=headerSize;i-=frameSize) {
    const page=wal.readUInt32BE(i), count=wal.readUInt32BE(i+4);
    if (count!==0) ceiling=Math.min(ceiling,count);
    if (page<=ceiling && offsets[page]===0) offsets[page]=i+frameHeaderSize;
  }
  const basePages = Math.min(mainLength/pageSize,ceiling);
  for (let page=basePages+1;page<=pages;page++) if (!offsets[page]) refuse();
  return {offsets,basePages,pages};
}

function replayWal(main, wal, pageSize) {
  if (main[18]!==2) refuse();
  const {offsets,basePages,pages} = committedPages(wal,pageSize,main.length,MEMORY_LIMIT);
  const length = pages*pageSize;
  const snapshot = length<=main.length ? main.subarray(0,length) : Buffer.alloc(length);
  if (length>main.length) main.copy(snapshot,0,0,basePages*pageSize);
  for (let page=1;page<=pages;page++) {
    const start = offsets[page];
    if (start) wal.copy(snapshot,(page-1)*pageSize,start,start+pageSize);
  }
  if (snapshot[18]!==2 || pageSizeOf(snapshot)!==pageSize) refuse();
  return snapshot;
}

function writeAll(fd, bytes, pos) {
  for (let off=0;off<bytes.length;) {
    const n=fs.writeSync(fd,bytes,off,bytes.length-off,pos+off);
    if (!n) refuse();
    off+=n;
  }
}

// Make two independent, bounded reads, pinning the opened inode at both ends.
// Windows may defer metadata updates, so metadata alone is not a stability proof.
function streamMain(file, stat, cap, out) {
  if (!same(stat,checkedPath(file,'file',cap).stat)) refuse();
  const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
  try {
    const check=()=>{
      const held=fs.fstatSync(fd,{bigint:true});
      if (!held.isFile() || held.nlink!==1n || !same(stat,held)) refuse();
    };
    check();
    const digest=createHash('sha256'), chunk=Buffer.allocUnsafe(1024*1024), size=Number(stat.size);
    for (let pos=0;pos<size;) {
      const n=fs.readSync(fd,chunk,0,Math.min(chunk.length,size-pos),pos);
      if (!n) refuse();
      const slice=chunk.subarray(0,n);
      digest.update(slice);
      if (out!==undefined) writeAll(out,slice,pos);
      pos+=n;
    }
    check();
    if (!same(stat,checkedPath(file,'file',cap).stat)) refuse();
    return digest.digest();
  } finally { fs.closeSync(fd); }
}

function diskSnapshot(abs,stat,cap,journalStat) {
  const root=checkedPath(snapshotRoot.getStore(),'directory').abs;
  const sourceDir=path.dirname(abs), rel=path.relative(sourceDir,root);
  if (!rel || !(rel==='..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel))) refuse();
  const dir=fs.mkdtempSync(path.join(root,'.sqlite-snapshot-'));
  const file=path.join(dir,'snapshot.db');
  const directoryId=checkedPath(dir,'directory').stat;
  const verifyId=(expected,path,kind)=>{
    const current=checkedPath(path,kind,cap).stat;
    if (expected.dev!==current.dev || expected.ino!==current.ino) refuse();
  };
  let fileId;
  const cleanup=()=>{
    verifyId(directoryId,dir,'directory');
    if (fileId) { verifyId(fileId,file,'file'); fs.unlinkSync(file); }
    fs.rmdirSync(dir);
  };
  try {
    const fd=fs.openSync(file,'wx+',0o600);
    try {
      fileId=fs.fstatSync(fd,{bigint:true});
      verifyId(fileId,file,'file');
      const before=streamMain(abs,stat,cap,fd);
      // Pin WAL bytes at a cutoff between the identical main reads. Legitimate
      // appends after that cutoff do not invalidate the already captured view.
      const wal=abs+'-wal', ws=optionalStat(wal,MEMORY_LIMIT);
      const frames=ws?.size ? readFixtureFile(wal,MEMORY_LIMIT) : null;
      if (frames && !frames.equals(readFixtureFile(wal,MEMORY_LIMIT)) || !same(ws,optionalStat(wal,MEMORY_LIMIT)) ||
          !same(journalStat,optionalStat(abs+'-journal',0))) refuse();
      if (!before.equals(streamMain(abs,stat,cap)) || !same(journalStat,optionalStat(abs+'-journal',0))) refuse();
      const header=Buffer.alloc(100), size=Number(stat.size);
      const readHeader=()=>{ if (fs.readSync(fd,header,0,100,0)!==100) refuse(); };
      readHeader();
      const ps=pageSizeOf(header,size);
      let length=size;
      if (frames) {
        if (header[18]!==2) refuse();
        const {offsets,pages}=committedPages(frames,ps,size,cap);
        length=pages*ps;
        fs.ftruncateSync(fd,length);
        for (let page=1;page<=pages;page++) {
          const start=offsets[page];
          if (start) writeAll(fd,frames.subarray(start,start+ps),(page-1)*ps);
        }
        readHeader();
        if (header[18]!==2 || pageSizeOf(header,length)!==ps) refuse();
      }
      checkPageCount(header,length/ps);
      writeAll(fd,Buffer.from([1,1]),18);
    } finally { fs.closeSync(fd); }
    verifyId(directoryId,dir,'directory');
    verifyId(fileId,file,'file');
    return {file,cleanup};
  } catch (error) { cleanup(); throw error; }
}

function readSnapshot(file) {
  try {
    const {abs,stat,cap} = checkedSqliteSource(file);
    const journal = abs+'-journal', wal = abs+'-wal';
    const journalStat = optionalStat(journal,0), walStat = optionalStat(wal,MEMORY_LIMIT);
    if (cap>MEMORY_LIMIT && stat.size+(walStat?.size??0n)>BigInt(MEMORY_LIMIT)) {
      return diskSnapshot(abs,stat,cap,journalStat);
    }
    const checkState = () => {
      if (!same(stat,checkedPath(abs,'file',MEMORY_LIMIT).stat) ||
          !same(journalStat,optionalStat(journal,0)) ||
          !same(walStat,optionalStat(wal,MEMORY_LIMIT))) refuse();
    };
    const main = readFixtureFile(abs,MEMORY_LIMIT);
    const frames = walStat?.size ? readFixtureFile(wal,MEMORY_LIMIT) : null;
    // Bracket both byte reads and compare both files again; some filesystems
    // can defer timestamp updates while the producer still has a handle open.
    checkState();
    if (!main.equals(readFixtureFile(abs,MEMORY_LIMIT)) ||
        frames && !frames.equals(readFixtureFile(wal,MEMORY_LIMIT))) refuse();
    checkState();
    const pageSize = pageSizeOf(main);
    const bytes = frames ? replayWal(main,frames,pageSize) : main;
    checkPageCount(bytes,bytes.length/pageSize);
    return bytes;
  } catch { refuse(); }
}

export class DatabaseSync extends NativeDatabase {
  #cleanup;
  close() {
    try { super.close(); }
    finally { this.#cleanup?.(); this.#cleanup=undefined; }
  }
  constructor(file, options) {
    if (options?.readOnly!==true || typeof file!=='string' ||
        !/^(?:state\.db|statev2\.sqlite|state\.vscdb|opencode.*\.db|[0-9a-f-]{36}\.db)$/i.test(path.basename(file))) refuse();
    const image = readSnapshot(file);
    try {
      super(image.file??':memory:',{readOnly:!!image.file,allowExtension:false,enableDoubleQuotedStringLiterals:false});
    } catch (error) { image.cleanup?.(); throw error; }
    this.#cleanup=image.cleanup;
    try {
      if (Buffer.isBuffer(image)) {
        image[18]=image[19]=1;
        this.deserialize(image);
      }
      this.enableDefensive(true);
      this.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA query_only=ON');
      for (const table of [...tables,'trajectory_metadata_blob']) {
        const info = this.prepare(`PRAGMA main.table_list('${table}')`).get();
        if (info && info.type!=='table') refuse();
      }
      this.setAuthorizer((op,a,b,database,context)=>{
        if (context!==null) return sqlite.SQLITE_DENY;
        if (op===sqlite.SQLITE_SELECT || op===sqlite.SQLITE_TRANSACTION && a==='BEGIN' ||
            op===sqlite.SQLITE_READ && database==='main' && (tables.has(a) || a==='sqlite_master' || a==='trajectory_metadata_blob' && b==='data') ||
            op===sqlite.SQLITE_FUNCTION && functions.has(b) ||
            op===sqlite.SQLITE_PRAGMA && (a==='table_info' && tables.has(b) || a==='query_only' && b==='ON' || a==='busy_timeout' && b==='1000')) {
          return sqlite.SQLITE_OK;
        }
        return sqlite.SQLITE_DENY;
      });
    } catch (error) { this.close(); throw error; }
  }
}
