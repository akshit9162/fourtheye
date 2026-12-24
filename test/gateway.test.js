// fourtheye as the receiving end and the forwarder for MCP Events: the mcp-webhook source,
// signed webhook actions, Redis Streams and NATS outputs, and the well-known receiver document.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import net from 'node:net';
import { sink, tmp, until } from './helpers.js';
import { eventsServer } from './events-server.js';
import { Daemon } from '../src/daemon.js';
import { runAction } from '../src/actions.js';
import { natsPublish, redisXadd } from '../src/queues.js';
import { newSecret, signedHeaders, verify } from '../src/standard-webhooks.js';

async function startDaemon(t) {
  const daemon = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  t.after(() => daemon.stop());
  return { daemon, api: `http://127.0.0.1:${daemon.port}` };
}

/** Subscribe the way any MCP client would: a plain JSON-RPC events/subscribe. */
async function subscribe(serverUrl, callback, secret, args = {}) {
  const res = await fetch(serverUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'mcp-method': 'events/subscribe', 'mcp-name': 'order.created' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/subscribe', params: { name: 'order.created', arguments: args, delivery: { mode: 'webhook', url: callback, secret }, cursor: null } }),
  });
  return res.json();
}

test('mcp-webhook: receives deliveries for another client, with eventId, cursor and subscription id', async (t) => {
  const secret = newSecret();
  process.env.GW_TEST_SECRETS = `whsec_${Buffer.alloc(32, 7).toString('base64')}, ${secret}`;
  t.after(() => delete process.env.GW_TEST_SECRETS);
  const server = eventsServer();
  const http = await server.startHttp();
  t.after(() => http.close());
  const out = sink();
  const { api } = await startDaemon(t);
  const add = await fetch(`${api}/listeners`, { method: 'POST', body: JSON.stringify({ id: 'gw', source: { type: 'mcp-webhook', secretsEnv: 'GW_TEST_SECRETS' }, do: out.action }) });
  assert.equal(add.status, 201);

  // Two subscriptions from "another client" that point at the gateway: one filtered to eu, one not.
  const eu = await subscribe(http.url, `${api}/hooks/gw`, secret, { region: 'eu' });
  const all = await subscribe(http.url, `${api}/hooks/gw`, secret);
  assert.ok(eu.result?.id && all.result?.id, `subscribe answered ${JSON.stringify(eu.error ?? all.error)}`);
  assert.ok(server.deliveries.filter((d) => d.body.type === 'verification').every((d) => d.status === 200), 'the gateway answered both challenges');

  server.emit({ order: 1 }); // matches both subscriptions: two deliveries, both kept
  server.emit({ order: 2 }, 'us'); // only the unfiltered one
  await until(() => out.read().length === 3);
  const got = out.read().map((s) => [s.data.subscriptionId, s.data.data.order]).sort();
  assert.deepEqual(got, [[all.result.id, 1], [all.result.id, 2], [eu.result.id, 1]].sort());
  for (const s of out.read()) {
    assert.equal(s.type, 'order.created');
    assert.ok(s.data.eventId && s.data.cursor, 'eventId and cursor are passed on for the subscribing client');
  }

  // A gap envelope arrives as an event of type gap; the verification envelope never does.
  await server.envelope({ type: 'gap', cursor: 'o:9' });
  await until(() => out.read().filter((s) => s.type === 'gap').length === 2);
  assert.ok(!out.read().some((s) => s.type === 'verification'));

  // Signed with a secret the gateway doesn't hold: refused.
  const body = JSON.stringify({ eventId: 'evt-z', name: 'order.created', timestamp: new Date().toISOString(), data: {} });
  const forged = await fetch(`${api}/hooks/gw`, { method: 'POST', body, headers: signedHeaders(newSecret(), 'msg_z', body) });
  assert.equal(forged.status, 401);
});

test('mcp-webhook refuses to start without valid secrets', async (t) => {
  const { daemon, api } = await startDaemon(t);
  process.env.GW_BAD = 'not-a-secret';
  t.after(() => delete process.env.GW_BAD);
  await fetch(`${api}/listeners`, { method: 'POST', body: JSON.stringify({ id: 'bad', source: { type: 'mcp-webhook', secretsEnv: 'GW_BAD' } }) });
  await until(() => daemon.listeners.get('bad')?.listener.health[0].lastError);
  assert.match(String(daemon.listeners.get('bad').listener.health[0].lastError), /whsec_/);
});

test('webhook action signs as Standard Webhooks, keeps the message id across retries, and sends a bearer token', async (t) => {
  const secret = newSecret();
  process.env.HOOK_TEST_SECRET = secret;
  process.env.HOOK_TEST_TOKEN = 'tok-123';
  t.after(() => { delete process.env.HOOK_TEST_SECRET; delete process.env.HOOK_TEST_TOKEN; });
  const seen = [];
  const http = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c)).on('end', () => { seen.push({ headers: req.headers, body: Buffer.concat(chunks) }); res.end('ok'); });
  });
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  t.after(() => http.close());
  const action = { type: 'webhook', url: `http://127.0.0.1:${http.address().port}/in`, secretEnv: 'HOOK_TEST_SECRET', bearerEnv: 'HOOK_TEST_TOKEN' };
  await runAction(action, { data: { n: 1 } }, 'l', 'abc123');
  await runAction(action, { data: { n: 1 } }, 'l', 'abc123'); // a retry of the same action
  assert.equal(seen.length, 2);
  for (const { headers, body } of seen) {
    assert.ok(verify([secret], { id: headers['webhook-id'], timestamp: headers['webhook-timestamp'], signature: headers['webhook-signature'] }, body));
    assert.equal(headers.authorization, 'Bearer tok-123');
  }
  assert.equal(seen[0].headers['webhook-id'], 'msg_abc123');
  assert.equal(seen[1].headers['webhook-id'], seen[0].headers['webhook-id']);
  await assert.rejects(runAction({ ...action, secretEnv: 'NOT_SET_ANYWHERE' }, {}, 'l', 'x'), /NOT_SET_ANYWHERE is not set/);
});

test('the well-known receiver document is off by default and lists /hooks/ when enabled', async (t) => {
  const { api } = await startDaemon(t);
  const doc = `${api}/.well-known/mcp-webhook-receiver.json`;
  assert.equal((await fetch(doc)).status, 404);
  process.env.FOURTHEYE_RECEIVER_DOC = '1';
  process.env.FOURTHEYE_PUBLIC_URL = 'https://me.example/agent/';
  t.after(() => { delete process.env.FOURTHEYE_RECEIVER_DOC; delete process.env.FOURTHEYE_PUBLIC_URL; });
  assert.deepEqual(await (await fetch(doc)).json(), { receivers: ['/agent/hooks/'] });
});

/** A NATS server that speaks just enough of the protocol: INFO, then answers PING. */
async function fakeNats(t, { headers = true, refuse = null } = {}) {
  const got = [];
  const srv = net.createServer((sock) => {
    sock.write(`INFO ${JSON.stringify({ server_id: 'fake', headers, max_payload: 1048576 })}\r\n`);
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString();
      if (!buf.includes('PING\r\n')) return;
      got.push(buf);
      sock.write(refuse ? `-ERR '${refuse}'\r\n` : 'PONG\r\n');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return { url: `nats://127.0.0.1:${srv.address().port}`, got };
}

test('nats: publishes with Nats-Msg-Id when the server takes headers, plain PUB when not', async (t) => {
  const withHeaders = await fakeNats(t);
  await natsPublish({ url: withHeaders.url, subject: 'orders.created', payload: '{"n":1}', msgId: 'abc', token: 's3cret' });
  const sent = withHeaders.got[0];
  assert.match(sent, /^CONNECT \{.*"auth_token":"s3cret".*\}\r\n/);
  assert.match(sent, /HPUB orders\.created 30 37\r\nNATS\/1\.0\r\nNats-Msg-Id: abc\r\n\r\n\{"n":1\}\r\n/);

  const plain = await fakeNats(t, { headers: false });
  await natsPublish({ url: plain.url, subject: 'orders.created', payload: '{"n":1}', msgId: 'abc' });
  assert.match(plain.got[0], /\r\nPUB orders\.created 7\r\n\{"n":1\}\r\nPING\r\n$/);

  const refusing = await fakeNats(t, { refuse: 'Authorization Violation' });
  await assert.rejects(natsPublish({ url: refusing.url, subject: 'x', payload: '{}' }), /Authorization Violation/);
  await assert.rejects(natsPublish({ url: plain.url, subject: 'bad subject', payload: '{}' }), /no spaces or wildcards/);
});

const hasRedis = (() => { try { execFileSync('redis-server', ['--version']); return true; } catch { return false; } })();

test('redis: XADD to a real redis-server, with AUTH, and a refused password is an error', { skip: !hasRedis && 'redis-server not installed' }, async (t) => {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const proc = spawn('redis-server', ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no', '--requirepass', 'pw-1'], { stdio: 'ignore' });
  t.after(() => proc.kill());
  const url = `redis://127.0.0.1:${port}`;
  await until(async () => {
    try { await redisXadd({ url, stream: 'warmup', fields: { a: '1' }, password: 'pw-1' }); return true; } catch { return false; }
  });
  const entry = await redisXadd({ url, stream: 'orders', fields: { id: 'evt-1', payload: '{"n":1}' }, password: 'pw-1', maxLen: 1000 });
  assert.match(entry, /^\d+-\d+$/);
  const range = execFileSync('redis-cli', ['-p', String(port), '-a', 'pw-1', '--no-auth-warning', 'XRANGE', 'orders', '-', '+']).toString();
  assert.match(range, /evt-1/);
  assert.match(range, /\{"n":1\}/);
  await assert.rejects(redisXadd({ url, stream: 'orders', fields: { a: '1' }, password: 'wrong' }), /Redis: (WRONGPASS|ERR)/);
});
