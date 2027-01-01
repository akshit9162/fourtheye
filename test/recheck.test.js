// Wait, look again, and wake only if it is still so. And the last week, replayed without waking anyone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { fakeSource, sink, tmp, until } from './helpers.js';
import { History } from '../src/history.js';
import { Listener, normalize } from '../src/listener.js';
import { replay, report } from '../src/replay.js';

const pause = (n) => new Promise((r) => setTimeout(r, n));
const DOWN = { 'data.status': 'down' };
const last = (l) => l.state.recent.at(-1)?.outcome;

function start(t, def, stateDir = tmp()) {
  const l = new Listener(normalize({ id: 'r', when: DOWN, limit: false, ...def }), { stateDir, onAlert: () => {} }).start();
  t.after(() => l.stop());
  return l;
}

/** A status API whose answer the test sets. */
async function api(t, body) {
  const s = { body, code: 200, asked: 0 };
  const server = createServer((req, res) => { s.asked++; res.writeHead(s.code); res.end(JSON.stringify(s.body)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  s.source = { type: 'poll', url: `http://127.0.0.1:${server.address().port}/`, items: 'services', key: ['id', 'status'], every: '40ms', hostGap: '1ms' };
  return s;
}
const service = (status, id = 'db') => ({ services: [{ id, status }] });

test('a polled thing that cleared while waiting wakes nobody, and recent says so', async (t) => {
  const s = await api(t, service('up'));
  const out = sink();
  const l = start(t, { source: s.source, recheck: { after: '300ms', of: 'data.id' }, do: out.action });
  await until(() => l.primed[0]);
  s.body = service('down');
  await until(() => /^waiting 300ms/.test(last(l)));
  s.body = service('up');
  await until(() => l.state.recent.some((r) => r.outcome === 'cleared within 300ms, no wake'));
  await pause(100);
  assert.deepEqual(out.read(), []);
  assert.equal(l.describe().waiting, undefined);
});

test('a polled thing that is still so wakes the agent once, after the wait', async (t) => {
  const s = await api(t, service('up'));
  const out = sink();
  const l = start(t, { source: s.source, recheck: { after: '300ms', of: 'data.id' }, do: out.action });
  await until(() => l.primed[0]);
  s.body = service('down');
  await until(() => l.state.waiting.length);
  assert.deepEqual(out.read(), []);
  await until(() => out.read().length);
  await pause(400);
  assert.equal(out.read().length, 1);
  assert.equal(out.read()[0].data.id, 'db');
});

test('without "of", an entry is found again by its key, and one that is gone has cleared', async (t) => {
  const s = await api(t, { services: [] });
  const out = sink();
  const l = start(t, { source: { ...s.source, key: 'id' }, recheck: '300ms', do: out.action });
  await until(() => l.primed[0]);
  s.body = { services: [{ id: 'a', status: 'down' }, { id: 'b', status: 'down' }] };
  await until(() => l.state.waiting.length === 2);
  s.body = service('down', 'b');
  await until(() => out.read().length);
  await pause(100);
  assert.deepEqual(out.read().map((e) => e.data.id), ['b']);
});

test('one watched value that changes again while waiting is one wake', async (t) => {
  const s = await api(t, { price: 120 });
  const out = sink();
  const { items, ...source } = s.source;
  const l = start(t, { source: { ...source, key: 'price' }, when: { 'data.price': { lt: 100 } }, recheck: '400ms', do: out.action });
  await until(() => l.primed[0]);
  s.body = { price: 99 };
  await until(() => l.state.waiting.length);
  s.body = { price: 98 };
  await until(() => l.state.recent.some((r) => /^same as one waiting/.test(r.outcome)));
  await until(() => out.read().length);
  await pause(500);
  assert.equal(out.read().length, 1);
});

test('back in stock for a moment wakes nobody, and back for good before the next ask still does', async (t) => {
  let inStock = false;
  const server = createServer((_, res) => res.end(`<title>Shoes</title><script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'Shoes', offers: { price: 10, priceCurrency: 'INR', availability: `https://schema.org/${inStock ? 'InStock' : 'OutOfStock'}` } })}</script>`));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const out = sink();
  const l = start(t, { use: 'back-in-stock', with: { url }, when: undefined, recheck: '200ms', do: out.action });
  await until(() => l.primed[0]);
  // The source itself asks every 10 minutes. Once each here, or the test would show it the moment in between.
  const ask = async () => { await pause(50); l.nudge(0); await until(() => l.state.waiting.length, 4000); };
  inStock = true;
  await ask();
  inStock = false;
  await until(() => l.state.recent.some((r) => /^cleared/.test(r.outcome)));
  assert.deepEqual(out.read(), []);
  inStock = true;
  await ask();
  await until(() => out.read().length === 1);
});

test('an entry that cleared is heard again when it is back, by the same key, and not while it is fine', async (t) => {
  for (const key of ['id', ['id', 'status']]) {
    const s = await api(t, service('up'));
    const out = sink();
    const l = start(t, { source: { ...s.source, key, every: '10m' }, recheck: { after: '200ms', of: 'data.id' }, do: out.action, emitInitial: key === 'id' });
    await until(() => l.primed[0]);
    if (key === 'id') l.state.seen.clear(); // as if it had been down when first listed
    s.body = service('down');
    await until(() => { l.nudge(0); return l.state.waiting.length; });
    s.body = service('up');
    await until(() => l.state.recent.some((r) => /^cleared/.test(r.outcome)));
    l.nudge(0);
    await pause(100);
    s.body = service('down');
    await until(() => { l.nudge(0); return l.state.waiting.length; });
    await until(() => out.read().length === 1);
  }
});

test('when looking again fails, the agent is woken and recent says why', async (t) => {
  const s = await api(t, service('up'));
  const out = sink();
  const l = start(t, { source: s.source, recheck: { after: '200ms', of: 'data.id' }, do: out.action });
  await until(() => l.primed[0]);
  s.body = service('down');
  await until(() => l.state.waiting.length);
  s.code = 500;
  await until(() => out.read().length);
  assert.match(l.state.recent.find((r) => r.key === 'db|down').why, /^could not check again: HTTP 500/);
});

test('a stream or webhook is judged by what it says next about the same thing', async (t) => {
  const f = fakeSource();
  const out = sink();
  const l = start(t, { source: f.source, recheck: { after: '250ms', of: 'data.id' }, do: out.action });
  const say = (id, status) => f.send({ key: `${id}${status}${Math.random()}`, data: { id, status } });
  say('a', 'down');
  say('b', 'down');
  say('c', 'down');
  say('a', 'up');
  say('c', 'up');
  say('c', 'down'); // flapped: down at the end is still down
  await until(() => out.read().length === 2);
  await pause(300);
  assert.deepEqual(out.read().map((e) => e.data.id).sort(), ['b', 'c']);
});

test('a command looks: 0 is still so, 1 is cleared, anything else wakes', async (t) => {
  const f = fakeSource();
  const out = sink();
  start(t, { source: f.source, recheck: { after: '50ms', run: `node -e 'process.exit(JSON.parse(require("fs").readFileSync(0)).data.code)'` }, do: out.action });
  for (const code of [0, 1, 7]) f.send({ key: `k${code}`, data: { status: 'down', code } });
  await until(() => out.read().length === 2);
  await pause(200);
  assert.deepEqual(out.read().map((e) => e.data.code).sort(), [0, 7]);
});

test('a match that waits survives a restart, also when it came due meanwhile', async (t) => {
  const f = fakeSource();
  const out = sink();
  const dir = tmp();
  const def = { source: f.source, recheck: { after: '300ms', of: 'data.id' }, do: out.action };
  const first = start(t, def, dir);
  f.send({ key: 'k', data: { id: 'a', status: 'down' } });
  await until(() => first.state.waiting.length);
  await first.stop();
  await pause(350);
  assert.deepEqual(out.read(), []);
  const second = start(t, def, dir);
  await until(() => out.read().length);
  await until(() => last(second) === 'acted');
  assert.equal(second.state.recent.length, 1);
});

test('a listener that reached its end still settles what waits', async (t) => {
  const f = fakeSource();
  const out = sink();
  const l = start(t, { source: f.source, until: '150ms', recheck: { after: '400ms', of: 'data.id' }, do: out.action });
  f.send({ key: 'k', data: { id: 'a', status: 'down' } });
  await until(() => out.read().length);
  await until(() => l.status === 'expired');
});

test('the model is asked after the wait, not before', async (t) => {
  const f = fakeSource();
  const asked = path.join(tmp(), 'asked');
  const out = sink();
  const l = start(t, { source: f.source, recheck: { after: '200ms', of: 'data.id' }, do: out.action, agent: { prompt: 'x', command: `echo 1 >> '${asked}'; echo '{"act":true,"reason":"r"}'` } });
  f.send({ key: '1', data: { id: 'a', status: 'down' } });
  f.send({ key: '2', data: { id: 'b', status: 'down' } });
  f.send({ key: '3', data: { id: 'a', status: 'up' } });
  await until(() => l.state.waiting.length === 2);
  assert.equal(existsSync(asked), false);
  await until(() => out.read().length);
  assert.equal(readFileSync(asked, 'utf8'), '1\n');
});

test('a recheck that could never tell is refused', () => {
  const no = (def, why) => assert.throws(() => normalize({ id: 'x', when: DOWN, ...def }), why);
  no({ source: { type: 'webhook' }, recheck: '5m' }, /can't ask a webhook source again/);
  no({ source: { type: 'poll', url: 'http://x' }, when: undefined, recheck: '5m' }, /needs a "when" rule/);
  no({ source: { type: 'poll', url: 'http://x' }, recheck: '0m' }, /longer than nothing/);
  no({ source: { type: 'poll', url: 'http://x' }, recheck: { of: 'data.id' } }, /not a duration/);
  no({ source: { type: 'poll', url: 'http://x' }, recheck: '5m', missing: { for: '1d' } }, /can't be together/);
  normalize({ id: 'x', source: { type: 'webhook' }, recheck: { after: '5m', run: 'true' } });
});

// Replay

const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
/** A history file with [minutes ago, thing, status] in it. */
function past(rows, more = {}) {
  const dir = tmp();
  writeFileSync(path.join(dir, 'r.history.jsonl'), rows.map(([min, id, status, extra]) => `${JSON.stringify({ time: ago(min), key: `${id}${min}`, source: 'webhook', data: { id, status, title: `${id} is ${status}` }, outcome: 'acted', ...extra })}\n`).join(''));
  return { dir, def: normalize({ id: 'r', source: { type: 'webhook' }, when: DOWN, ...more }) };
}

test('replay says when it would have woken the agent, and which had cleared by then', async () => {
  const { dir, def } = past([[3000, 'db', 'down'], [2996, 'db', 'up'], [2000, 'web', 'down'], [1000, 'web', 'up'], [20 * 1440, 'old', 'down']], { recheck: { after: '5m', of: 'data.id' } });
  const r = await replay(def, { dir, now: NOW });
  assert.deepEqual(r.wakes.map(({ what, cleared, lasted }) => ({ what, cleared, lasted })), [
    { what: 'db is down', cleared: 240_000, lasted: undefined },
    { what: 'web is down', cleared: undefined, lasted: true },
  ]);
  const text = report(r);
  assert.match(text, /4 events since .*, and 1 wake\n/);
  assert.match(text, /db is down {3}cleared after 4m, no wake/);
  assert.match(text, /1 of 2 cleared within 5m, so "recheck" drops them/);
  const longer = await replay(def, { dir, now: NOW, wait: '20h' });
  assert.equal(longer.wakes.filter((w) => w.cleared).length, 2);
});

test('replay without a named thing counts wakes and does not claim to know how they went', async () => {
  const { dir, def } = past([[300, 'a', 'down'], [200, 'b', 'up'], [100, 'c', 'down', { outcome: 'own write' }]]);
  const text = report(await replay(def, { dir, now: NOW }));
  assert.match(text, /3 events since .*, and 1 wake\n/);
  assert.match(text, /is for you to say/);
  assert.match(text, /1 more were your agent's own writes/);
  assert.doesNotMatch(text, /cleared within/);
});

test('replay follows "becomes", the limit, quiet hours and what the model said', async () => {
  const b = past([[50, 'a', 'up', { outcome: 'already there' }], [40, 'a', 'down'], [30, 'a', 'down'], [20, 'a', 'up'], [10, 'a', 'down']], { becomes: 'data.id' });
  assert.equal((await replay(b.def, { dir: b.dir, now: NOW })).wakes.length, 2);
  const many = Array.from({ length: 4 }, (_, i) => [40 - i, `s${i}`, 'down']);
  const l = past(many, { limit: { perHour: 3 } });
  assert.match(report(await replay(l.def, { dir: l.dir, now: NOW })), /More than 3 came within an hour/);
  const q = past(many, { quiet: { from: '00:00', to: '23:59' } });
  assert.ok((await replay(q.def, { dir: q.dir, now: NOW })).quiet >= 3);
  const m = past([[9, 'a', 'down', { outcome: 'agent said no' }], [8, 'b', 'down']], { agent: { prompt: 'x' } });
  const text = report(await replay(m.def, { dir: m.dir, now: NOW }));
  assert.match(text, /up to 1 wake\n/);
  assert.match(text, /said no to 1 more/);
});

test('replay asks a feed what it still holds, so a new listener has a past', async (t) => {
  const s = await api(t, { services: [{ id: 1, status: 'down', created_at: ago(60) }, { id: 2, status: 'up', created_at: ago(50) }, { id: 3, status: 'down', created_at: ago(30 * 1440) }, { id: 4, status: 'down' }] });
  const r = await replay(normalize({ id: 'new', source: s.source, when: DOWN }), { dir: tmp(), now: NOW });
  assert.equal(r.events, 2);
  assert.equal(r.wakes.length, 1);
  assert.match(report(r), /2 events come from what the source holds, as it reads now/);
  assert.match(report(r), /holds 1 more that don't say when they came/);
});

test('what a running listener hears is what replay goes through, and nobody is woken again', async (t) => {
  const f = fakeSource();
  const out = sink();
  const dir = tmp();
  const def = { source: f.source, do: out.action };
  const l = start(t, def, dir);
  f.send({ key: '1', data: { id: 'a', status: 'down' } });
  f.send({ key: '2', data: { id: 'a', status: 'up' } });
  await until(() => out.read().length && l.state.recent.length === 2);
  await l.stop();
  const file = path.join(dir, 'r.history.jsonl');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const r = await replay(normalize({ id: 'r', when: DOWN, ...def }), { dir });
  assert.deepEqual([r.events, r.wakes.length], [2, 1]);
  const edited = await replay(normalize({ id: 'r', ...def, when: { 'data.status': 'up' } }), { dir });
  assert.deepEqual(edited.wakes.map((w) => JSON.parse(w.what).status), ['up']);
  assert.equal(out.read().length, 1);
});

test('a hard kill costs the history nothing, and an event being judged then is in it once', async (t) => {
  const f = fakeSource();
  const dir = tmp();
  const def = { source: f.source, recheck: { after: '1h', of: 'data.id' }, do: { type: 'log' }, filter: (e) => (e.data.slow ? pause(300).then(() => true) : true) };
  start(t, def, dir).state.save(); // never stopped before the next one reads what is on disk
  f.send({ key: '1', data: { id: 'a', status: 'down' } });
  const file = path.join(dir, 'r.history.jsonl');
  await until(() => existsSync(file));
  assert.match(readFileSync(file, 'utf8'), /"key":"1".*"outcome":"waiting 1h/);
  const state = path.join(dir, 'r.json');
  f.send({ key: '2', data: { id: 'b', status: 'down', slow: true } });
  await until(() => /"inflight":\[/.test(readFileSync(state, 'utf8')));
  const copy = tmp();
  for (const n of ['r.json', 'r.history.jsonl']) writeFileSync(path.join(copy, n), readFileSync(path.join(dir, n)));
  const next = start(t, { ...def, source: fakeSource().source }, copy);
  await until(() => next.state.waiting.length === 2);
  await until(() => new History('r', copy).read().length === 2);
  await pause(100);
  assert.deepEqual(new History('r', copy).read().map((e) => e.key), ['1', '2']);
});

test('the history goes with a removed listener, ended or not, and "history": false keeps none', async (t) => {
  const f = fakeSource();
  const dir = tmp();
  const file = path.join(dir, 'r.history.jsonl');
  const l = start(t, { source: f.source, do: { type: 'log' } }, dir);
  f.send({ key: '1', data: { status: 'up' } });
  await until(() => existsSync(file));
  await l.stop('expired');
  assert.equal(existsSync(file), true);
  await l.stop('removed');
  assert.equal(existsSync(file), false);
  const none = start(t, { source: f.source, history: false, do: { type: 'log' } }, dir);
  f.send({ key: '2', data: { status: 'up' } });
  await until(() => none.state.recent.length);
  await none.stop();
  assert.equal(existsSync(file), false);
});

test('an event judged again after a crash is in the history once, as it ended', () => {
  const h = new History('r', tmp());
  const event = { time: new Date().toISOString(), source: 'webhook', data: { id: 'a' } };
  h.add(event, { outcome: 'waiting 5m to check again' });
  h.add({ ...event, data: { id: 'b' } }, { outcome: 'acted' }); // another in the same millisecond
  h.add(event, { outcome: 'acted' });
  h.flush();
  assert.deepEqual(h.read().map((e) => [e.data.id, e.outcome]).sort(), [['a', 'acted'], ['b', 'acted']]);
});

test('the history keeps a week and five megabytes, and survives a torn line', () => {
  const dir = tmp();
  const h = new History('r', dir);
  const at = (min, data = {}) => ({ time: new Date(Date.now() - min * 60_000).toISOString(), key: String(min), source: 'sse', data });
  h.add(at(8 * 1440), { outcome: 'acted' });
  h.add(at(1), { outcome: 'acted' });
  h.add(at(2, { text: 'x'.repeat(30_000) }), { outcome: 'acted' });
  h.add(at(3), { outcome: 'pending' });
  h.flush();
  appendFileSync(h.file, '{"time":"20');
  assert.deepEqual(h.read().map((e) => [e.key, Boolean(e.tooLong)]), [['2', true], ['1', false]]);
  for (let i = 0; i < 400; i++) h.add(at(0, { i, text: 'y'.repeat(15_000) }), { outcome: 'acted' });
  h.flush();
  assert.ok(statSync(h.file).size < 2_600_000);
  assert.equal(h.read().at(-1).data.i, 399);
});

test('fourtheye replay takes a listener id or a file', async () => {
  const home = tmp();
  const { mkdirSync } = await import('node:fs');
  for (const d of ['listeners', 'state']) mkdirSync(path.join(home, d));
  writeFileSync(path.join(home, 'listeners', 'other-name.json'), JSON.stringify({ id: 'r', source: { type: 'webhook' }, when: DOWN, recheck: { after: '5m', of: 'data.id' } }));
  writeFileSync(path.join(home, 'state', 'r.history.jsonl'), `${JSON.stringify({ time: new Date(Date.now() - 3_600_000).toISOString(), key: 'k', source: 'webhook', data: { id: 'a', status: 'down', title: 'a is down' } })}\n`);
  const run = (...args) => promisify(execFile)(process.execPath, ['src/cli.js', 'replay', ...args], { env: { ...process.env, FOURTHEYE_HOME: home } });
  assert.match((await run('r')).stdout, /1 event since .*, and 1 wake\n[\s\S]*a is down {3}still so 5m later/);
  assert.match((await run(path.join(home, 'listeners', 'other-name.json'), '7d', '--wait', '10m')).stdout, /still so 10m later/);
  await assert.rejects(run('nope'), /there is no listener or file called nope/);
});
