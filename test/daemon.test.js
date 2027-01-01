import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sink, tmp, until } from './helpers.js';
import { Daemon } from '../src/daemon.js';
import { lastJsonObject } from '../src/agent.js';
import { matches, ms } from '../src/util.js';

test('an agent adds a webhook listener over HTTP, events flow, then it removes it', async () => {
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  const api = `http://127.0.0.1:${daemon.port}`;
  const out = sink();
  process.env.TEST_HOOK_SECRET = 's3cret';
  const created = await fetch(`${api}/listeners`, {
    method: 'POST',
    body: JSON.stringify({ id: 'deploys', source: { type: 'webhook', secretEnv: 'TEST_HOOK_SECRET' }, do: out.action }),
  });
  assert.equal(created.status, 201);

  const bad = await fetch(`${api}/hooks/deploys`, { method: 'POST', body: '{"x":1}' });
  assert.equal(bad.status, 401);
  const good = await fetch(`${api}/hooks/deploys`, {
    method: 'POST',
    headers: { 'x-fourtheye-secret': 's3cret' },
    body: JSON.stringify({ service: 'api', state: 'failed' }),
  });
  assert.equal(good.status, 202);
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].data.state, 'failed');

  const list = await (await fetch(`${api}/listeners`)).json();
  assert.deepEqual(list.map((l) => l.id), ['deploys']);
  assert.equal((await fetch(`${api}/listeners/deploys`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await (await fetch(`${api}/listeners`)).json(), []);
  await daemon.stop();
});

test('a listener file dropped into the folder starts without a restart, even if the system never reports it', async (t) => {
  const dir = tmp();
  const daemon = await new Daemon({ dir, port: 0, stateDir: tmp() }).start();
  t.after(() => daemon.stop());
  daemon.watcher.close();
  const out = sink();
  writeFileSync(
    path.join(dir, 'ticker.json'),
    JSON.stringify({ source: { type: 'command', run: `echo '{"n":1}'; sleep 5` }, do: out.action }),
  );
  await until(() => out.read().length === 1);
  assert.equal(daemon.listeners.get('ticker').listener.def.id, 'ticker');
});

test('rules combine any/not and string operators', () => {
  const e = { data: { from: 'Ceo@AcmeCorp.com', subject: 'Urgent: invoice' } };
  assert.ok(matches({ 'data.from': { endsWith: '@acmecorp.com' } }, e));
  assert.ok(matches({ any: [{ 'data.subject': { regex: 'refund' } }, { 'data.subject': { contains: 'invoice' } }] }, e));
  assert.ok(!matches({ not: { 'data.subject': { startsWith: 'urgent' } } }, e));
  assert.throws(() => matches({ 'data.x': { like: 1 } }, e), /unknown rule operator "like"/);
});

test('durations and agent answers parse', () => {
  assert.equal(ms('7d'), 604_800_000);
  assert.equal(ms('90s'), 90_000);
  assert.throws(() => ms('soon'), /not a duration/);
  assert.deepEqual(lastJsonObject('I think {"act": true, "signal": {"a": 1}} done'), { act: true, signal: { a: 1 } });
});

test('a held action is listed and approved over HTTP', async () => {
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  const api = `http://127.0.0.1:${daemon.port}`;
  const out = sink();
  const post = (route, body) => fetch(`${api}${route}`, { method: 'POST', body: JSON.stringify(body) });
  await post('/listeners', { id: 'refunds', source: { type: 'webhook' }, do: { ...out.action, approve: true } });
  await post('/hooks/refunds', { order: 42, amount: 9000 });
  let pending;
  await until(async () => (pending = await (await fetch(`${api}/approvals`)).json()).length === 1);
  assert.equal(pending[0].listener, 'refunds');
  assert.equal(out.read().length, 0);
  assert.equal((await post(`/approvals/${pending[0].id}`, { approve: 'yes' })).status, 400);
  assert.equal((await post(`/approvals/${pending[0].id}`, { approve: true })).status, 200);
  assert.equal(out.read()[0].data.order, 42);
  assert.deepEqual(await (await fetch(`${api}/approvals`)).json(), []);
  await daemon.stop();
});

const hook = (id, text = 'x') => JSON.stringify({ id, source: { type: 'webhook' }, do: { type: 'log', text } });
const slow = (id) => `await new Promise((r) => setTimeout(r, 400)); export default ${hook(id)};`;

test('a webhook sent while listeners are still loading waits for its listener', async (t) => {
  const dir = tmp();
  writeFileSync(path.join(dir, 'a-slow.mjs'), slow('slow'));
  writeFileSync(path.join(dir, 'hook.json'), hook('hook'));
  const daemon = new Daemon({ dir, port: 0, stateDir: tmp() });
  t.after(() => daemon.stop());
  const started = daemon.start();
  await until(() => daemon.server?.listening);
  const sent = await fetch(`http://127.0.0.1:${daemon.server.address().port}/hooks/hook`, { method: 'POST', body: '{}' });
  assert.equal(sent.status, 202);
  await started;
});

test('adding a listener replaces the one with that id, whatever its file is called', async (t) => {
  const dir = tmp();
  writeFileSync(path.join(dir, 'zz-mine.json'), hook('mine', 'old'));
  writeFileSync(path.join(dir, 'code.mjs'), `export default ${hook('code')};`);
  const daemon = await new Daemon({ dir, port: 0, stateDir: tmp() }).start();
  t.after(() => daemon.stop());
  const api = `http://127.0.0.1:${daemon.port}/listeners`;
  const add = (body) => fetch(api, { method: 'POST', body });
  assert.equal((await add(hook('mine', 'new'))).status, 201);
  assert.equal(daemon.listeners.get('mine').listener.def.actions[0].text, 'new');
  assert.equal((await add(hook('code'))).status, 409, 'a listener written in code is not replaced by JSON');

  renameSync(path.join(dir, 'zz-mine.json'), path.join(dir, 'renamed.json'));
  await daemon.sync();
  assert.equal((await fetch(`${api}/mine`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(readdirSync(dir), ['code.mjs']);
  assert.deepEqual([...daemon.listeners.keys()], ['code']);
});

test('a second file with the same id is reported, and does not keep restarting the first', async (t) => {
  const dir = tmp();
  writeFileSync(path.join(dir, 'a.json'), hook('same', 'first'));
  writeFileSync(path.join(dir, 'b.json'), hook('same', 'second'));
  const daemon = await new Daemon({ dir, port: 0, stateDir: tmp() }).start();
  t.after(() => daemon.stop());
  const { listener } = daemon.listeners.get('same');
  await daemon.sync();
  assert.equal(daemon.listeners.get('same').listener, listener);
  assert.deepEqual(daemon.skipped, [{ file: 'b.json', error: 'the id "same" is already used by a.json' }]);
});

test('stopping waits for a file that is still loading, so nothing runs afterwards', async () => {
  const dir = tmp();
  const daemon = await new Daemon({ dir, port: 0, stateDir: tmp() }).start();
  writeFileSync(path.join(dir, 's.mjs'), slow('s'));
  const loading = daemon.sync();
  await daemon.stop();
  await loading;
  assert.equal(daemon.listeners.get('s').listener.describe().status, 'stopped');
});
