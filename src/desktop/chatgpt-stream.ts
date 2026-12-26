/**
 * Bounded, streaming official ChatGPT conversation ZIP reader.
 * Reads only conversations*.json, never extracts ZIP contents to filesystem,
 * and yields one conversation object at a time with backpressure.
 */
import { stat } from 'node:fs/promises';
import * as yauzl from 'yauzl';
import streamArray from 'stream-json/streamers/stream-array.js';

const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB ZIP (attachments skipped)
const MAX_JSON_BYTES = 256 * 1024 * 1024; // one conversation shard
const MAX_TOTAL_JSON_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 70_000;
const MAX_JSON_ENTRIES = 128;
const MAX_CONVERSATIONS = 150_000;
const JSON_NAME = /^conversations(?:[._-][a-zA-Z0-9_-]{1,40})?\.json$/;
export const STREAM_IMPORT_ERROR = 'ChatGPT export could not be imported';
export interface StreamImportStats {
  readonly files: number;
  readonly conversations: number;
  readonly skippedAttachments: number;
}
export const readChatGptZipStream = async (
  archivePath: string, consume: (conversation: unknown) => void,
): Promise<StreamImportStats> => {
  const info = await stat(archivePath).catch(() => undefined);
  if (!info?.isFile() || info.size < 22 || info.size > MAX_ZIP_BYTES) throw new Error(STREAM_IMPORT_ERROR);
  let zip: yauzl.ZipFile;
  try {
    zip = await yauzl.openPromise(archivePath, {
      autoClose:false,lazyEntries:true,decodeStrings:true,
      validateEntrySizes:true,strictFileNames:true,
    });
  } catch { throw new Error(STREAM_IMPORT_ERROR); }
  let examined=0,files=0,conversations=0,skippedAttachments=0,totalJson=0;
  const seen=new Set<string>();
  try {
    await new Promise<void>((resolve,reject) => {
      let finished=false;
      const fail = (_cause:unknown) => {
        if(finished)return;
        finished=true;
        try{zip.close();}catch{}
        reject(new Error(STREAM_IMPORT_ERROR));
      };
      zip.on('error',fail);
      zip.once('end',() => {
        if(finished)return;
        if(files===0 || conversations===0){fail(new Error(STREAM_IMPORT_ERROR));return;}
        finished=true;resolve();
      });
      zip.on('entry',(entry:yauzl.Entry) => {
        if(finished)return;
        try {
          examined++;
          if(examined>MAX_ARCHIVE_ENTRIES)throw new Error(STREAM_IMPORT_ERROR);
          const filename=entry.fileName;
          const parts=filename.split('/');
          if(filename.startsWith('/') || /^[a-z]:/i.test(filename) ||
            parts.some(x=>x==='.' || x==='..' || x==='') && !filename.endsWith('/')) {
            throw new Error(STREAM_IMPORT_ERROR);
          }
          const basename=parts.at(-1)??'';
          if(!JSON_NAME.test(basename) || parts.length>4) {
            skippedAttachments++;
            zip.readEntry();return;
          }
          if(entry.isEncrypted() || !entry.canDecodeFileData() ||
            ![0,8].includes(entry.compressionMethod) ||
            entry.uncompressedSize>MAX_JSON_BYTES || entry.uncompressedSize<2 ||
            files>=MAX_JSON_ENTRIES || totalJson+entry.uncompressedSize>MAX_TOTAL_JSON_BYTES ||
            seen.has(filename))throw new Error(STREAM_IMPORT_ERROR);
          files++;
          totalJson+=entry.uncompressedSize;
          seen.add(filename);
          zip.openReadStream(entry,(err,stream) => {
            if(err || !stream){fail(err);return;}
            // Each StreamArray item is a single conversation: messages are consumed
            // and discarded before reading the next conversation in the shard.
            const decoded=stream.pipe(streamArray.withParserAsStream({
              maxDepth:100,maxPackedLength:4*1024*1024,
            }));
            void (async () => {
              try {
                for await (const chunk of decoded) {
                  if(finished)break;
                  conversations++;
                  if(conversations>MAX_CONVERSATIONS)throw new Error(STREAM_IMPORT_ERROR);
                  consume((chunk as {value:unknown}).value);
                }
                if(!finished)zip.readEntry();
              } catch(error) {
                stream.destroy();
                decoded.destroy();
                fail(error);
              }
            })();
          });
        } catch(error) {fail(error);}
      });
      zip.readEntry();
    });
    return {files,conversations,skippedAttachments};
  } finally {
    try {zip.close();} catch {}
  }
};
