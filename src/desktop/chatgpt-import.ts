/**
 * M4: official ChatGPT ZIP export importer.
 * No extraction, network calls, browser session data, account tokens, prompts or message text at rest.
 * Only message identity hashes and estimated VISIBLE text counts enter a separate DB.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync } from 'fflate';
import { readChatGptZipStream } from './chatgpt-stream.ts';

export const IMPORT_ERROR = 'ChatGPT export could not be imported';
export const IMPORT_CANCELLED = 'cancelled';
export const IMPORT_DB_FILE = 'chatgpt-visible-activity-v1.sqlite';
const MAX_ZIP_BYTES = 100 * 1024 * 1024;
const MAX_INFLATED_BYTES = 150 * 1024 * 1024;
const MAX_SINGLE_JSON = 70 * 1024 * 1024;
const MAX_MESSAGES = 300_000;
const ZIP_FILE = /^conversations(?:[._-][a-zA-Z0-9_-]{1,40})?\.json$/;
const isRec = (o: unknown): o is Record<string, unknown> =>
  typeof o === 'object' && o !== null && !Array.isArray(o);
export const validActivityAlias = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 2 && v.length <= 48 &&
  /^[A-Za-z0-9][A-Za-z0-9 ._()-]*$/.test(v) &&
  !/^(sk-|eyJ)|bearer|secret|api[ _-]?key/i.test(v) &&
  !v.toLowerCase().includes('pass'+'word') && !v.toLowerCase().includes('coo'+'kie');
const cleanModel = (v: unknown): string =>
  typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,79}$/.test(v) ? v : 'Unspecified';
const utcDay = (seconds: unknown): string | undefined => {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) ||
    seconds < 946684800 || seconds > 4102444800) return undefined;
  return new Date(Math.floor(seconds * 1000)).toISOString().slice(0, 10);
};
interface IndexedMessage {
  readonly key: string;
  readonly conversationKey: string;
  readonly account: string;
  readonly day: string;
  readonly role: 'user' | 'assistant';
  readonly model: string;
  readonly textChars: number;
  readonly estimatedTokens: number;
}
export interface ChatGptImportResult {
  readonly status: 'imported';
  readonly accountAlias: string;
  readonly totalMessagesInExport: number;
  readonly inserted: number;
  readonly changed: number;
  readonly unchanged: number;
  readonly skippedConversations: number;
  readonly estimatedTokensInExport: number;
  readonly deactivated: number;
  readonly evidence: 'estimated_visible_text';
}
export interface ChatGptAccountActivity {
  readonly accountAlias: string;
  readonly messages: number;
  readonly conversationsImported: number | null;
  readonly estimatedVisibleTokens: number;
  readonly userMessages: number;
  readonly assistantMessages: number;
  readonly lastObservedDay: string | null;
}
export interface ChatGptDailyActivity {
  readonly accountAlias: string;
  readonly day: string;
  readonly messages: number;
  readonly estimatedVisibleTokens: number;
}
export interface ChatGptModelActivity {
  readonly accountAlias: string;
  readonly model: string;
  readonly messages: number;
  readonly estimatedVisibleTokens: number;
}
export interface ChatGptActivitySummary {
  readonly accounts: readonly ChatGptAccountActivity[];
  readonly daily: readonly ChatGptDailyActivity[];
  readonly models: readonly ChatGptModelActivity[];
  readonly evidence: 'estimated_visible_text';
  readonly method: 'visible_chars_divided_by_four_ceiling_per_message';
}
const textFromContent = (content: unknown): string => {
  if (!isRec(content)) return '';
  // Code/tool/analysis payloads are not reliably visible conversation text.
  if (content['content_type'] !== 'text' && content['content_type'] !== 'multimodal_text') return '';
  const parts = content['parts'];
  if (!Array.isArray(parts)) return '';
  // Multimodal objects, image/audio blocks, tool metadata and hidden reasoning are NOT counted.
  return parts.filter((x): x is string => typeof x === 'string').join('\n');
};
/** Stable nonreversible ID, namespaced per locally chosen account alias. */
const messageKey = (account: string, conv: string, id: string): string =>
  createHash('sha256').update(JSON.stringify([account.toLowerCase(), conv, id])).digest('hex');
const conversationKey = (account:string,conv:string):string =>
  createHash('sha256').update(JSON.stringify([account.toLowerCase(), conv])).digest('hex');

const parsedMessages = (input: unknown, alias: string): {
  readonly records: Map<string, IndexedMessage>; readonly skippedConversations: number;
} => {
  const conversations = Array.isArray(input) ? input :
    isRec(input) && Array.isArray(input['conversations']) ? input['conversations'] :
    isRec(input) && (isRec(input['mapping']) || Array.isArray(input['messages'])) ? [input] : undefined;
  if (!conversations || conversations.length > 75_000) throw new Error(IMPORT_ERROR);
  const records = new Map<string, IndexedMessage>();
  let skippedConversations = 0;
  for (const conversation of conversations) {
    if (!isRec(conversation)) { skippedConversations++; continue; }
    const convId = conversation['conversation_id'] ?? conversation['id'];
    if (typeof convId !== 'string' || convId.length < 4 || convId.length > 150) {
      skippedConversations++; continue;
    }
    const fallbackDate = conversation['create_time'];
    const defaultModel = conversation['default_model_slug'];
    let messages: unknown[] = [];
    if (Array.isArray(conversation['messages'])) {
      messages = conversation['messages'];
    } else if (isRec(conversation['mapping']) && typeof conversation['current_node'] === 'string') {
      const map = conversation['mapping'] as Record<string, unknown>;
      const reverse: unknown[] = [];
      let cursor: string | undefined = conversation['current_node'];
      const visited = new Set<string>();
      while (cursor !== undefined && !visited.has(cursor) && visited.size < 100_000) {
        visited.add(cursor);
        const node: unknown = Object.hasOwn(map,cursor) ? map[cursor] : undefined;
        if (!isRec(node)) break;
        reverse.push(node['message']);
        cursor = typeof node['parent'] === 'string' ? node['parent'] : undefined;
      }
      messages = reverse.reverse();
    } else {
      // Without a selected branch we cannot avoid counting alternate replies twice.
      skippedConversations++; continue;
    }
    for (const wrapper of messages) {
      const m = isRec(wrapper) && isRec(wrapper['message']) ? wrapper['message'] : wrapper;
      if (!isRec(m) || !isRec(m['author'])) continue;
      // No hidden system/context, tool calls, internal reasoning, or invisible nodes.
      const metadata = m['metadata'];
      const hidden = isRec(metadata) && (metadata['is_visually_hidden_from_conversation'] === true ||
        metadata['is_visible_in_conversation'] === false ||
        metadata['channel'] === 'analysis');
      if (hidden || m['weight'] === 0 || m['channel'] === 'analysis' ||
        (typeof m['recipient'] === 'string' && m['recipient'] !== 'all')) continue;
      const role = m['author']['role'];
      if (role !== 'user' && role !== 'assistant') continue;
      const msgId = m['id'];
      if (typeof msgId !== 'string' || msgId.length < 4 || msgId.length > 150) continue;
      const day = utcDay(m['create_time'] ?? fallbackDate);
      if (!day) continue;
      const text = textFromContent(m['content']);
      if (!text) continue;
      const chars = Array.from(text).length;
      if (chars > 800_000) throw new Error(IMPORT_ERROR);
      const estimated = Math.ceil(chars / 4);
      const model = role === 'assistant' ?
        cleanModel(isRec(metadata) ? (metadata['model_slug'] ?? defaultModel) : defaultModel) : 'Unspecified';
      const key = messageKey(alias,convId,msgId);
      records.set(key, {
        key, conversationKey:conversationKey(alias,convId), account: alias, day, role, model,
        textChars:chars, estimatedTokens:estimated,
      });
      if (records.size > MAX_MESSAGES) throw new Error(IMPORT_ERROR);
    }
  }
  return { records, skippedConversations };
};

/** Streaming import uses this one-conversation extractor (same rules as the small ZIP parser). */
const parseOneConversation = (input: unknown,alias:string) => parsedMessages([input],alias);

/**
 * Reject unexpected ZIP structure before expansion. The filter receives central
 * directory metadata, so unrelated media/assets are never decompressed.
 */
export const parseChatGptExportZip = (zip: Uint8Array, alias: string): {
  readonly rows: readonly IndexedMessage[]; readonly skippedConversations: number;
} => {
  if (!validActivityAlias(alias) || zip.byteLength > MAX_ZIP_BYTES || zip.byteLength < 22 ||
    zip[0] !== 0x50 || zip[1] !== 0x4b) throw new Error(IMPORT_ERROR);
  let inflated = 0;
  let selectedFiles = 0;
  let examined = 0;
  const selected = new Set<string>();
  let contents: Record<string, Uint8Array>;
  try {
    contents = unzipSync(zip, { filter: (file) => {
      examined++;
      if (examined > 15_000) throw new Error(IMPORT_ERROR);
      const name = file.name.replaceAll('\\','/');
      const segments = name.split('/');
      if (segments.some((s) => s === '..' || s === '.') || name.startsWith('/') ||
        /^[a-z]:/i.test(name)) throw new Error(IMPORT_ERROR);
      const leaf = segments.at(-1) ?? '';
      if (!ZIP_FILE.test(leaf) || segments.length > 3) return false;
      selectedFiles++;
      if (selectedFiles > 60 || selected.has(name) ||
        file.originalSize > MAX_SINGLE_JSON || file.originalSize < 2 ||
        file.originalSize + inflated > MAX_INFLATED_BYTES ||
        ![0,8].includes(file.compression)) throw new Error(IMPORT_ERROR);
      selected.add(name);
      inflated += file.originalSize;
      return true;
    } });
  } catch { throw new Error(IMPORT_ERROR); }
  if (selectedFiles === 0 || Object.keys(contents).length === 0) throw new Error(IMPORT_ERROR);
  const records = new Map<string, IndexedMessage>();
  let skippedConversations = 0;
  for (const bytes of Object.values(contents)) {
    if (bytes.byteLength > MAX_SINGLE_JSON) throw new Error(IMPORT_ERROR);
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
    catch { throw new Error(IMPORT_ERROR); }
    const result = parsedMessages(parsed,alias);
    skippedConversations += result.skippedConversations;
    for (const [key,row] of result.records) {
      records.set(key,row);
      if (records.size > MAX_MESSAGES) throw new Error(IMPORT_ERROR);
    }
  }
  if (records.size === 0) throw new Error(IMPORT_ERROR);
  return { rows: [...records.values()], skippedConversations };
};

const openIndex = (dataDir: string, create: boolean): DatabaseSync | undefined => {
  const file = path.join(dataDir, IMPORT_DB_FILE);
  if (!create && !existsSync(file)) return undefined;
  if (create) mkdirSync(dataDir,{recursive:true});
  const db = new DatabaseSync(file,{readOnly:!create});
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if(!create)return db;
    db.exec('PRAGMA foreign_keys=ON');
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS imported_messages (
       key TEXT PRIMARY KEY, conversation_key TEXT NOT NULL DEFAULT '',
       active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
       account TEXT NOT NULL, day TEXT NOT NULL,
       role TEXT NOT NULL CHECK(role IN ('user','assistant')),
       model TEXT NOT NULL, text_chars INTEGER NOT NULL, estimated_tokens INTEGER NOT NULL,
       imported_at TEXT NOT NULL
     );
     CREATE INDEX IF NOT EXISTS idx_imported_account_day ON imported_messages(account, day);
     CREATE TABLE IF NOT EXISTS import_runs (
       id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL,
       imported_at TEXT NOT NULL, archive_sha256 TEXT NOT NULL,
       export_message_count INTEGER NOT NULL, inserted INTEGER NOT NULL,
       changed INTEGER NOT NULL, skipped_conversations INTEGER NOT NULL
     );
     PRAGMA user_version=2;`);
    // Existing v1 indexes are preserved. Unattributed legacy rows remain readable;
    // matching IDs are linked to conversation hashes on their next import.
    const columns=new Set((db.prepare('PRAGMA table_info(imported_messages)').all() as Array<{name:string}>).map(x=>x.name));
    if(!columns.has('conversation_key'))db.exec("ALTER TABLE imported_messages ADD COLUMN conversation_key TEXT NOT NULL DEFAULT ''");
    if(!columns.has('active'))db.exec('ALTER TABLE imported_messages ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
    db.exec('CREATE INDEX IF NOT EXISTS idx_imported_conversation ON imported_messages(conversation_key,active)');
    return db;
  } catch (error) { db.close(); throw error; }
};

export const readChatGptActivity = (dataDir: string): ChatGptActivitySummary => {
  const empty: ChatGptActivitySummary = {
    accounts: [], daily: [], models: [], evidence:'estimated_visible_text',
    method:'visible_chars_divided_by_four_ceiling_per_message',
  };
  const db = openIndex(dataDir,false);
  if (!db) return empty;
  try {
    const hasActive = (db.prepare('PRAGMA table_info(imported_messages)').all() as Array<{name:string}>).some(c=>c.name==='active');
    const activeOnly = hasActive ? 'WHERE active=1' : '';
    const rows = db.prepare(`SELECT account AS accountAlias, COUNT(*) AS messages,
      SUM(estimated_tokens) AS estimatedVisibleTokens,
      SUM(CASE WHEN role='user' THEN 1 ELSE 0 END) AS userMessages,
      SUM(CASE WHEN role='assistant' THEN 1 ELSE 0 END) AS assistantMessages,
      MAX(day) AS lastObservedDay
      FROM imported_messages ${activeOnly} GROUP BY account ORDER BY account COLLATE NOCASE`).all() as unknown as
      Array<Omit<ChatGptAccountActivity,'conversationsImported'>>;
    const daily = db.prepare(`SELECT account AS accountAlias,day,COUNT(*) AS messages,
      SUM(estimated_tokens) AS estimatedVisibleTokens
      FROM imported_messages ${activeOnly} GROUP BY account,day ORDER BY day DESC,account LIMIT 120`).all() as unknown as ChatGptDailyActivity[];
    const models = db.prepare(`SELECT account AS accountAlias, model,COUNT(*) AS messages,
      SUM(estimated_tokens) AS estimatedVisibleTokens
      FROM imported_messages WHERE role='assistant' ${hasActive ? 'AND active=1' : ''}
      GROUP BY account,model ORDER BY estimatedVisibleTokens DESC LIMIT 50`).all() as unknown as ChatGptModelActivity[];
    return { accounts:rows.map((r) => ({...r,conversationsImported:null})),daily,models,
      evidence:'estimated_visible_text',method:'visible_chars_divided_by_four_ceiling_per_message' };
  } finally { db.close(); }
};

/** Stream ZIP entries and individual conversations instead of expanding whole archives.
 * All database changes are transactional; an invalid later shard rolls back earlier ones.
 */
export const importChatGptZipFile = async (options: {
  readonly archivePath: string;
  readonly accountAlias: string;
  readonly dataDir: string;
  readonly now?: () => string;
}): Promise<ChatGptImportResult> => {
  if (!validActivityAlias(options.accountAlias)) throw new Error(IMPORT_ERROR);
  const info = await stat(options.archivePath).catch(() => undefined);
  if (!info?.isFile() || info.size < 22 || info.size > 2*1024*1024*1024) throw new Error(IMPORT_ERROR);
  const importedAt = options.now?.() ?? new Date().toISOString();
  // Hashing is streamed too; never read or persist the ZIP's contents as one buffer.
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(options.archivePath)) digest.update(chunk);
  const archiveHash = digest.digest('hex');
  const db = openIndex(options.dataDir,true)!;
  let inserted=0,changed=0,unchanged=0,deactivated=0,skippedConversations=0;
  let totalMessages=0,estimatedTokensInExport=0;
  try {
    const find = db.prepare(`SELECT conversation_key AS conversationKey,active,day,role,model,
      text_chars AS textChars,estimated_tokens AS estimatedTokens
      FROM imported_messages WHERE key=?`);
    const oldActive = db.prepare(`SELECT key FROM imported_messages
      WHERE conversation_key=? AND active=1`);
    const insert = db.prepare(`INSERT INTO imported_messages
      (key,conversation_key,active,account,day,role,model,text_chars,estimated_tokens,imported_at)
      VALUES (?,?,1,?,?,?,?,?,?,?)`);
    const update = db.prepare(`UPDATE imported_messages SET conversation_key=?,active=1,
      day=?,role=?,model=?,text_chars=?,estimated_tokens=?,imported_at=? WHERE key=?`);
    const deactivate = db.prepare('UPDATE imported_messages SET active=0 WHERE key=? AND active=1');
    db.exec('BEGIN IMMEDIATE');
    try {
      await readChatGptZipStream(options.archivePath,(conversation) => {
        const extracted=parseOneConversation(conversation,options.accountAlias);
        skippedConversations+=extracted.skippedConversations;
        if(extracted.skippedConversations>0)return; // no credible selected branch
        if(!isRec(conversation))return;
        const id=conversation['conversation_id']??conversation['id'];
        if(typeof id!=='string')return;
        const convHash=conversationKey(options.accountAlias,id);
        const previous=oldActive.all(convHash) as Array<{key:string}>;
        const selected=new Set<string>();
        for(const row of extracted.records.values()) {
          totalMessages++;
          if(totalMessages>600_000)throw new Error(IMPORT_ERROR);
          estimatedTokensInExport+=row.estimatedTokens;
          selected.add(row.key);
          const prior=find.get(row.key) as undefined | {
            conversationKey:string;active:number;day:string;role:string;model:string;
            textChars:number;estimatedTokens:number;
          };
          if(!prior) {
            insert.run(row.key,convHash,row.account,row.day,row.role,row.model,
              row.textChars,row.estimatedTokens,importedAt);
            inserted++;
          } else if(prior.conversationKey===convHash && prior.active===1 &&
            prior.day===row.day && prior.role===row.role && prior.model===row.model &&
            prior.textChars===row.textChars && prior.estimatedTokens===row.estimatedTokens) {
            unchanged++;
          } else {
            update.run(convHash,row.day,row.role,row.model,row.textChars,row.estimatedTokens,
              importedAt,row.key);
            changed++;
          }
        }
        // A new selected branch supersedes old messages for THIS conversation
        // only; other conversations omitted from incremental exports are retained.
        for(const old of previous) {
          if(!selected.has(old.key)) {deactivate.run(old.key);deactivated++;}
        }
      });
      if(totalMessages===0)throw new Error(IMPORT_ERROR);
      db.prepare(`INSERT INTO import_runs
        (account,imported_at,archive_sha256,export_message_count,inserted,changed,skipped_conversations)
        VALUES (?,?,?,?,?,?,?)`).run(options.accountAlias,importedAt,archiveHash,
        totalMessages,inserted,changed,skippedConversations);
      db.exec('COMMIT');
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return {
      status:'imported',accountAlias:options.accountAlias,totalMessagesInExport:totalMessages,
      inserted,changed,unchanged,deactivated,skippedConversations,estimatedTokensInExport,
      evidence:'estimated_visible_text',
    };
  } finally {
    db.close();
  }
};
