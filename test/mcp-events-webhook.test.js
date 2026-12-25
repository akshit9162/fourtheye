import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { sink, tmp, until } from './helpers.js';
import { eventsServer } from './events-server.js';
import { Daemon } from '../src/daemon.js';
import { verify } from '../src/standard-webhooks.js';

async function daemonWith(t, def, stateDir = tmp(), port = 0) {
  const daemon = await new Daemon({ dir: tmp(), port, stateDir }).start();
  t.after(() => daemon.stop());
  const api = `http://127.0.0.1:${daemon.port}`;
  const source = { ...def.source, callbackUrl: `${api}/hooks/${def.id}` };
  const res = await fetch(`${api}/listeners`, { method: 'POST', body: JSON.stringify({ ...def, source }) });
  assert.equal(res.status, 201);
  return { daemon, api, listener: () => daemon.listeners.get(def.id).listener };
}

const subscribes = (server) => server.seen.filter((r) => r.method === 'events/subscribe');

test('mcp-events webhook: verifies the endpoint, then each delivery acts once', async (t) => {
  const server = eventsServer();
  const http = await server.startHttp();
  t.after(() => http.close());
  const out = sink();
  const { daemon, api, listener } = await daemonWith(t, {
    id: 'hooked',
    source: { type: 'mcp-events', url: http.url, event: 'order.created', mode: 'webhook', arguments: { region: 'eu' } },
    do: out.action,
  });
  await until(() => server.hooks.size > 0);
  const sub = subscribes(server)[0];
  assert.match(sub.params.delivery.secret, /^whsec_/);
  assert.equal(sub.params.delivery.mode, 'webhook');
  assert.equal(sub.params.cursor, null, 'a first subscription starts from now');
  assert.equal(sub.headers['mcp-param-region'], 'eu');
  assert.ok(server.deliveries.some((d) => d.body.type === 'verification' && d.status === 200), 'answered the challenge');

  server.emit({ order: 1 });
  server.emit({ order: 2 }, 'us'); // filtered by the server on `region`
  server.emit({ order: 3 });
  await until(() => out.read().length === 2);
  assert.deepEqual(out.read().map((s) => [s.type, s.data.data.order]), [['order.created', 1], ['order.created', 3]]);
  await until(() => listener().state.cursor[0].position === 'o:3');

  // A forged POST, one with no signature headers, and a stale one are refused.
  const body = JSON.stringify({ eventId: 'evt-x', name: 'order.created', timestamp: new Date().toISOString(), data: { order: 99 } });
  const now = String(Math.floor(Date.now() / 1000));
  const forged = await fetch(`${api}/hooks/hooked`, { method: 'POST', body, headers: { 'webhook-id': 'msg_x', 'webhook-timestamp': now, 'webhook-signature': 'v1,AAAA' } });
  assert.equal(forged.status, 401);
  assert.equal((await fetch(`${api}/hooks/hooked`, { method: 'POST', body })).status, 400);
  const secret = sub.params.delivery.secret;
  const signed = (id, ts) => `v1,${createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64')}`;
  const old = String(Math.floor(Date.now() / 1000) - 600);
  const stale = await fetch(`${api}/hooks/hooked`, { method: 'POST', body, headers: { 'webhook-id': 'msg_y', 'webhook-timestamp': old, 'webhook-signature': signed('msg_y', old) } });
  assert.equal(stale.status, 401);

  // The same delivery twice (a retry) acts once.
  const send = () => fetch(`${api}/hooks/hooked`, { method: 'POST', body, headers: { 'webhook-id': 'msg_z', 'webhook-timestamp': now, 'webhook-signature': signed('msg_z', now) } });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  await until(() => out.read().length === 3);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(out.read().length, 3);
  await daemon.stop();
  http.close();
});

test('mcp-events webhook: a callbackUrl with no mode picks webhook when the type offers it', async (t) => {
  const server = eventsServer();
  const http = await server.startHttp();
  t.after(() => http.close());
  const out = sink();
  const { daemon } = await daemonWith(t, { id: 'nomode', source: { type: 'mcp-events', url: http.url, event: 'order.created' }, do: out.action });
  await until(() => server.hooks.size > 0);
  assert.equal(subscribes(server)[0].params.delivery.mode, 'webhook');
  assert.ok(!server.seen.some((r) => r.method === 'events/stream'), 'no push stream was opened');
  server.emit({ order: 1 });
  await until(() => out.read().length === 1);
  await daemon.stop();
  http.close();
});

test('mcp-events webhook: after the daemon was down, resubscribes from its cursor and gets what it missed', async (t) => {
  const server = eventsServer();
  const http = await server.startHttp();
  t.after(() => http.close());
  const out = sink();
  const stateDir = tmp();
  const def = { id: 'resume-hook', source: { type: 'mcp-events', url: http.url, event: 'order.created', mode: 'webhook' }, do: out.action };
  let d = await daemonWith(t, def, stateDir);
  await until(() => server.hooks.size > 0);
  server.emit({ order: 1 });
  await until(() => out.read().length === 1);
  await d.daemon.stop();

  server.emit({ order: 2 }); // its POSTs fail: nobody is listening
  await until(() => server.deliveries.filter((x) => x.body.data?.order === 2).length === 3);

  d = await daemonWith(t, def, stateDir);
  await until(() => out.read().length === 2);
  assert.deepEqual(out.read().map((s) => s.data.data.order), [1, 2]);
  assert.equal(subscribes(server).at(-1).params.cursor, 'o:1', 'resubscribes with the saved cursor');
  await d.daemon.stop();
  http.close();
});

test('mcp-events webhook: a retry queued while the daemon was down still verifies after a restart', async (t) => {
  const server = eventsServer({ replay: false, tries: 100, retryMs: 50 });
  const http = await server.startHttp();
  t.after(() => http.close());
  const out = sink();
  const stateDir = tmp();
  const def = { id: 'restart-hook', source: { type: 'mcp-events', url: http.url, event: 'order.created', mode: 'webhook' }, do: out.action };
  let d = await daemonWith(t, def, stateDir);
  const port = d.daemon.port;
  await until(() => server.hooks.size > 0);
  server.emit({ order: 1 });
  await until(() => out.read().length === 1);
  await d.daemon.stop();

  server.emit({ order: 2 }); // queued for retry, signed with the secret the subscription has now
  await until(() => server.deliveries.some((x) => x.body.data?.order === 2));

  d = await daemonWith(t, def, stateDir, port);
  await until(() => out.read().length === 2, 8000);
  assert.deepEqual(out.read().map((s) => s.data.data.order), [1, 2]);
  assert.equal(server.deliveries.filter((x) => x.body.data?.order === 2 && x.status === 401).length, 0, 'no retry is refused');
  const file = path.join(stateDir, 'restart-hook.json');
  assert.equal(statSync(file).mode & 0o777, 0o600, 'the state file holding the secret is private');
  await d.daemon.stop();
  http.close();
});

test('mcp-events webhook: renews before refreshBefore, reports a gap envelope, and stops on terminated', async (t) => {
  const server = eventsServer({ ttlMs: 1500 });
  const http = await server.startHttp();
  t.after(() => http.close());
  const out = sink();
  const { daemon, listener } = await daemonWith(t, {
    id: 'renew', source: { type: 'mcp-events', url: http.url, event: 'order.created', mode: 'webhook', ttlMs: 1500 }, do: out.action,
  });
  await until(() => server.hooks.size > 0);
  server.emit({ order: 1 });
  await until(() => out.read().length === 1);
  await until(() => subscribes(server).length >= 2, 4000);
  assert.equal(subscribes(server)[1].params.cursor, 'o:1', 'a refresh carries the cursor');
  assert.equal(server.deliveries.filter((x) => x.body.type === 'verification').length, 1, 'verified once, not per refresh');

  await server.envelope({ type: 'gap', cursor: 'o:5' });
  await until(() => out.read().some((s) => s.type === 'gap'));
  assert.equal(out.read().find((s) => s.type === 'gap').data.cursor, 'o:5');

  const before = subscribes(server).length;
  await server.envelope({ type: 'terminated', error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } });
  await until(() => /ended the subscription/.test(listener().health[0].lastError ?? ''));
  await new Promise((r) => setTimeout(r, 1800));
  assert.equal(subscribes(server).length, before, 'no resubscribe after terminated');
  await daemon.stop();
  http.close();
});

test('mcp-events webhook: refuses without a callback URL', async (t) => {
  const server = eventsServer();
  const http = await server.startHttp();
  t.after(() => http.close());
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  t.after(() => daemon.stop());
  const api = `http://127.0.0.1:${daemon.port}`;
  delete process.env.FOURTHEYE_PUBLIC_URL;
  await fetch(`${api}/listeners`, { method: 'POST', body: JSON.stringify({ id: 'nourl', source: { type: 'mcp-events', url: http.url, event: 'order.created', mode: 'webhook' } }) });
  const l = daemon.listeners.get('nourl').listener;
  await until(() => /callbackUrl/.test(l.health[0].lastError ?? ''));
  assert.equal(subscribes(server).length, 0);
  await daemon.stop();
  http.close();
});

test('verify accepts any of several signatures and secrets (rotation)', () => {
  const a = `whsec_${Buffer.alloc(32, 1).toString('base64')}`;
  const b = `whsec_${Buffer.alloc(32, 2).toString('base64')}`;
  const sign = (s) => createHmac('sha256', Buffer.from(s.slice(6), 'base64')).update('msg_1.100.{}').digest('base64');
  const h = (signature) => ({ id: 'msg_1', timestamp: '100', signature });
  assert.ok(verify([a], h(`v1,${sign(a)}`), '{}'));
  assert.ok(verify([a], h(`v1,${sign(b)} v1,${sign(a)}`), '{}'));
  assert.ok(verify([b, a], h(`v1,${sign(a)}`), '{}'));
  assert.ok(!verify([a], h(`v1,${sign(b)}`), '{}'));
  assert.ok(!verify([a], h(`v1,${sign(a)}`), '{ }'), 'the raw body, not a re-serialization');
  assert.ok(!verify([a], h(`v1a,${sign(a)}`), '{}'));
});
