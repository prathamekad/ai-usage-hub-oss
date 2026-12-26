// Opt-in documented Antigravity CLI statusLine hook. Never log/store raw stdin.
// Run only after owner configures the official CLI statusLine command.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dir = path.join(
  process.env.AI_USAGE_HUB_DATA ||
    path.join(process.env.LOCALAPPDATA || path.join(require('node:os').homedir(), '.local', 'share'), 'ai-usage-hub'),
  'antigravity-quota',
);
const parseIso = (v) =>
  typeof v === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v))
    ? new Date(v).toISOString()
    : undefined;

let chunks = [],
  length = 0;
process.stdin.on('data', (b) => {
  length += b.length;
  if (length <= 262144) chunks.push(b);
});
process.stdin.on('end', () => {
  try {
    if (length > 262144) return;
    const p = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    chunks = [];
    if (
      p.product !== 'antigravity' ||
      typeof p.email !== 'string' ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email.trim()) ||
      !p.quota ||
      typeof p.quota !== 'object' ||
      Array.isArray(p.quota)
    ) {
      return;
    }
    const entries = Object.entries(p.quota);
    if (entries.length > 100) return;
    const buckets = Object.create(null);
    let skippedBuckets = 0;
    for (const [name, q] of entries) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(name) || !q || typeof q !== 'object' || Array.isArray(q)) {
        skippedBuckets++;
        continue;
      }
      if (q.disabled === true || q.unlimited === true) {
        skippedBuckets++;
        continue;
      }
      const frac =
        typeof q.remaining_fraction === 'number'
          ? q.remaining_fraction
          : typeof q.remainingFraction === 'number'
            ? q.remainingFraction
            : undefined;
      if (typeof frac !== 'number' || !Number.isFinite(frac) || frac < 0 || frac > 1) {
        skippedBuckets++;
        continue;
      }
      const resetAt = parseIso(q.reset_time) || parseIso(q.resetTime) || parseIso(q.resetAt);
      buckets[name] = { remainingFraction: Math.round(frac * 10000) / 10000, ...(resetAt ? { resetAt } : {}) };
    }
    if (!Object.keys(buckets).length) return;
    const providerObservedAt = parseIso(p.observed_at) || parseIso(p.observedAt);
    const rawTier = typeof p.subscription_tier === 'string' ? p.subscription_tier : typeof p.plan === 'string' ? p.plan : undefined;
    const tier = rawTier && /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,47}$/.test(rawTier.trim()) ? rawTier.trim() : undefined;

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const keyFile = path.join(dir, 'account-key');
    try {
      fs.writeFileSync(keyFile, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const key = fs.readFileSync(keyFile);
    if (key.length !== 32) return;
    const account =
      'agy-' + crypto.createHmac('sha256', key).update(p.email.trim().toLowerCase()).digest('hex').slice(0, 24);
    const target = path.join(dir, account + '.json');

    // Guard against stale/reordered observations and high-frequency duplicate writes.
    try {
      const old = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (
        providerObservedAt &&
        typeof old.providerObservedAt === 'string' &&
        Date.parse(providerObservedAt) < Date.parse(old.providerObservedAt)
      ) {
        process.stdout.write('AI Usage Hub quota receipt available');
        return;
      }
      if (JSON.stringify(old.buckets) === JSON.stringify(buckets) && Date.now() - Date.parse(old.receivedAt) < 60000) {
        process.stdout.write('AI Usage Hub quota receipt available');
        return;
      }
    } catch {}

    const payload = {
      version: 1,
      account,
      receivedAt: new Date().toISOString(),
      ...(providerObservedAt ? { providerObservedAt } : {}),
      ...(tier ? { tier } : {}),
      ...(skippedBuckets > 0 ? { skippedBuckets } : {}),
      buckets,
    };
    const tmp = target + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, target);
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
    process.stdout.write('AI Usage Hub quota receipt available');
  } catch {
    process.stdout.write('AI Usage Hub quota receipt unavailable');
  }
});
