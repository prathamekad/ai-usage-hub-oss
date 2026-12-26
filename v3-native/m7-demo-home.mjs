/**
 * Authorized synthetic home builder for native GUI evidence and the row-scale
 * benchmark. Everything lives under the requested directory; the real product
 * home and the dot-home are refused by assertAuthorizedHome.
 *
 * Usage: node m7-demo-home.mjs <home> [sessions=240] [days=7]
 */
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {plantHermesSessions, createPipeline, AUTH_MARKER} from './synthetic-pipeline.mjs';

const [homeArg, sessionsArg, daysArg] = process.argv.slice(2);
if (!homeArg) {
  process.stderr.write('usage: node m7-demo-home.mjs <home> [sessions] [days]\n');
  process.exit(64);
}
const home = path.resolve(homeArg);
const sessions = Math.max(1, Number(sessionsArg) || 240);
const days = Math.max(1, Number(daysArg) || 7);

mkdirSync(home, {recursive: true});
writeFileSync(path.join(home, AUTH_MARKER), JSON.stringify({version: 1, purpose: 'authorized-synthetic-home'}));

const models = ['claude-sonnet-4.5', 'gpt-5.2-codex', 'grok-4.1', 'gemini-3-pro'];
const sources = ['cli', 'desktop', 'acp'];
const profiles = ['default', 'work'];
const now = new Date('2026-12-07T12:00:00.000Z');
const rows = [];
for (let index = 0; index < sessions; index += 1) {
  const dayOffset = index % days;
  const started = new Date(now.getTime() - dayOffset * 86_400_000 - (index % 97) * 60_000);
  const ended = new Date(started.getTime() + 60_000 + (index % 31) * 15_000);
  const input = 800 + ((index * 37) % 9_000);
  const output = 120 + ((index * 13) % 2_400);
  rows.push({
    id: `synthetic-${String(index).padStart(6, '0')}`,
    source: sources[index % sources.length],
    model: models[index % models.length],
    started_at: started.getTime() / 1000,
    ended_at: ended.getTime() / 1000,
    message_count: 2 + (index % 12),
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: Math.floor(input * ((index % 5) / 10)),
    cache_write_tokens: Math.floor(input * 0.05),
    reasoning_tokens: index % 3 === 0 ? Math.floor(output * 0.2) : 0,
    billing_provider: index % 2 === 0 ? 'anthropic' : 'openai',
    profile_name: profiles[index % profiles.length],
  });
}
plantHermesSessions(home, rows);

const pipeline = createPipeline(home, {now: () => now, range: {from: '2026-12-01', to: '2026-12-07'}});
const published = await pipeline.request('manual');
process.stdout.write(JSON.stringify({home, sessions, status: published.status, generation: published.generation ?? null}) + '\n');
