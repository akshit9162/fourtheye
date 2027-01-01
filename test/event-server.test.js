import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmp, until } from './helpers.js';
import { Daemon } from '../src/daemon.js';
import { Listener, normalize } from '../src/listener.js';
import { connect } from '../src/mcp-client.js';

const FT = `'${process.execPath}' '${path.resolve('src/cli.js')}' mcp`;

async function setup(t, defs = [{ id: 'orders', do: { type: 'event', description: 'A new order' } }]) {
  const dirs = { dir: tmp(), stateDir: tmp() };
  let daemon = await new Daemon({ ...dirs, port: 0 }).start();
  const { port } = daemon;
  const api = `http://127.0.0.1:${port}`;
  const post = (route, body) => fetch(`${api}${route}`, { method: 'POST', body: JSON.stringify(body) });
  for (const d of defs) assert.equal((await post('/listeners', { source: { type: 'webhook' }, ...d })).status, 201);
  t.after(() => daemon.stop());
  return {
    api, dirs, post,
    hear: (id, data) => post(`/hooks/${id}`, data),
    http: connect({ url: `${api}/mcp` }),
    stop: () => daemon.stop(),
    start: async () => { daemon = await new Daemon({ ...dirs, port }).start(); },
  };
}

/** Open a stream and collect its messages. */
function open(mcp, method, params) {
  const got = [];
  const stop = new AbortController();
  const done = (async () => { for await (const m of mcp.stream(method, params, { signal: stop.signal })) got.push(m); })();
  done.catch(() => {});
  const named = (n) => got.filter((m) => m.method === `notifications/${n}`).map((m) => m.params);
  return { got, named, done, stop: () => stop.abort() };
}

/** A client over stdio, through `fourtheye mcp`. */
function stdio(t, api) {
  const mcp = connect({ command: `FOURTHEYE_PORT=${new URL(api).port} ${FT}` });
  t.after(() => mcp.close());
  return mcp;
}

test('only listeners with an event action are offered, and polling reads on from a cursor', async (t) => {
  const { http, hear } = await setup(t, [
    { id: 'orders', do: { type: 'event', description: 'A new order' } },
    { id: 'plain', do: { type: 'log' } },
    { id: 'reviews', do: [{ type: 'log' }, { type: 'event' }] },
  ]);
  const { events } = await http.request('events/list');
  assert.deepEqual(events.map((e) => e.name).sort(), ['orders', 'reviews']);
  assert.equal(events.find((e) => e.name === 'orders').description, 'A new order');
  assert.match(events.find((e) => e.name === 'reviews').description, /reviews.*webhook/);

  const first = await http.request('events/poll', { name: 'orders', cursor: null });
  assert.deepEqual(first.events, []);
  for (const n of [1, 2, 3]) await hear('orders', { n });
  let page;
  await until(async () => (page = await http.request('events/poll', { name: 'orders', cursor: first.cursor })).events.length === 3);
  assert.deepEqual(page.events.map((e) => e.data.events), [[{ n: 1 }], [{ n: 2 }], [{ n: 3 }]]);
  assert.equal(page.events[0].name, 'orders');
  assert.equal(new Set(page.events.map((e) => e.eventId)).size, 3);

  const two = await http.request('events/poll', { name: 'orders', cursor: first.cursor, maxEvents: 2 });
  assert.equal(two.hasMore, true);
  const rest = await http.request('events/poll', { name: 'orders', cursor: two.cursor });
  assert.deepEqual([rest.events.length, rest.hasMore, rest.truncated], [1, false, false]);

  await assert.rejects(http.request('events/poll', { name: 'plain' }), { code: -32023 });
  await assert.rejects(http.request('events/poll', { name: 'orders', cursor: 'nonsense' }), { code: -32602 });
  await assert.rejects(http.request('events/poll', { name: 'orders', arguments: { region: 'eu' } }), { code: -32602 });
  await assert.rejects(http.request('events/subscribe', { name: 'orders' }), { code: -32602 });
});

test('what matched while a client was away is still there after a restart', async (t) => {
  const s = await setup(t);
  const { cursor } = await s.http.request('events/poll', { name: 'orders' });
  await s.hear('orders', { n: 1 });
  await until(async () => (await s.http.request('events/poll', { name: 'orders', cursor })).events.length === 1);
  await s.stop();
  await s.start();
  // The first request may meet a pooled connection that closed with the old daemon.
  await s.http.request('events/list').catch(() => {});
  const st = open(s.http, 'events/stream', { name: 'orders', cursor });
  await until(() => st.named('events/event').length === 1);
  assert.equal(st.named('events/active')[0].truncated, false);
  assert.deepEqual(st.named('events/event')[0].data.events, [{ n: 1 }]);
  st.stop();
});

test('a cursor from a lost log, or one older than what is kept, says events were skipped', async (t) => {
  const s = await setup(t, [{ id: 'orders', do: { type: 'event' }, limit: false }]);
  const { cursor } = await s.http.request('events/poll', { name: 'orders' });
  for (let n = 0; n < 205; n++) await s.hear('orders', { n });
  await until(async () => (await s.http.request('events/poll', { name: 'orders', cursor, maxEvents: 500 })).events.at(-1)?.data.events[0].n === 204);
  const page = await s.http.request('events/poll', { name: 'orders', cursor, maxEvents: 500 });
  assert.deepEqual([page.truncated, page.events.length, page.events[0].data.events[0].n], [true, 200, 5]);
  const lost = await s.http.request('events/poll', { name: 'orders', cursor: 'deadbeef.3' });
  assert.equal(lost.truncated, true);
  await new Promise((r) => setTimeout(r, 30));
  const recent = await s.http.request('events/poll', { name: 'orders', cursor: page.cursor.replace(/\d+$/, '200'), maxAgeMs: 1 });
  assert.deepEqual([recent.truncated, recent.events.length], [true, 0]);
});

test('over stdio: events, heartbeats and cancelling, on the client\'s own request id', async (t) => {
  const s = await setup(t);
  const mcp = stdio(t, s.api);
  const found = await mcp.request('server/discover');
  assert.ok(found.capabilities.tools && found.capabilities.extensions['io.modelcontextprotocol/events']);
  assert.equal((await mcp.request('tools/list')).resultType, 'complete');
  assert.equal((await mcp.request('events/list')).events[0].name, 'orders');
  const st = open(mcp, 'events/stream', { name: 'orders', cursor: null, heartbeatMs: 1000 });
  await until(() => st.named('events/active').length === 1);
  await s.hear('orders', { n: 1 });
  await until(() => st.named('events/event').length === 1 && st.named('events/heartbeat').length >= 1);
  const [event] = st.named('events/event');
  assert.equal(event._meta['io.modelcontextprotocol/subscriptionId'], st.named('events/active')[0]._meta['io.modelcontextprotocol/subscriptionId']);
  assert.equal(st.named('events/heartbeat').at(-1).cursor, event.cursor);
  st.stop();
  await st.done;
  await assert.rejects(async () => { for await (const _ of mcp.stream('events/stream', { name: 'nope' })) assert.equal(_.error?.code ?? _.method, -32023), assert.fail('ended'); });
});

test('over stdio: a subscription outlives a daemon restart and misses nothing', async (t) => {
  const s = await setup(t);
  const mcp = stdio(t, s.api);
  const st = open(mcp, 'events/stream', { name: 'orders', cursor: null });
  const listen = open(mcp, 'subscriptions/listen', { notifications: { eventsListChanged: true } });
  await until(() => st.named('events/active').length === 1);
  await s.hear('orders', { n: 1 });
  await until(() => st.named('events/event').length === 1);
  await s.stop();
  await s.start();
  await s.hear('orders', { n: 2 });
  await until(() => st.named('events/event').length === 2);
  assert.deepEqual(st.named('events/event').map((e) => e.data.events[0].n), [1, 2]);
  assert.equal(st.named('events/active').length, 1);
  await until(() => listen.named('events/list_changed').length === 1);
});

test('clients hear when the list changes, and a removed listener ends its subscriptions', async (t) => {
  const s = await setup(t);
  const listen = open(s.http, 'subscriptions/listen', { notifications: { eventsListChanged: true, toolsListChanged: true } });
  const st = open(s.http, 'events/stream', { name: 'orders' });
  await until(() => listen.named('subscriptions/acknowledged').length && st.named('events/active').length);
  assert.deepEqual(listen.named('subscriptions/acknowledged')[0].notifications, { eventsListChanged: true });
  await s.post('/listeners', { id: 'plain', source: { type: 'webhook' }, do: { type: 'log' } });
  assert.equal(listen.named('events/list_changed').length, 0);
  await fetch(`${s.api}/listeners/orders`, { method: 'DELETE' });
  await st.done;
  assert.deepEqual(st.named('events/terminated')[0].error.data, { kind: 'event' });
  await until(() => listen.named('events/list_changed').length === 1);
  listen.stop();
});

test('POST /mcp checks the token, the headers and the version, and its one tool only reads', async (t) => {
  const s = await setup(t);
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
  const ask = (method, params = {}, headers = {}) => fetch(`${s.api}/mcp`, {
    method: 'POST',
    headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { _meta, ...params } }),
  });
  const code = async (res) => [res.status, (await res.json()).error?.code];
  assert.deepEqual(await code(await ask('events/poll', { name: 'orders' })), [400, -32020]);
  assert.deepEqual(await code(await ask('events/poll', { name: 'orders' }, { 'mcp-name': 'other' })), [400, -32020]);
  assert.deepEqual(await code(await ask('events/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } })), [400, -32022]);
  assert.deepEqual((await (await ask('tools/list')).json()).result.tools.map((x) => [x.name, x.annotations.readOnlyHint]), [['read_event', true]]);
  assert.equal((await ask('events/list', {}, { origin: 'https://evil.example' })).status, 403);
  process.env.FOURTHEYE_TOKEN = 'sesame';
  t.after(() => delete process.env.FOURTHEYE_TOKEN);
  assert.equal((await ask('events/list')).status, 401);
  assert.equal((await ask('events/list', {}, { authorization: 'Bearer sesame' })).status, 200);
});

for (const mode of ['push', 'poll']) {
  test(`another fourtheye can listen to it (${mode}), and a batch is one event`, async (t) => {
    const s = await setup(t, [{ id: 'orders', batch: { window: '100ms' }, do: { type: 'event', text: '{{count}} orders' } }]);
    const heard = [];
    const l = new Listener(normalize({
      id: 'client', source: { type: 'mcp-events', url: `${s.api}/mcp`, event: 'orders', mode },
      do: { type: 'event' },
    }), { stateDir: tmp() });
    l.act = async (e) => { heard.push(e); return 'acted'; };
    l.start();
    t.after(() => l.stop());
    await until(() => l.health[0].okAt);
    await s.hear('orders', { n: 1 });
    await s.hear('orders', { n: 2 });
    await until(() => heard.length === 1);
    assert.match(JSON.stringify(heard[0].data), /"text":"2 orders".*"events":\[\{"n":1\},\{"n":2\}\]/);
  });
}
