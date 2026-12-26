/**
 * Incremental Antigravity native performance adapter (read-only).
 *
 * Extracts protobuf generation timing (`g.tag 11` TTFT duration, `g.tag 12`
 * streaming generation duration), step wall-clock timestamps (`step.tag 1`,
 * `step.tag 7`), token splits (`g.tag 4`), and context window telemetry
 * (`g.tag 9 -> tag 10`) from `~/.gemini/antigravity/conversations/*.db`.
 * Unchanged files are skipped via `(mtimeMs, sizeBytes)` watermarks.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readAntigravityWorkspace } from '../antigravity-native.ts';
import {
  MAX_TURN_LATENCY_MS,
  finitePositiveMs,
  formatPerfPeriodKey,
  inferPerfProvider,
  opaqueHash,
  roundMs,
  watermarkKey,
} from './common.ts';
import type { PerformanceEventInput } from '../../storage/perf-store.ts';
import { getPerfWatermark, ingestPerformanceEvents, setPerfWatermark } from '../../storage/perf-store.ts';

interface ProtoVal {
  readonly v?: bigint;
  readonly b?: Uint8Array;
  readonly s?: string;
}
type ProtoMap = Map<number, ProtoVal[]>;

const readVarint = (buf: Uint8Array, offset: number): { val: bigint; next: number } => {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  for (let n = 0; n < 10 && pos < buf.length; n++) {
    const b = buf[pos++]!;
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val, next: pos };
    shift += 7n;
  }
  throw new Error('Invalid protobuf varint');
};

const decodeProto = (buf: Uint8Array): ProtoMap => {
  const fields: ProtoMap = new Map();
  let pos = 0;
  let guard = 0;
  while (pos < buf.length && guard < 10_000) {
    guard++;
    const tagR = readVarint(buf, pos);
    pos = tagR.next;
    const fieldNo = Number(tagR.val >> 3n);
    const wire = Number(tagR.val & 7n);
    const arr = fields.get(fieldNo) ?? [];
    if (wire === 0) {
      const r = readVarint(buf, pos);
      pos = r.next;
      arr.push({ v: r.val });
    } else if (wire === 2) {
      const lenR = readVarint(buf, pos);
      pos = lenR.next;
      const len = Number(lenR.val);
      if (!Number.isSafeInteger(len) || len < 0 || pos + len > buf.length) break;
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      let str: string | undefined;
      try {
        str = new TextDecoder('utf8', { fatal: true }).decode(slice);
      } catch {
        str = undefined;
      }
      arr.push({ b: slice, s: str });
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      break;
    }
    fields.set(fieldNo, arr);
  }
  return fields;
};

const decodePackedVarints = (buf: Uint8Array): number[] => {
  const out: number[] = [];
  let pos = 0;
  while (pos < buf.length && out.length < 10_000) {
    const r = readVarint(buf, pos);
    const n = Number(r.val);
    if (Number.isSafeInteger(n) && n >= 0) out.push(n);
    pos = r.next;
  }
  return out;
};

const toTimestampMs = (buf: Uint8Array | undefined): number | undefined => {
  if (!buf) return undefined;
  try {
    const f = decodeProto(buf);
    const sec = Number(f.get(1)?.[0]?.v ?? 0n);
    const nanos = Number(f.get(2)?.[0]?.v ?? 0n);
    if (!Number.isFinite(sec) || sec < 1_577_836_800 || nanos < 0 || nanos >= 1_000_000_000) return undefined;
    return sec * 1000 + nanos / 1e6;
  } catch {
    return undefined;
  }
};

const toDurationMs = (buf: Uint8Array | undefined): number | undefined => {
  if (!buf) return undefined;
  try {
    const f = decodeProto(buf);
    const sec = Number(f.get(1)?.[0]?.v ?? 0n);
    const nanos = Number(f.get(2)?.[0]?.v ?? 0n);
    if (!Number.isFinite(sec) || sec < 0 || nanos < 0 || nanos >= 1_000_000_000) return undefined;
    return sec * 1000 + nanos / 1e6;
  } catch {
    return undefined;
  }
};

const cleanModelLabel = (raw: string | undefined): string | null => {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]*$/.test(trimmed)) return null;
  return trimmed;
};

const protoNum = (m: ProtoMap | undefined, tag: number): number | null => {
  const v = m?.get(tag)?.[0]?.v;
  if (v === undefined) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

const statWithWal = (dbPath: string): { mtimeMs: number; sizeBytes: number } | null => {
  try {
    const base = statSync(dbPath);
    if (!base.isFile()) return null;
    let mtimeMs = base.mtimeMs;
    let sizeBytes = base.size;
    try {
      const wal = statSync(`${dbPath}-wal`);
      if (wal.isFile()) {
        mtimeMs = Math.max(mtimeMs, wal.mtimeMs);
        sizeBytes += wal.size;
      }
    } catch {
      // No WAL file present
    }
    return { mtimeMs, sizeBytes };
  } catch {
    return null;
  }
};

export interface AntigravityPerfOptions {
  readonly conversationsDir?: string;
  readonly home?: string;
  readonly timeZone?: string;
  readonly forceRescan?: boolean;
}

export interface AdapterSyncReport {
  readonly sourceId: 'antigravity-perf' | 'codex-perf' | 'hermes-perf' | 't3code-perf';
  readonly filesScanned: number;
  readonly failedInputs?: number;
  readonly filesSkipped: number;
  readonly eventsParsed: number;
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly conflicts?: number;
}

export const syncAntigravityPerformance = (
  db: DatabaseSync,
  options: AntigravityPerfOptions = {},
): AdapterSyncReport => {
  const baseHome = options.home ?? homedir();
  const dir = options.conversationsDir ?? path.join(baseHome, '.gemini', 'antigravity', 'conversations');
  if (!existsSync(dir)) {
    return { sourceId: 'antigravity-perf', filesScanned: 0, filesSkipped: 0, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
  }

  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((name) => name.endsWith('.db'))
      .sort();
  } catch {
    return { sourceId: 'antigravity-perf', failedInputs: 1, filesScanned: 0, filesSkipped: 0, eventsParsed: 0, inserted: 0, updated: 0, unchanged: 0 };
  }

  let filesScanned = 0;
  let filesSkipped = 0;
  let failedInputs = 0;
  let eventsParsed = 0;
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let conflicts = 0;

  for (const fileName of files) {
    const fullPath = path.join(dir, fileName);
    const stat = statWithWal(fullPath);
    if (!stat) { failedInputs++; continue; }

    // Retry unchanged v2 inputs: that pass could log enrichment as conflicts without applying it.
    const cursorKey = watermarkKey('antigravity-perf-v3', fullPath);
    if (!options.forceRescan) {
      const existingWm = getPerfWatermark(db, cursorKey);
      if (existingWm && Math.abs(existingWm.mtimeMs - stat.mtimeMs) < 1 && existingWm.sizeBytes === stat.sizeBytes) {
        filesSkipped += 1;
        continue;
      }
    }

    filesScanned += 1;
    const sessionKey = opaqueHash(fileName.replace(/\.db$/i, ''), 16);
    const parsedEvents: PerformanceEventInput[] = [];
    let maxIdx = 0;

    let srcDb: DatabaseSync | undefined;
    try {
      srcDb = new DatabaseSync(fullPath, { readOnly: true });
      const tableCheck = srcDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('steps', 'gen_metadata')")
        .all() as Array<{ name: string }>;
      const tables = new Set(tableCheck.map((r) => r.name));
      if (!tables.has('gen_metadata')) continue;
      const projectId = readAntigravityWorkspace(srcDb, baseHome)?.projectId ?? null;

      const stepsByIdx = new Map<number, ProtoMap>();
      if (tables.has('steps')) {
        const stepRows = srcDb
          .prepare('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL')
          .all() as Array<{ idx: number; metadata: Uint8Array }>;
        for (const sRow of stepRows) {
          try {
            stepsByIdx.set(sRow.idx, decodeProto(sRow.metadata));
          } catch {
            // Skip malformed step blob
          }
        }
      }

      const genRows = srcDb
        .prepare('SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx')
        .all() as Array<{ idx: number; data: Uint8Array }>;

      for (const gRow of genRows) {
        maxIdx = Math.max(maxIdx, gRow.idx);
        let top: ProtoMap;
        try {
          top = decodeProto(gRow.data);
        } catch {
          continue;
        }
        const gBuf = top.get(1)?.[0]?.b;
        if (!gBuf) continue;
        let g: ProtoMap;
        try {
          g = decodeProto(gBuf);
        } catch {
          continue;
        }

        const model = cleanModelLabel(g.get(19)?.[0]?.s);
        // Explicit recorded model variants, not a session setting or an estimate from token counts.
        const reasoningEffort = model?.match(/^gemini-[a-z0-9.-]+-tiered-(high|xhigh)$/i)?.[1]?.toLowerCase() ?? null;
        const usageBuf = g.get(4)?.[0]?.b;
        const usage = usageBuf ? decodeProto(usageBuf) : undefined;
        const inputTokens = protoNum(usage, 2);
        const cacheReadTokens = protoNum(usage, 5);
        const reasoningTokens = protoNum(usage, 9);
        const visibleOutputTokens = protoNum(usage, 10);

        const ttftMs = finitePositiveMs(toDurationMs(g.get(11)?.[0]?.b));
        const generationDurationMs = finitePositiveMs(toDurationMs(g.get(12)?.[0]?.b));

        const t9Buf = g.get(9)?.[0]?.b;
        const t9 = t9Buf ? decodeProto(t9Buf) : undefined;
        const t10Buf = t9?.get(10)?.[0]?.b;
        const t10 = t10Buf ? decodeProto(t10Buf) : undefined;
        const ctxWindowRaw = Number(t10?.get(4)?.[0]?.v ?? 0n);
        const ctxUsedRaw = Number(t10?.get(1)?.[0]?.v ?? 0n);
        const contextWindowTokens = ctxWindowRaw > 0 ? ctxWindowRaw : null;
        const contextUsedTokens = ctxWindowRaw > 0 && ctxUsedRaw >= 0 ? ctxUsedRaw : null;

        const stepIndices: number[] = [];
        for (const entry of top.get(2) ?? []) {
          if (entry.v !== undefined) stepIndices.push(Number(entry.v));
          else if (entry.b) stepIndices.push(...decodePackedVarints(entry.b));
        }

        let startedMs: number | undefined;
        let completedMs: number | undefined;
        for (const sIdx of stepIndices) {
          const st = stepsByIdx.get(sIdx);
          if (!st) continue;
          const t1 = toTimestampMs(st.get(1)?.[0]?.b);
          const t7 = toTimestampMs(st.get(7)?.[0]?.b);
          if (t1 !== undefined) startedMs = startedMs === undefined ? t1 : Math.min(startedMs, t1);
          if (t7 !== undefined) completedMs = completedMs === undefined ? t7 : Math.max(completedMs, t7);
        }

        const anchorMs = startedMs ?? completedMs ?? stat.mtimeMs;
        let e2eLatencyMs: number | null = null;
        if (ttftMs !== null && generationDurationMs !== null && ttftMs + generationDurationMs <= MAX_TURN_LATENCY_MS) {
          e2eLatencyMs = roundMs(ttftMs + generationDurationMs);
        } else if (startedMs !== undefined && completedMs !== undefined) {
          e2eLatencyMs = finitePositiveMs(completedMs - startedMs);
        }

        // Skip rows with zero timing signal altogether
        if (ttftMs === null && generationDurationMs === null && e2eLatencyMs === null) continue;

        parsedEvents.push({
          sourceId: 'antigravity-perf',
          agent: 'antigravity',
          provider: inferPerfProvider(model, 'google'),
          account: null,
          projectId,
          sessionKey,
          eventSeq: `gen:${gRow.idx}`,
          model,
          reasoningEffort,
          periodKey: formatPerfPeriodKey(anchorMs, options.timeZone),
          startedAt: startedMs !== undefined ? new Date(Math.round(startedMs)).toISOString() : null,
          completedAt: completedMs !== undefined ? new Date(Math.round(completedMs)).toISOString() : null,
          measurementKind: 'streaming_generation',
          ttftMs,
          reasoningDurationMs: null,
          generationDurationMs,
          e2eLatencyMs,
          visibleOutputTokens,
          reasoningTokens,
          inputTokens,
          cacheReadTokens,
          contextUsedTokens,
          contextWindowTokens,
          compactedCount: null,
          apiCallCount: 1,
          provenance: 'local_protobuf',
          confidence: 'high',
          attribution: { parserId: 'antigravity-stream', parserVersion: '1.0.0', evidenceClass: reasoningEffort === null ? null : 'model_usage', role: null },
        });
      }
    } catch {
      failedInputs++;
      continue;
    } finally {
      srcDb?.close();
    }

    eventsParsed += parsedEvents.length;
    if (parsedEvents.length > 0) {
      const res = ingestPerformanceEvents(db, parsedEvents);
      inserted += res.inserted;
      updated += res.updated;
      unchanged += res.unchanged;
      conflicts += res.conflicts;
    }
    setPerfWatermark(db, {
      cursorKey,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.sizeBytes,
      lastSeq: String(maxIdx),
    });
  }

  return {
    sourceId: 'antigravity-perf',
    filesScanned,
    filesSkipped,
    failedInputs,
    eventsParsed,
    inserted,
    updated,
    unchanged,
    conflicts,
  };
};
