// Events to clients elsewhere: signing in, webhook delivery as ChatGPT and as the spec have it, and the addresses it may go to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTls } from 'node:https';
import path from 'node:path';
import { tmp, until } from './helpers.js';
import { Daemon } from '../src/daemon.js';
import { publicOrigin } from '../src/connections.js';
import { Listener, normalize } from '../src/listener.js';
import { login } from '../src/mcp-auth.js';
import { connect } from '../src/mcp-client.js';
import { isPublic, safePost } from '../src/safe-post.js';
import { newSecret, verify } from '../src/standard-webhooks.js';

const ORDERS = { id: 'orders', source: { type: 'webhook' }, limit: false, do: { type: 'event', description: 'A new order', filters: { region: 'data.region' } } };
const CALLBACK = 'https://receiver.example/hook';
const wait = (n) => new Promise((r) => setTimeout(r, n));
const freePort = () => new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

/** The other end of a webhook. `answer(body)` decides the status of an event; challenges are echoed. */
function receiver() {
  const r = { got: [], tries: [], answer: () => 200, echo: (c) => c };
  r.post = async (url, headers, body) => {
    const msg = JSON.parse(body);
    r.tries.push({ url, headers, body, msg });
    if (msg.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: r.echo(msg.challenge) }) };
    const status = r.answer(msg);
    if (typeof status !== 'number') throw status;
    if (status === 200) r.got.push(msg);
    return { status, body: '' };
  };
  r.ns = () => r.got.filter((m) => m.data).map((m) => m.data.events[0].n);
  return r;
}

async function setup(t, { def = ORDERS, retry = [20], dirs = { dir: tmp(), stateDir: tmp() } } = {}) {
  const rec = receiver();
  const make = (port) => new Daemon({ ...dirs, port, callbacks: { post: rec.post, retry } }).start();
  let daemon = await make(0);
  const { port } = daemon;
  t.after(() => daemon.stop());
  const api = `http://127.0.0.1:${port}`;
  const send = (method, route, body) => fetch(`${api}${route}`, { method, body: body && JSON.stringify(body) });
  assert.equal((await send('POST', '/listeners', def)).status, 201);
  let id = 1;
  /** As ChatGPT asks: after `initialize`, with no version in the message. */
  const chat = async (method, params) => (await (await send('POST', '/mcp', { jsonrpc: '2.0', id: id++, method, params })).json());
  const secret = newSecret();
  const params = (more) => ({ name: 'orders', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret }, cursor: null, ...more });
  return {
    rec, api, send, chat, secret, params, dirs, hear: (data) => send('POST', '/hooks/orders', data),
    subs: () => daemon.events.webhooks.subs, spec: connect({ url: `${api}/mcp` }),
    stop: () => daemon.stop(), start: async () => { daemon = await make(port); },
  };
}

test('as ChatGPT does it: initialize, list, subscribe, a challenge, then signed events', async (t) => {
  const s = await setup(t);
  const hello = (await s.chat('initialize', { protocolVersion: '2025-03-26', capabilities: {} })).result;
  assert.deepEqual([hello.protocolVersion, hello.capabilities.events], ['2025-03-26', {}]);
  const [type] = (await s.chat('events/list')).result.events;
  assert.ok(type.delivery.includes('webhook'));
  assert.deepEqual(Object.keys(type.inputSchema.properties), ['region']);
  const { result } = await s.chat('events/subscribe', s.params());
  assert.match(result.id, /^sub_/);
  assert.ok(Date.parse(result.refreshBefore) > Date.now() + 3600_000);
  assert.equal(s.rec.tries.length, 1);
  await s.hear({ n: 1 });
  await until(() => s.rec.got.length === 1);
  const { headers, body, msg } = s.rec.tries[1];
  assert.equal(headers['webhook-id'], msg.eventId);
  assert.equal(headers['x-mcp-subscription-id'], result.id);
  assert.ok(verify([s.secret], { id: headers['webhook-id'], timestamp: headers['webhook-timestamp'], signature: headers['webhook-signature'] }, body));
  assert.deepEqual([msg.name, msg.data.events], ['orders', [{ n: 1 }]]);
  // Subscribing again renews: same id, no second challenge, nothing sent twice.
  const again = (await s.chat('events/subscribe', s.params({ cursor: msg.cursor, arguments: {} }))).result;
  assert.equal(again.id, result.id);
  assert.deepEqual([again.deliveryStatus.active, again.deliveryStatus.lastError], [true, null]);
  await wait(50);
  assert.equal(s.rec.tries.length, 2);
  assert.deepEqual((await s.chat('events/unsubscribe', s.params())).result, { resultType: 'complete' });
  await s.hear({ n: 2 });
  await wait(80);
  assert.equal(s.rec.tries.length, 2);
  assert.equal(statSync(path.join(s.dirs.stateDir, 'event-subscriptions.json')).mode & 0o777, 0o600);
});

test('a callback that does not agree gets nothing, and the error is the one each side knows', async (t) => {
  const s = await setup(t);
  s.rec.echo = () => 'guess';
  assert.deepEqual([(await s.chat('events/subscribe', s.params())).error].map((e) => [e.code, e.data.reason]), [[-32015, 'challenge_failed']]);
  await assert.rejects(s.spec.request('events/subscribe', s.params()), { code: -32027 });
  for (const delivery of [{ url: 'http://receiver.example/' }, { url: 'https://u:p@receiver.example/' }, { secret: 'whsec_c2hvcnQ=' }, { mode: 'push' }]) {
    assert.equal((await s.chat('events/subscribe', s.params({ delivery: { ...s.params().delivery, ...delivery } }))).error.code, -32602);
  }
  assert.equal((await s.chat('events/subscribe', s.params({ arguments: { nope: 'x' } }))).error.code, -32602);
  await s.hear({ n: 1 });
  await wait(50);
  assert.equal(s.subs().size, 0);
  assert.equal(s.rec.got.length, 0);
});

test('an outage loses nothing and keeps the order; what the other end refuses is given up', async (t) => {
  const s = await setup(t);
  await s.chat('events/subscribe', s.params());
  let down = true;
  s.rec.answer = ({ data }) => (down ? (data.events[0].n % 2 ? 503 : Object.assign(new Error('x'), { reason: 'timeout' })) : data.events[0].n === 2 ? 410 : 200);
  for (const n of [1, 2, 3]) await s.hear({ n });
  await until(() => s.rec.tries.length >= 5);
  const ids = new Set(s.rec.tries.slice(1).map((x) => x.headers['webhook-id']));
  assert.equal(ids.size, 1, 'the first is tried again under one id before the next');
  const { deliveryStatus } = (await s.chat('events/subscribe', s.params())).result;
  assert.deepEqual([deliveryStatus.active, deliveryStatus.lastError], [false, 'http_5xx']);
  down = false;
  await until(() => s.rec.ns().length === 2);
  assert.deepEqual(s.rec.ns(), [1, 3]);
  assert.equal(s.rec.tries.filter((x) => x.msg.data?.events[0].n === 2).length, 1);
});

test('a restart carries on where it was, with no new challenge', async (t) => {
  const s = await setup(t);
  await s.chat('events/subscribe', s.params());
  s.rec.answer = () => 503;
  await s.hear({ n: 1 });
  await until(() => s.rec.tries.length >= 2);
  await s.stop();
  s.rec.answer = () => 200;
  await s.start();
  await until(() => s.rec.ns().join() === '1');
  assert.equal(s.rec.tries.filter((x) => x.msg.type === 'verification').length, 1);
});

test('filters are applied here, long text is cut, and read_event gives the whole', async (t) => {
  const s = await setup(t);
  await s.chat('events/subscribe', s.params({ arguments: { region: 'EU' } }));
  await s.hear({ n: 1, region: 'us' });
  await s.hear({ n: 2, region: 'eu', note: 'x'.repeat(3000) });
  await until(() => s.rec.got.length === 1);
  const [msg] = s.rec.got;
  assert.deepEqual([msg.data.events[0].n, msg.data.cut, msg.data.events[0].note.length], [2, true, 501]);
  const read = (await s.chat('tools/call', { name: 'read_event', arguments: { name: 'orders', eventId: msg.eventId } })).result;
  assert.equal(JSON.parse(read.content[0].text).data.events[0].note.length, 3000);
  const poll = (await s.chat('events/poll', { name: 'orders', cursor: null, arguments: { region: 'us' } })).result;
  assert.deepEqual(poll.events, []);
  for (const filters of [{ from: 'from' }, { 'a b': 'data.x' }, 'data.x']) assert.throws(() => normalize({ ...ORDERS, do: { type: 'event', filters } }), /"filters"/);
  assert.throws(() => normalize({ ...ORDERS, notice: true }), /"notice"/);
});

test('as the spec has it: an id of its own, two signatures while a secret changes, and an end that is told', async (t) => {
  const s = await setup(t);
  await s.spec.request('events/subscribe', s.params());
  const next = newSecret();
  await s.spec.request('events/subscribe', s.params({ delivery: { ...s.params().delivery, secret: next } }));
  await s.hear({ n: 1 });
  await until(() => s.rec.got.length === 1);
  const { headers, body, msg } = s.rec.tries.at(-1);
  assert.match(headers['webhook-id'], /^msg_[\w-]{40,}$/);
  assert.ok(!headers['webhook-id'].includes(msg.eventId));
  const sig = { id: headers['webhook-id'], timestamp: headers['webhook-timestamp'], signature: headers['webhook-signature'] };
  assert.ok(verify([s.secret], sig, body) && verify([next], sig, body));
  await s.send('DELETE', '/listeners/orders');
  await until(() => s.rec.got.at(-1).type === 'terminated');
  assert.equal(s.rec.got.at(-1).error.code, -32023);
  assert.equal(s.subs().size, 0);
});

test('another fourtheye hears it by webhook', async (t) => {
  const s = await setup(t);
  const other = await new Daemon({ dir: tmp(), stateDir: tmp(), port: 0 }).start();
  t.after(() => other.stop());
  s.rec.post = async () => {};
  const pass = async (_, headers, body) => { const r = await fetch(`http://127.0.0.1:${other.port}/hooks/far`, { method: 'POST', headers, body }); return { status: r.status, body: await r.text() }; };
  await s.stop();
  const daemon = await new Daemon({ ...s.dirs, port: Number(new URL(s.api).port), callbacks: { post: pass, retry: [20] } }).start();
  t.after(() => daemon.stop());
  await fetch(`http://127.0.0.1:${other.port}/listeners`, { method: 'POST', body: JSON.stringify({ id: 'far', source: { type: 'mcp-events', url: `${s.api}/mcp`, event: 'orders', mode: 'webhook', callbackUrl: 'https://far.example/hooks/far' }, do: { type: 'log' } }) });
  const far = () => other.listeners.get('far').listener;
  await until(() => far().health[0].okAt && daemon.events.webhooks.subs.size === 1);
  await s.hear({ n: 7 });
  await until(() => far().state.recent.length === 1);
  assert.match(JSON.stringify(far().state.recent[0]), /acted/);
});

/** A daemon that is shared, and a browser for its sign-in page. */
async function shared(t) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const keep = { ...process.env };
  Object.assign(process.env, { FOURTHEYE_SHARE: '1', FOURTHEYE_PUBLIC_URL: origin, FOURTHEYE_HOME: tmp() });
  const rec = receiver();
  const dirs = { dir: tmp(), stateDir: tmp() };
  const daemon = await new Daemon({ ...dirs, port, token: 'owner', callbacks: { post: rec.post, retry: [20] } }).start();
  for (const k of ['FOURTHEYE_SHARE', 'FOURTHEYE_PUBLIC_URL']) delete process.env[k];
  t.after(async () => { await daemon.stop(); process.env.FOURTHEYE_HOME = keep.FOURTHEYE_HOME ?? ''; if (!keep.FOURTHEYE_HOME) delete process.env.FOURTHEYE_HOME; });
  const owner = async (method, route, body, headers) => (await fetch(`${origin}${route}`, { method, headers: { authorization: 'Bearer owner', ...headers }, body: body && JSON.stringify(body) })).json();
  await owner('POST', '/listeners', ORDERS);
  const go = (url) => fetch(new URL(url, origin), { redirect: 'manual' });
  /** Register and open the page, as an app and a browser would. */
  const begin = async (more = {}) => {
    const client = await (await fetch(`${origin}/oauth/register`, { method: 'POST', body: JSON.stringify({ client_name: '<b>Chat</b>', redirect_uris: ['https://app.example/cb'] }) })).json();
    const q = { response_type: 'code', client_id: client.client_id, redirect_uri: 'https://app.example/cb', state: 'st', code_challenge: createHash('sha256').update('v'.repeat(43)).digest('base64url'), code_challenge_method: 'S256', resource: `${origin}/mcp`, ...more };
    const res = await go(`/oauth/authorize?${new URLSearchParams(q)}`);
    return { client, res, page: res.headers.get('location') };
  };
  const token = async (fields) => { const r = await fetch(`${origin}/oauth/token`, { method: 'POST', body: new URLSearchParams(fields) }); return { status: r.status, ...(await r.json()) }; };
  return { origin, owner, go, begin, token, rec, daemon, dirs };
}

test('an app signs in once the person approves its code here, and then hears events', async (t) => {
  const s = await shared(t);
  const url = `${s.origin}/mcp`;
  await assert.rejects(connect({ url }).open(), /fourtheye login mcp/);
  const browser = async (at) => {
    let res = await s.go(at);
    const wait = res.headers.get('location');
    const page = await (await s.go(wait)).text();
    const [, code] = /fourtheye approve (\w+)/.exec(page);
    const [asked] = await s.owner('GET', '/approvals');
    assert.deepEqual([asked.id, asked.type], [code, 'connection']);
    assert.match((await s.owner('POST', `/approvals/${code}`, { approve: true }, { 'x-fourtheye-agent': 'claude' })).error, /only the person/);
    await s.owner('POST', `/approvals/${code}`, { approve: true });
    res = await s.go(wait);
    await fetch(res.headers.get('location'));
  };
  await login(url, { open: browser, show: () => {} });
  const mcp = connect({ url });
  const { capabilities } = await mcp.open();
  assert.deepEqual(capabilities.events, {});
  const { id } = await mcp.request('events/subscribe', { name: 'orders', delivery: { mode: 'webhook', url: CALLBACK, secret: newSecret() } });
  await fetch(`${s.origin}/hooks/orders`, { method: 'POST', body: '{"n":1}' });
  await until(() => s.rec.ns().join() === '1');
  const [c] = await s.owner('GET', '/connections');
  assert.equal(c.name, 'fourtheye');
  assert.equal(s.daemon.events.webhooks.subs.get(id).principal, c.id);
  assert.ok(!readFileSync(path.join(s.dirs.stateDir, 'connections.json'), 'utf8').includes('access_token'));
  await s.owner('DELETE', `/connections/${c.id}`);
  await until(() => s.rec.got.at(-1).type === 'terminated');
  await assert.rejects(mcp.request('events/list'), /401/);
  assert.equal(s.daemon.events.webhooks.subs.size, 0);
});

test('sign-in: what an attacker would try', async (t) => {
  const s = await shared(t);
  // The page never shows markup an app sent, can't be framed, and goes nowhere by itself.
  const a = await s.begin();
  const page = await s.go(a.page);
  const html = await page.text();
  assert.ok(!html.includes('<b>Chat'));
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  // Addresses that aren't the app's, and requests without PKCE or for another server.
  assert.equal((await s.begin({ redirect_uri: 'https://evil.example/cb' })).res.status, 400);
  assert.match((await s.begin({ code_challenge_method: 'plain' })).page, /^https:\/\/app\.example\/cb\?error=invalid_request.*iss=/);
  assert.match((await s.begin({ resource: 'https://other.example/mcp' })).page, /error=invalid_target/);
  for (const bad of ['http://evil.example/cb', 'javascript:alert(1)', 'https://x.example/#f']) {
    assert.equal((await fetch(`${s.origin}/oauth/register`, { method: 'POST', body: JSON.stringify({ redirect_uris: [bad] }) })).status, 400);
  }
  const approve = async (p) => {
    const [, code] = /approve (\w+)/.exec(await (await s.go(p)).text());
    await s.owner('POST', `/approvals/${code}`, { approve: true });
    const back = new URL((await s.go(p)).headers.get('location'));
    assert.deepEqual([back.searchParams.get('state'), back.searchParams.get('iss')], ['st', s.origin]);
    return back.searchParams.get('code');
  };
  const code = await approve(a.page);
  assert.equal((await s.go(a.page)).status, 404, 'the page works once');
  const good = { grant_type: 'authorization_code', code, client_id: a.client.client_id, redirect_uri: 'https://app.example/cb', code_verifier: 'v'.repeat(43) };
  assert.equal((await s.token({ ...good, code_verifier: 'w'.repeat(43) })).error, 'invalid_grant');
  assert.equal((await s.token({ ...good, client_id: 'other' })).error, 'invalid_grant');
  const first = await s.token(good);
  const use = (path_, tok) => fetch(`${s.origin}${path_}`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/list', definition: ORDERS, ...ORDERS, approve: true }) });
  assert.equal((await use('/mcp', first.access_token)).status, 200);
  for (const route of ['/listeners', '/test', '/approvals/x', '/connections']) assert.equal((await use(route, first.access_token)).status, 401, route);
  assert.equal((await use('/mcp', first.refresh_token)).status, 401);
  // A code used twice ends what it gave.
  assert.equal((await s.token(good)).error, 'invalid_grant');
  assert.equal((await use('/mcp', first.access_token)).status, 401);
  // A renewed token replaces the old one; an old refresh token found later ends the connection.
  const b = await s.begin();
  const one = await s.token({ ...good, client_id: b.client.client_id, code: await approve(b.page) });
  const renew = (refresh_token) => s.token({ grant_type: 'refresh_token', refresh_token, client_id: b.client.client_id });
  const two = await renew(one.refresh_token);
  assert.deepEqual([(await use('/mcp', one.access_token)).status, (await use('/mcp', two.access_token)).status], [401, 200]);
  const grant = s.daemon.connections.clients.get(b.client.client_id).grants[0];
  grant.before.until = 0;
  assert.equal((await renew(one.refresh_token)).error, 'invalid_grant');
  assert.equal((await use('/mcp', two.access_token)).status, 401);
  // Denied: the app is told.
  const d = await s.begin();
  const [, no] = /approve (\w+)/.exec(await (await s.go(d.page)).text());
  await s.owner('POST', `/approvals/${no}`, { approve: false });
  assert.match((await s.go(d.page)).headers.get('location'), /error=access_denied/);
  // Not shared, or shared without an https address.
  assert.equal(publicOrigin({ FOURTHEYE_PUBLIC_URL: 'https://x.example' }), null);
  assert.throws(() => publicOrigin({ FOURTHEYE_SHARE: '1', FOURTHEYE_PUBLIC_URL: 'http://x.example' }), /https/);
});

test('without FOURTHEYE_SHARE there is no sign-in', async (t) => {
  const s = await setup(t);
  for (const route of ['/.well-known/oauth-authorization-server', '/oauth/authorize', '/oauth/wait']) assert.equal((await s.send('GET', route)).status, 404);
});

test('deliveries only go to public addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'nope']) assert.equal(isPublic(ip), false, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.equal(isPublic(ip), true, ip);
});

test('the address is checked when connecting, TLS is checked by name, and redirects are not followed', async (t) => {
  const dir = tmp();
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k`, '-out', `${dir}/c`, '-days', '2', '-subj', '/CN=good.example', '-addext', 'subjectAltName=DNS:good.example'], { stdio: 'ignore' });
  const ca = readFileSync(`${dir}/c`);
  const seen = [];
  const srv = createTls({ key: readFileSync(`${dir}/k`), cert: ca }, (req, res) => {
    seen.push([req.url, req.headers.host]);
    if (req.url === '/slow') return;
    if (req.url === '/away') return res.writeHead(302, { location: '/landed' }).end();
    res.end(req.url === '/big' ? 'x'.repeat(200_000) : 'ok');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const { port } = srv.address();
  const lookup = (_, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
  const at = (host, p, more) => safePost(`https://${host}:${port}${p}`, {}, '{}', { ca, lookup, allow: () => true, ...more });
  assert.deepEqual(await at('good.example', '/'), { status: 200, body: 'ok' });
  assert.deepEqual(seen[0], ['/', `good.example:${port}`]);
  assert.equal((await at('good.example', '/away')).status, 302);
  assert.ok((await at('good.example', '/big')).body.length < 100_000);
  await assert.rejects(at('bad.example', '/'), { reason: 'tls_error' });
  await assert.rejects(at('good.example', '/', { ca: undefined }), { reason: 'tls_error' });
  await assert.rejects(at('good.example', '/slow', { timeout: 150 }), { reason: 'timeout' });
  const before = seen.length;
  await assert.rejects(at('good.example', '/', { allow: undefined }), { reason: 'connection_refused' }); // a public name that points home
  await assert.rejects(at('127.0.0.1', '/', { allow: undefined }), { reason: 'connection_refused' });
  await assert.rejects(at('[::1]', '/', { allow: undefined }), { reason: 'connection_refused' });
  await assert.rejects(at('2130706433', '/', { allow: undefined }), { reason: 'connection_refused' });
  assert.equal(seen.length, before);
});
