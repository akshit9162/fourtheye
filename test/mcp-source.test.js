// Any MCP server as a source: old or new protocol, signed in or not, with events or with only tools.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { sink, tmp, until } from './helpers.js';
import { mcpServer } from './mcp-server.js';
import { Listener, normalize } from '../src/listener.js';
import { connect } from '../src/mcp-client.js';
import { login } from '../src/mcp-auth.js';
import { testListener } from '../src/test-listener.js';

const wait = (n) => new Promise((r) => setTimeout(r, n));

async function setup(t, options, source, more = {}) {
  const server = await mcpServer(options);
  t.after(() => server.close());
  const out = sink();
  const start = (stateDir) => {
    const l = new Listener(normalize({ id: 'm', source: { type: 'mcp', url: server.url, every: '30ms', ...source }, do: out.action, ...more }), { stateDir, onAlert: () => {} }).start();
    t.after(() => l.stop());
    return l;
  };
  return { server, out, start, l: start(tmp()), failed: (l) => until(() => l.health[0].lastError) };
}

for (const era of ['modern', 'legacy']) {
  test(`${era} server: a new item in a tool's answer wakes the agent, what was there doesn't`, async (t) => {
    const { server, out, l } = await setup(t, { era }, { tool: 'list_orders', arguments: { region: 'eu' }, items: 'orders', key: ['id', 'status'] });
    await until(() => l.primed[0]);
    server.state.orders.push({ id: 2, status: 'new' });
    await until(() => out.read().length === 1);
    server.state.orders[0].status = 'paid';
    await until(() => out.read().length === 2);
    await wait(80);
    assert.deepEqual(out.read().map((s) => s.data), [{ id: 2, status: 'new' }, { id: 1, status: 'paid' }]);
    const call = server.calls('tools/call')[0];
    assert.deepEqual(call.params.arguments, { region: 'eu' });
    if (era === 'modern') assert.deepEqual([call.headers['mcp-name'], call.headers['mcp-param-region']], ['list_orders', 'eu']);
    else assert.equal(call.params._meta?.['io.modelcontextprotocol/protocolVersion'], undefined);
  });
}

test('an older server that forgets the session is greeted again', async (t) => {
  const { server, out, l } = await setup(t, { era: 'legacy' }, { tool: 'list_orders', items: 'orders', key: 'id' });
  await until(() => l.primed[0]);
  server.state.sessions.clear();
  server.state.orders.push({ id: 2 });
  await until(() => out.read().length === 1);
  assert.equal(server.calls('initialize').length, 2);
});

test('a value in the answer is watched alone, and JSON in text works like structured content', async (t) => {
  const { server, out, l } = await setup(t, {}, { tool: 'list_orders', key: 'total' });
  server.state.toolResult = { content: [{ type: 'text', text: '{"total": 1, "at": 1}' }] };
  await until(() => l.primed[0]);
  server.state.toolResult = { content: [{ type: 'text', text: '{"total": 1, "at": 2}' }] };
  await wait(100);
  assert.equal(out.read().length, 0);
  server.state.toolResult = { content: [{ type: 'text', text: '{"total": 2, "at": 3}' }] };
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].data.total, 2);
});

test('a tool that may change things is not called on a timer unless you say it is safe', async (t) => {
  const { server, l, failed } = await setup(t, {}, { tool: 'make_order' });
  await failed(l);
  assert.match(l.health[0].lastError, /read-only.*"readOnly": true/);
  assert.equal(server.calls('tools/call').length, 0);
  const ok = await setup(t, {}, { tool: 'make_order', readOnly: true });
  await until(() => ok.server.calls('tools/call').length > 0);
});

test('a tool error, a missing tool and a question back are failures, not news', async (t) => {
  const { server, out, l, failed } = await setup(t, {}, { tool: 'list_orders' });
  await until(() => l.primed[0]);
  server.state.toolResult = { isError: true, content: [{ type: 'text', text: 'database is down' }] };
  await failed(l);
  assert.match(l.health[0].lastError, /database is down/);
  server.state.toolResult = { resultType: 'input_required', inputRequests: {} };
  await until(() => /asks for input/.test(l.health[0].lastError));
  assert.equal(out.read().length, 0);
  const none = await setup(t, {}, { tool: 'nope' });
  await failed(none.l);
  assert.match(none.l.health[0].lastError, /no tool "nope".*list_orders/);
});

test('a resource: its update notice is heard at once, long before the timer', async (t) => {
  const { server, out, l } = await setup(t, {}, { resource: 'note://a', every: '1h' });
  await until(() => l.primed[0] && server.streams.size === 1);
  server.state.note = 'second';
  server.updated('note://a');
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].data.text, 'second');
});

test('test_listener shows what a tool answers, once', async (t) => {
  const server = await mcpServer();
  t.after(() => server.close());
  const r = await testListener({ source: { type: 'mcp', url: server.url, tool: 'list_orders', items: 'orders', key: 'id' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.seen, 1);
  assert.equal(server.calls('tools/call').length, 1);
});

test('events from a server written to the ChatGPT guide are heard, with either protocol', async (t) => {
  for (const era of ['modern', 'legacy']) {
    const log = [];
    const methods = {
      'events/list': () => ({ events: [{ name: 'comment.created', delivery: ['poll'], inputSchema: { type: 'object' } }] }),
      'events/poll': ({ cursor }) => ({ events: log.slice(Number(cursor ?? log.length)), cursor: String(log.length), nextPollMs: 20 }),
    };
    const { out, l } = await setup(t, { era, capabilities: { events: {} }, methods }, { type: 'mcp-events', event: 'comment.created', minPoll: 20 });
    await until(() => l.state.cursor[0]?.position);
    log.push({ eventId: 'c1', name: 'comment.created', timestamp: new Date().toISOString(), data: { text: 'hi' } });
    await until(() => out.read().length === 1);
    assert.equal(out.read()[0].data.data.text, 'hi', era);
  }
});

test('a server that wants a sign-in: says how, then works, and renews its token by itself', async (t) => {
  const { server, out, l, failed } = await setup(t, { login: true }, { tool: 'list_orders', items: 'orders', key: 'id' });
  await failed(l);
  assert.match(l.health[0].lastError, new RegExp(`fourtheye login mcp ${server.url}`));
  await login(server.url, { open: (u) => fetch(u), show: () => {} });
  assert.equal(server.state.asked.resource, server.url);
  assert.equal(server.state.asked.scope, 'orders offline_access');
  await until(() => l.primed[0]);
  const dir = path.join(process.env.FOURTHEYE_HOME, 'mcp-auth');
  for (const f of readdirSync(dir)) assert.equal(statSync(path.join(dir, f)).mode & 0o777, 0o600);
  server.state.tokens.clear(); // expired early
  server.state.orders.push({ id: 2 });
  await until(() => out.read().length === 1);
  // Several at once share one renewal: a refresh token is good once.
  server.state.tokens.clear();
  await Promise.all([1, 2, 3].map(() => connect({ url: server.url }).open()));
});

test('sign-in refuses an answer from another authorization server, and a token is not kept', async (t) => {
  const server = await mcpServer({ login: true, issFails: true });
  t.after(() => server.close());
  await assert.rejects(login(server.url, { open: (u) => fetch(u), show: () => {} }), /another sign-in server/);
  await assert.rejects(connect({ url: server.url }).open(), /fourtheye login mcp/);
});

test('a token in the listener file is used as it is, never the saved sign-in', async (t) => {
  const server = await mcpServer({ login: true });
  t.after(() => server.close());
  await login(server.url, { open: (u) => fetch(u), show: () => {} });
  await assert.rejects(connect({ url: server.url, headers: { Authorization: 'Bearer wrong' } }).open(), /401/);
});
