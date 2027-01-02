// An event that reached fourtheye wakes the agent, whatever happens in between: a crash, a pause,
// an outage, a changed event type, or a rule that was not written with missed events in mind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fakeSource, sink, tmp, until } from './helpers.js';
import { eventsServer } from './events-server.js';
import { Daemon } from '../src/daemon.js';
import { Listener, normalize } from '../src/listener.js';

const wait = (n) => new Promise((r) => setTimeout(r, n));
const orders = (out) => out.read().map((s) => s.type === 'gap' ? 'gap' : s.data.data.order);

async function serve(t, opts) {
  const server = eventsServer(opts);
  const http = await server.startHttp();
  t.after(() => http.close());
  return { server, url: http.url };
}

/** A listener as a daemon runs it. Ends like a crash with `kill`: nothing more is saved or sent. */
function run(t, def, stateDir = tmp(), onAlert = () => {}) {
  const l = new Listener(normalize(def), { stateDir, onAlert }).start();
  t.after(() => l.stop());
  return Object.assign(l, {
    kill() {
      l.state.save();
      l.state.save = () => {};
      l.runActions = async () => 'dead';
      l.abort.abort();
      clearInterval(l.timer);
      clearTimeout(l.batchTimer);
      l.status = 'stopped';
    },
  });
}

async function daemonAt(t, { port = 0, stateDir = tmp(), dir = tmp() } = {}) {
  const daemon = await new Daemon({ dir, port, stateDir }).start();
  t.after(() => daemon.stop());
  const api = `http://127.0.0.1:${daemon.port}`;
  const add = async (def) => {
    const res = await fetch(`${api}/listeners`, { method: 'POST', body: JSON.stringify(def) });
    assert.equal(res.status, 201, await res.clone().text());
  };
  return { daemon, api, add, stateDir, dir };
}

test('a gap reaches the agent even when the rule is about something else', async (t) => {
  const { server, url } = await serve(t, { retain: 2 });
  const out = sink();
  const stateDir = tmp();
  const def = { id: 'g', source: { type: 'mcp-events', url, event: 'order.created', mode: 'poll', minPoll: 20 }, when: { 'data.data.order': { gt: 0 } }, do: out.action };
  const a = run(t, def, stateDir);
  await until(() => a.state.cursor[0].position);
  server.emit({ order: 1 });
  await until(() => out.read().length === 1);
  await a.stop();
  for (let i = 2; i < 8; i++) server.emit({ order: i });
  run(t, def, stateDir);
  await until(() => out.read().length === 4);
  assert.deepEqual(orders(out), [1, 'gap', 6, 7]);
});

test('a gap does not count as the thing a listener waits for', async (t) => {
  const src = fakeSource();
  const l = run(t, { id: 'm', source: src.source, missing: { for: '1h' }, do: { type: 'log' } });
  src.send({ key: 'gap:1', gap: true, type: 'gap', data: { gap: true } });
  await until(() => l.state.recent.length === 1 && l.state.recent[0].outcome !== 'pending');
  assert.match(l.state.recent[0].outcome, /missed/);
  assert.equal(l.missing.mark.last ?? null, null);
});

test('an event being judged when fourtheye dies is judged again', async (t) => {
  const src = fakeSource();
  const out = sink();
  const stateDir = tmp();
  let asked = 0;
  const def = (filter) => ({ id: 'j', source: src.source, filter, do: out.action });
  const a = run(t, def(() => { asked++; return new Promise(() => {}); }), stateDir);
  await until(() => a.primed[0]);
  src.send({ key: 'k1', data: { n: 1 } });
  await until(() => asked === 1);
  a.kill();
  run(t, def(() => true), stateDir);
  await until(() => out.read().length === 1);
  await wait(100);
  assert.deepEqual(out.read().map((s) => s.data.n), [1]);
});

test('an event that keeps killing fourtheye is given up, with an alert', async (t) => {
  const src = fakeSource();
  const stateDir = tmp();
  const alerts = [];
  const def = { id: 'poison', source: src.source, filter: () => new Promise(() => {}), do: { type: 'log' } };
  let l = run(t, def, stateDir, (a) => alerts.push(a));
  await until(() => l.primed[0]);
  src.send({ key: 'k1', data: { title: 'bad one' } });
  await until(() => l.state.inflight.length === 1);
  for (let i = 0; i < 4; i++) {
    l.kill();
    l = run(t, def, stateDir, (a) => alerts.push(a));
  }
  assert.equal(l.state.inflight.length, 0);
  assert.match(alerts.join('\n'), /bad one/);
});

test('grouped events survive a crash and a normal restart, and arrive once', async (t) => {
  for (const end of ['kill', 'stop']) {
    const src = fakeSource();
    const out = sink();
    const stateDir = tmp();
    const def = (window) => ({ id: 'b', source: src.source, batch: { window }, do: out.action });
    const a = run(t, def('1h'), stateDir);
    await until(() => a.primed[0]);
    for (let n = 1; n <= 3; n++) src.send({ key: `k${n}`, data: { n } });
    await until(() => a.state.batch.length === 3);
    await a[end]();
    assert.equal(out.read().length, 0, `${end}: still waiting for its window`);
    const b = run(t, def('1h'), stateDir);
    assert.equal(b.state.batch.length, 3);
    b.state.batchAt = Date.now();
    await b.stop();
    const c = run(t, def('1h'), stateDir);
    await until(() => out.read().length === 1);
    assert.deepEqual(out.read()[0].batch.map((s) => s.data.n), [1, 2, 3], end);
    await until(() => c.state.recent.every((r) => /acted \(1 wake for 3/.test(r.outcome)));
  }
});

test('events over the limit are held, and resuming sends them as one wake', async (t) => {
  const src = fakeSource();
  const out = sink();
  const stateDir = tmp();
  const def = { id: 'l', source: src.source, limit: { perHour: 2 }, do: out.action };
  const a = run(t, def, stateDir);
  await until(() => a.primed[0]);
  for (let n = 1; n <= 5; n++) src.send({ key: `k${n}`, data: { n } });
  await until(() => a.state.held?.count === 3);
  assert.equal(out.read().length, 2);
  assert.equal(a.describe().held, 3);
  a.kill();
  const b = run(t, def, stateDir);
  b.resume();
  await until(() => out.read().length === 3);
  const late = out.read()[2];
  assert.deepEqual([late.count, late.batch.map((s) => s.data.n), late.held.reason], [3, [3, 4, 5], 'paused']);
  assert.equal(b.state.held, null);
  src.send({ key: 'k6', data: { n: 6 } });
  await until(() => out.read().length === 4);
});

test('what is held stays bounded: the count is right, the newest are kept', async (t) => {
  const src = fakeSource();
  const out = sink();
  const a = run(t, { id: 'many', source: src.source, limit: { perHour: 1 }, do: out.action });
  await until(() => a.primed[0]);
  for (let n = 1; n <= 81; n++) src.send({ key: `k${n}`, data: { n } });
  await until(() => a.state.held?.count === 80);
  a.resume();
  await until(() => out.read().length === 2);
  const late = out.read()[1];
  assert.deepEqual([late.count, late.batch.length, late.batch.at(-1).data.n], [80, 50, 81]);
});

test('webhook: events sent while fourtheye was off longer than the server retries are replayed', async (t) => {
  const { server, url } = await serve(t, { tries: 2, retryMs: 20, liveRefresh: 'noop' });
  const out = sink();
  const first = await daemonAt(t);
  const def = { id: 'o', source: { type: 'mcp-events', url, event: 'order.created', mode: 'webhook', callbackUrl: `${first.api}/hooks/o` }, do: out.action };
  await first.add(def);
  await until(() => server.hooks.size > 0);
  server.emit({ order: 1 });
  await until(() => out.read().length === 1);
  await until(() => first.daemon.listeners.get('o').listener.state.cursor[0].position === 'o:1');
  const { port } = first.daemon;
  await first.daemon.stop();
  server.emit({ order: 2 });
  server.emit({ order: 3 });
  await wait(300); // its retries are over
  await daemonAt(t, { port, stateDir: first.stateDir, dir: first.dir });
  await until(() => out.read().length === 3);
  server.emit({ order: 4 });
  await until(() => out.read().length === 4);
  assert.deepEqual(orders(out).sort(), [1, 2, 3, 4]);
});

test('webhook: two subscriptions in one listener are both heard, each at its own address', async (t) => {
  const { server, url } = await serve(t);
  const out = sink();
  const { api, add } = await daemonAt(t);
  await add({ id: 'w', sources: ['eu', 'us'].map((region) => ({ type: 'mcp-events', url, event: 'order.created', mode: 'webhook', arguments: { region }, callbackUrl: `${api}/hooks/w` })), do: out.action });
  await until(() => server.hooks.size === 2);
  assert.equal(new Set([...server.hooks.values()].map((h) => h.url)).size, 2);
  server.emit({ order: 1 }, 'eu');
  server.emit({ order: 2 }, 'us');
  await until(() => out.read().length === 2);
  assert.deepEqual(orders(out).sort(), [1, 2]);
});

test('a changed event type is subscribed to again; a lost permission is not', async (t) => {
  const { server, url } = await serve(t);
  const out = sink();
  const l = run(t, { id: 't', source: { type: 'mcp-events', url, event: 'order.created', mode: 'push' }, do: out.action });
  const opened = () => server.seen.filter((r) => r.method === 'events/stream').length;
  await until(() => l.health[0].asks === 'replay'); // the stream is open, so there is one to end
  server.terminate({ code: -32026, message: 'Unsupported', data: { feature: 'payloadSchema', reason: 'schema_changed' } });
  await until(() => opened() === 2);
  assert.equal(server.seen.filter((r) => r.method === 'events/list').length, 2, 'it read the list again');
  await until(() => !l.health[0].failingSince);
  server.emit({ order: 1 });
  await until(() => out.read().length === 1);
  server.terminate();
  await wait(1500);
  assert.equal(opened(), 2);
});

test('removing a listener, or pointing it elsewhere, ends its webhook subscription', async (t) => {
  const { server, url } = await serve(t);
  const { daemon, api, add } = await daemonAt(t);
  const def = (region) => ({ id: 'r', source: { type: 'mcp-events', url, event: 'order.created', mode: 'webhook', ttlMs: null, arguments: { region }, callbackUrl: `${api}/hooks/r` }, do: { type: 'log' } });
  await add(def('eu'));
  await until(() => server.hooks.size === 1 && !daemon.listeners.get('r').listener.health[0].failingSince);
  await add(def('us'));
  await until(() => [...server.hooks.values()].map((h) => h.params.arguments.region).join() === 'us');
  await until(() => daemon.listeners.get('r').listener.health[0].okAt);
  await fetch(`${api}/listeners/r`, { method: 'DELETE' });
  await until(() => server.hooks.size === 0);
});

test('a restart does not end a webhook subscription', async (t) => {
  const { server, url } = await serve(t);
  const { daemon, api, add } = await daemonAt(t);
  await add({ id: 's', source: { type: 'mcp-events', url, event: 'order.created', mode: 'webhook', callbackUrl: `${api}/hooks/s` }, do: { type: 'log' } });
  await until(() => server.hooks.size === 1 && daemon.listeners.get('s').listener.health[0].okAt);
  await daemon.stop();
  assert.equal(server.hooks.size, 1);
});
