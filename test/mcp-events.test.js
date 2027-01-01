import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { sink, tmp, until } from './helpers.js';
import { eventsServer } from './events-server.js';
import { Listener, normalize } from '../src/listener.js';
import { headerValue } from '../src/mcp-client.js';
import { paramHeaders } from '../src/sources/mcp-events.js';

const start = (def, stateDir = tmp(), alerts = []) =>
  new Listener(normalize(def), { stateDir, onAlert: (a) => alerts.push(a) }).start();

test('mcp-events push: occurrences after subscribing fire once each, with routing headers', async () => {
  const server = eventsServer();
  server.emit({ order: 0 }); // before the subscription: not owed
  const http = await server.startHttp();
  const out = sink();
  const l = start({
    id: 'orders',
    source: { type: 'mcp-events', url: http.url, event: 'order.created', arguments: { region: 'eu' } },
    do: out.action,
  });
  await until(() => server.seen.some((r) => r.method === 'events/stream'));
  await until(() => l.primed[0]);
  server.emit({ order: 1 });
  server.emit({ order: 2 }, 'us'); // filtered by the server on `region`
  server.emit({ order: 3 });
  await until(() => out.read().length === 2);
  assert.deepEqual(out.read().map((s) => [s.type, s.data.data.order]), [['order.created', 1], ['order.created', 3]]);

  const req = server.seen.find((r) => r.method === 'events/stream');
  assert.equal(req.headers['mcp-method'], 'events/stream');
  assert.equal(req.headers['mcp-name'], 'order.created');
  assert.equal(req.headers['mcp-param-region'], 'eu');
  assert.equal(req.headers['mcp-protocol-version'], '2026-07-28');
  assert.equal(req.params.cursor, null, 'a first subscription starts from now');
  assert.ok(req.params._meta['io.modelcontextprotocol/clientCapabilities'].extensions['io.modelcontextprotocol/events']);
  await l.stop();
  http.close();
});

test('mcp-events push: after a dropped stream, reconnects from its cursor and gets what it missed', async () => {
  const server = eventsServer({ heartbeatMs: 100 });
  const http = await server.startHttp();
  const out = sink();
  const l = start({ id: 'resume', source: { type: 'mcp-events', url: http.url, event: 'order.created' }, do: out.action });
  await until(() => server.seen.some((r) => r.method === 'events/stream'));
  server.emit({ order: 1 });
  await until(() => out.read().length === 1);
  http.dropStreams();
  server.emit({ order: 2 }); // while disconnected
  await until(() => out.read().length === 2);
  assert.deepEqual(out.read().map((s) => s.data.data.order), [1, 2]);
  const streams = server.seen.filter((r) => r.method === 'events/stream');
  assert.ok(streams.length >= 2);
  assert.match(streams.at(-1).params.cursor, /^o:\d+$/, 'reconnects with the saved cursor');
  await l.stop();
  http.close();
});

test('mcp-events push: a stream silent for three heartbeats is reopened', async () => {
  const server = eventsServer({ heartbeatMs: 40 });
  const http = await server.startHttp();
  const out = sink();
  const l = start({ id: 'hung', source: { type: 'mcp-events', url: http.url, event: 'order.created' }, do: out.action });
  await until(() => server.seen.some((r) => r.method === 'events/stream'));
  server.hang();
  server.emit({ order: 1 }); // the hung stream never delivers it
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].data.data.order, 1);
  assert.ok(server.seen.filter((r) => r.method === 'events/stream').length >= 2);
  await l.stop();
  http.close();
});

test('mcp-events push: a terminated subscription is not reopened, and the source reports why', async () => {
  const server = eventsServer();
  const http = await server.startHttp();
  const l = start({ id: 'revoked', source: { type: 'mcp-events', url: http.url, event: 'order.created' }, do: { type: 'log' } });
  await until(() => server.seen.some((r) => r.method === 'events/stream')); // the stream exists to be ended
  server.terminate();
  await until(() => l.health[0].lastError);
  assert.match(l.health[0].lastError, /ended the subscription: Forbidden \(-32024\)/);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(server.seen.filter((r) => r.method === 'events/stream').length, 1, 'no resubscribe after terminated');
  await l.stop();
  http.close();
});

test('mcp-events poll: drains hasMore, survives a daemon restart, and reports a gap', async (t) => {
  const server = eventsServer({ retain: 2 });
  const http = await server.startHttp();
  t.after(() => http.close());
  const stateDir = tmp();
  const out = sink();
  const def = {
    id: 'polled',
    source: { type: 'mcp-events', url: http.url, event: 'order.created', mode: 'poll', minPoll: '20ms', maxEvents: 1 },
    do: out.action,
  };
  let l = start(def, stateDir);
  // A failed assertion must not leave the listener polling, or the file never ends.
  t.after(() => l.stop());
  await until(() => server.seen.filter((r) => r.method === 'events/poll').length >= 2);
  server.emit({ order: 1 });
  server.emit({ order: 2 });
  // The second line shows before its action exits; stopping then would leave it running
  // next to the restarted listener's actions, and their writes to the file could mix.
  await until(() => out.read().length === 2 && l.state.outbox.length === 0);
  await l.stop();

  for (const n of [3, 4, 5, 6]) server.emit({ order: n }); // retain=2: 3 and 4 fall out of replay
  l = start(def, stateDir);
  await until(() => out.read().length === 5);
  const got = out.read();
  assert.deepEqual(got.slice(0, 2).map((s) => s.data.data.order), [1, 2]);
  assert.equal(got[2].type, 'gap');
  assert.equal(got[2].data.after, got[1].data.timestamp, 'the gap starts after the last event seen');
  assert.ok(got[2].data.until >= got[2].data.after);
  assert.deepEqual(got.slice(3).map((s) => s.data.data.order), [5, 6]);
});

test('mcp-events over stdio', async () => {
  const out = sink();
  const server = fileURLToPath(new URL('./events-server.js', import.meta.url));
  const l = start({
    id: 'stdio',
    source: { type: 'mcp-events', command: `node '${server}'`, env: { EMIT_EVERY_MS: '50' }, event: 'order.created' },
    do: out.action,
  });
  await until(() => out.read().length >= 2);
  assert.equal(out.read()[0].type, 'order.created');
  await l.stop();
});

test('mcp-events refuses a server without the Events extension, or without the event type', async () => {
  for (const [opts, event, why] of [
    [{ events: false }, 'order.created', /does not offer MCP Events/],
    [{}, 'nope', /no event type "nope"/],
  ]) {
    const server = eventsServer(opts);
    const http = await server.startHttp();
    const l = start({ id: `refused-${event}`, source: { type: 'mcp-events', url: http.url, event }, do: { type: 'log' } });
    await until(() => l.health[0].lastError);
    assert.match(l.health[0].lastError, why);
    assert.ok(!server.seen.some((r) => r.method.startsWith('events/') && r.method !== 'events/list'), 'no subscription was attempted');
    if (opts.events === false) assert.ok(!server.seen.some((r) => r.method === 'events/list'), 'no events/* request to a server without the extension');
    await l.stop();
    http.close();
  }
});

test('mcp-events: a 401 with an OAuth error body says so, instead of a JSON-RPC error', async (t) => {
  const { createServer } = await import('node:http');
  const srv = createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' }).end('{"error":"invalid_token","error_description":"A token is required"}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const l = start({ id: 'oauth', source: { type: 'mcp-events', url: `http://127.0.0.1:${srv.address().port}/mcp`, event: 'x' }, do: { type: 'log' } });
  await until(() => l.health[0].lastError);
  await l.stop();
  assert.match(l.health[0].lastError, /HTTP 401 .*wants a sign-in: run "fourtheye login mcp .*invalid_token/);
});

test('header values: plain ASCII as-is, anything else in the Base64 sentinel form', () => {
  assert.equal(headerValue('us-west1'), 'us-west1');
  assert.equal(headerValue(42), '42');
  assert.equal(headerValue(true), 'true');
  assert.equal(headerValue('Hello, 世界'), '=?base64?SGVsbG8sIOS4lueVjA==?=');
  assert.equal(headerValue(' padded '), '=?base64?IHBhZGRlZCA=?=');
  assert.equal(headerValue('=?base64?literal?='), '=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=');
});

test('x-mcp-header: nested properties map to headers; a bad annotation is refused', () => {
  const schema = {
    type: 'object',
    properties: {
      repo: { type: 'object', properties: { owner: { type: 'string', 'x-mcp-header': 'Owner' } } },
      label: { type: 'string' },
    },
  };
  assert.deepEqual(paramHeaders(schema, { repo: { owner: 'acme' }, label: 'bug' }), { 'mcp-param-owner': 'acme' });
  assert.deepEqual(paramHeaders(schema, {}), {});
  assert.throws(() => paramHeaders({ properties: { x: { type: 'number', 'x-mcp-header': 'X' } } }, { x: 1 }), /string, integer or boolean/);
  assert.throws(() => paramHeaders({ properties: { x: { type: 'string', 'x-mcp-header': 'bad name' } } }, {}), /valid header name/);
});

test('mcp-events: opts in to list changes and takes the new Mcp-Param headers after one', async () => {
  const server = eventsServer({ listChanged: true });
  const http = await server.startHttp();
  const l = start({
    id: 'relist',
    source: { type: 'mcp-events', url: http.url, event: 'order.created', mode: 'poll', minPoll: 20, arguments: { region: 'eu' } },
    do: { type: 'log' },
  });
  await until(() => server.seen.some((r) => r.method === 'subscriptions/listen'));
  const listen = server.seen.find((r) => r.method === 'subscriptions/listen');
  assert.deepEqual(listen.params.notifications, { eventsListChanged: true });
  const lists = () => server.seen.filter((r) => r.method === 'events/list').length;
  const before = lists();
  server.changeList('Zone');
  await until(() => lists() > before);
  await until(() => server.seen.at(-1).method === 'events/poll' && server.seen.at(-1).headers['mcp-param-zone'] === 'eu');
  assert.equal(server.seen.at(-1).headers['mcp-param-region'], undefined);
  await l.stop();
  http.close();
});

test('mcp-events: no list-change stream when the server does not offer one', async () => {
  const server = eventsServer();
  const http = await server.startHttp();
  const l = start({ id: 'nolist', source: { type: 'mcp-events', url: http.url, event: 'order.created', mode: 'poll', minPoll: 20 }, do: { type: 'log' } });
  await until(() => server.seen.filter((r) => r.method === 'events/poll').length >= 2);
  assert.equal(server.seen.some((r) => r.method === 'subscriptions/listen'), false);
  await l.stop();
  http.close();
});

test('mcp-events push: a stream that heartbeats and then goes silent is reconnected, even with no announced interval', async () => {
  const out = sink();
  const server = fileURLToPath(new URL('./silent-stream-server.js', import.meta.url));
  const l = start({
    id: 'silent',
    source: { type: 'mcp-events', command: `node '${server}'`, event: 'tick', mode: 'push' },
    do: out.action,
  });
  // The interval is learned from the heartbeats (100ms), so silence is noticed in well under 3s.
  try {
    await until(() => out.read().length >= 1, 3000);
    assert.equal(out.read()[0].data.data.resumedFrom, 'c0', 'reconnected with the last heartbeat cursor');
  } finally {
    await l.stop();
  }
});
