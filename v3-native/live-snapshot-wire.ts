// Live-only wire format; the fixture protocol and DashboardSnapshot DTO are unchanged.
export const LIVE_SNAPSHOT_COMPACT_MODE = 'compact';
export const LIVE_SNAPSHOT_ENCODING = 'gzip+base64';
export const LIVE_REPLY_BYTES = 32 * 1024 * 1024; // matches the Rust live worker pipe
export const LIVE_SNAPSHOT_DECODED_BYTES = 128 * 1024 * 1024;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export async function decodeLiveSnapshot(reply: unknown): Promise<Record<string, unknown>> {
  if (!record(reply)) throw Error('Invalid live snapshot');
  if (!('encoding' in reply)) return reply;
  const { encoding, decodedBytes, data } = reply;
  if (encoding !== LIVE_SNAPSHOT_ENCODING || typeof decodedBytes !== 'number' ||
      !Number.isSafeInteger(decodedBytes) || decodedBytes <= 0 || decodedBytes > LIVE_SNAPSHOT_DECODED_BYTES ||
      typeof data !== 'string' || data.length === 0 || data.length > LIVE_REPLY_BYTES) {
    throw Error('Invalid live snapshot');
  }

  const compressed = atob(data);
  const bytes = new Uint8Array(compressed.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = compressed.charCodeAt(i);
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks: string[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > decodedBytes) throw Error('Invalid live snapshot size');
      chunks.push(decoder.decode(value, { stream: true }));
    }
    if (size !== decodedBytes) throw Error('Invalid live snapshot size');
    chunks.push(decoder.decode());
    const snapshot: unknown = JSON.parse(chunks.join(''));
    if (!record(snapshot)) throw Error('Invalid live snapshot');
    return snapshot;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}