/** Native host bridge. The sealed fixture shell is not this process.
 * Collect, schedule decisions, valuation and publication stay in the existing
 * pipeline. Account secrets are not accepted here.
 */
import {writeSync} from 'node:fs';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {createPipeline, readSettings, writeSettings} from './synthetic-pipeline.mjs';
import readline from 'node:readline';

const home = process.argv[2];
if (!home) {
  process.stdout.write(JSON.stringify({status: 'error', reason: 'home required'}) + '\n');
  process.exit(64);
}
const pipeline = createPipeline(home, {now: () => new Date()});
const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
let closed = false;

const reply = (value) => {
  if (!closed) writeSync(1, JSON.stringify(value) + '\n');
};

rl.on('line', (line) => {
  let request;
  try { request = JSON.parse(line); }
  catch { reply({status: 'error', reason: 'invalid request'}); return; }
  const op = request.op;
  if (op === 'shutdown') {
    closed = true;
    reply({status: 'stopped'});
    process.exit(0);
  }
  if (op === 'settings-get') {
    try { reply({status: 'ok', settings: readSettings(home)}); }
    catch (error) { reply({status: 'error', reason: 'settings'}); }
    return;
  }
  if (op === 'settings-set') {
    try { reply({status: 'ok', settings: writeSettings(home, {refreshIntervalMinutes: request.minutes, runInBackground: request.background})}); }
    catch { reply({status: 'error', reason: 'settings'}); }
    return;
  }
  if (op === 'refresh') {
    const trigger = request.trigger === 'timer' ? 'timer' : 'manual';
    const hold = Number(request.holdMs) || 0;
    const run = pipeline.request(trigger);
    const gate = hold > 0 ? new Promise((resolve) => setTimeout(resolve, hold)) : Promise.resolve();
    Promise.all([run, gate]).then(([result]) => reply({
      status: result.status,
      generation: result.generation ?? null,
      id: result.id ?? null,
      reason: result.reason ?? null,
    })).catch(() => reply({status: 'error', reason: 'refresh'}));
    return;
  }
  if (op === 'account-create') {
    pipeline.accounts.load().then(() => pipeline.accounts.create({provider: request.provider, alias: request.alias})).then((profile) => reply({
      status: 'ok', accountId: profile.id, enabled: profile.enabled,
    })).catch(() => reply({status: 'error', reason: 'account'}));
    return;
  }
  if (op === 'disconnect') {
    pipeline.disconnect(request.accountId).then((result) => reply({
      status: 'ok',
      enabled: result.profile.enabled,
      outstanding: result.outstanding,
    })).catch(() => reply({status: 'error', reason: 'disconnect'}));
    return;
  }
  if (op === 'page') {
    try {
      const page = pipeline.readPage(request.generation, request.section, request.page);
      reply({status: 'ok', generation: page.generation, count: Array.isArray(page.value) ? page.value.length : 1});
    } catch { reply({status: 'error', reason: 'page'}); }
    return;
  }
  if (op === 'accounts-list') {
    pipeline.accounts.load().then(() => reply({
      status: 'ok',
      accounts: pipeline.accounts.list().map((profile) => ({
        id: profile.id, provider: profile.provider, alias: profile.alias, enabled: profile.enabled,
      })),
    })).catch(() => reply({status: 'error', reason: 'account'}));
    return;
  }
  if (op === 'snapshot-head') {
    try {
      const head = pipeline.generationHead();
      reply(head ? {status: 'ok', head} : {status: 'empty'});
    } catch { reply({status: 'error', reason: 'head'}); }
    return;
  }
  if (op === 'snapshot-page') {
    try {
      const page = pipeline.readPage(request.generation, request.section, request.page);
      reply({status: 'ok', page});
    } catch { reply({status: 'error', reason: 'page'}); }
    return;
  }
  if (op === 'valuation') {
    pipeline.subscriptionView(Date.now()).then((view) => reply({status: 'ok', view})).catch(() => reply({status: 'error', reason: 'valuation'}));
    return;
  }
  if (op === 'cancel') {
    reply(pipeline.cancel());
    return;
  }
  if (op === 'ui-ready') {
    try {
      writeFileSync(path.join(home, 'ui-witness.json'), JSON.stringify({
        version: 1,
        readyAt: new Date().toISOString(),
        home,
        pid: process.pid,
      }));
      reply({status: 'ok'});
    } catch { reply({status: 'error', reason: 'witness'}); }
    return;
  }
  reply({status: 'error', reason: 'unknown op'});
});
