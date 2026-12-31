import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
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
