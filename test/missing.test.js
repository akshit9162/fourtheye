import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { eventsServer } from './events-server.js';
import { fakeSource, sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';
import { checkMissing, lastDeadline, Missing, nextDeadline, timeOf } from '../src/missing.js';

process.env.FOURTHEYE_SETTLE_MS = '50';
const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const show = (t) => t && new Date(t).toLocaleString('sv-SE').slice(0, 16);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test('the next deadline: day of the month, last day, weekday, every day, one date', () => {
  const next = (on, after, by = '18:00') => show(nextDeadline({ by, on }, after));
  assert.equal(next([5], local(2027, 1, 5, 17, 59)), '2027-01-05 18:00');
  assert.equal(next([5], local(2027, 1, 5, 18, 0)), '2027-02-05 18:00');
  assert.equal(next(31, local(2027, 2, 1)), '2027-02-28 18:00');
  assert.equal(next(['mon', 'Thursday'], local(2027, 1, 5)), '2027-01-07 18:00');
  assert.equal(next(undefined, local(2027, 12, 31, 19), '9:30'), '2028-01-01 09:30');
  assert.equal(next('2027-01-05', local(2027, 1, 1)), '2027-01-05 18:00');
  assert.equal(next('2027-01-05', local(2027, 1, 6)), null);
});

test('a wait that makes no sense is refused with the reason', () => {
  const why = (m) => { try { checkMissing(m, 'x'); return 'fine'; } catch (e) { return e.message; } };
  assert.equal(why({ for: '3d' }), 'fine');
  assert.equal(why({ by: '18:00', on: ['fri', 1] }), 'fine');
  assert.match(why({}), /either "for" .* or "by"/);
  assert.match(why({ for: '3d', by: '18:00' }), /either/);
  assert.match(why({ by: '6pm' }), /is a time such as/);
  assert.match(why({ by: '18:00', on: [32] }), /days of the month/);
  assert.match(why({ by: '18:00', on: ['someday'] }), /weekdays/);
  assert.match(why({ by: '18:00', on: '2027-13-45' }), /one date/);
  assert.match(why({ for: 'soon' }), /not a duration/);
  assert.throws(() => normalize({ id: 'x', source: { type: 'poll', url: 'http://x' }, missing: { for: '1h' }, batch: { window: '1m' } }), /can't be together/);
});

/** A wait on a source that asks on a timer, with a clock moved by hand. */
function wait(def, start, type = 'poll') {
  const w = { state: {}, health: [{ okAt: start, upAt: start, failingSince: null }], now: start };
  const open = () => { w.m = new Missing(def, w.state, [{ type }], w.now); };
  open();
  w.restart = (now) => { w.now = now; open(); };
  w.look = (now, waiting = false) => { w.now = now; return w.m.due(w.health, waiting, now); };
  w.ok = (t) => Object.assign(w.health[0], { okAt: t, lookedAt: t, failingSince: null });
  return w;
}

test('nothing is judged until the source has been asked after the deadline', () => {
  const start = local(2027, 1, 1);
  const due = local(2027, 1, 5, 18);
  const w = wait({ by: '18:00', on: [5], what: 'the rent' }, start);
  w.ok(due - 1000);
  assert.equal(w.look(due + 5000), null, 'last asked before the deadline');
  w.health[0].failingSince = due - 500;
  assert.equal(w.look(due + HOUR), null, 'the source is failing');
  w.ok(due + 2 * HOUR);
  assert.equal(w.look(due + 2 * HOUR, true), null, 'an event is still being judged');
  const late = w.look(due + 2 * HOUR);
  assert.match(late.data.title, /^the rent did not happen by 5 Jan 2027, 18:00$/);
  assert.equal(late.data.last, null);
  assert.equal(w.look(due + 3 * HOUR), null, 'told once');
  assert.equal(show(w.m.deadline), '2027-02-05 18:00');
});

test('one that came in time settles its deadline and no other', () => {
  const w = wait({ by: '18:00', on: [5] }, local(2027, 1, 1));
  w.m.happened('Rent received', null, local(2027, 1, 4));
  w.ok(local(2027, 1, 5, 19));
  assert.equal(w.look(local(2027, 1, 5, 19)), null);
  w.ok(local(2027, 2, 5, 19));
  assert.equal(w.look(local(2027, 2, 5, 19)).data.last.what, 'Rent received');
});

test('one found late, on the first look after the deadline, does not count for next month', () => {
  const w = wait({ by: '18:00', on: [5] }, local(2027, 1, 1));
  w.m.happened('Rent received', null, local(2027, 1, 6, 9)); // computer was off on the 5th
  w.ok(local(2027, 1, 6, 9));
  assert.equal(w.look(local(2027, 1, 6, 9)), null);
  w.ok(local(2027, 2, 5, 19));
  assert.ok(w.look(local(2027, 2, 5, 19)));
});

test('a week switched off gives one answer, not seven', () => {
  const w = wait({ by: '09:00' }, local(2027, 1, 1));
  w.restart(local(2027, 1, 8, 12));
  w.ok(local(2027, 1, 8, 12));
  assert.match(w.look(local(2027, 1, 8, 12)).data.title, /8 Jan 2027, 09:00/);
  assert.equal(w.look(local(2027, 1, 8, 13)), null);
});

test('"for" counts from the last one, and a restart does not start it again', () => {
  const start = local(2027, 1, 1);
  const w = wait({ for: '3d' }, start);
  w.m.happened('a reply', null, start + DAY);
  w.restart(start + 3.5 * DAY);
  w.ok(start + 3.5 * DAY);
  assert.equal(w.look(start + 3.5 * DAY), null);
  w.ok(start + 4 * DAY);
  assert.match(w.look(start + 4 * DAY).data.title, /has not happened for 3d/);
  w.ok(start + 9 * DAY);
  assert.equal(w.look(start + 9 * DAY), null, 'one silence, one wake-up');
  w.m.happened('another', null, start + 9 * DAY);
  w.ok(start + 12 * DAY);
  assert.ok(w.look(start + 12 * DAY), 'a new silence after a new one');
});

test('a stream is judged moments after it connects, and the answer says when nobody was listening', () => {
  const start = local(2027, 1, 1);
  const w = wait({ by: '18:00' }, start, 'websocket');
  const evening = local(2027, 1, 1, 18);
  for (let t = start; t < evening; t += 50_000) w.look(t);
  assert.equal(w.look(evening).data.notListening, undefined, 'it was there all day: no doubt, and no wait');

  // The computer sleeps from 22:00 to 19:00 the next day.
  for (let t = evening; t <= local(2027, 1, 1, 22); t += 50_000) w.look(t);
  const back = local(2027, 1, 2, 19);
  assert.equal(w.look(back), null, 'just woke up');
  const late = w.look(back + 60).data;
  assert.match(late.title, /did not happen by 2 Jan 2027, 18:00, but fourtheye was not listening from 1 Jan 2027, 2[12]:\d\d to 2 Jan 2027, 19:00, so check$/);
  assert.equal(late.notListening.length, 1);
  for (let t = back + 60; t < local(2027, 1, 3, 18); t += 50_000) w.look(t);
  const [hour] = w.look(local(2027, 1, 3, 18)).data.notListening;
  assert.equal(show(Date.parse(hour.from)), '2027-01-02 18:00', 'the next wait missed only its first hour');
  for (let t = local(2027, 1, 3, 18); t < local(2027, 1, 4, 18); t += 50_000) w.look(t);
  assert.equal(w.look(local(2027, 1, 4, 18)).data.notListening, undefined);
});

test('a break is forgotten when the server resends what was missed', () => {
  const start = local(2027, 1, 1);
  const w = wait({ for: '5h' }, start, 'mcp-events');
  w.look(start + 1000);
  w.restart(start + 4 * HOUR);
  w.m.up(0, w.health[0], false, start + 4 * HOUR);
  assert.equal(w.state.missing.breaks.length, 1);
  w.m.up(0, w.health[0], true, start + 4 * HOUR);
  w.health[0].upAt = start + 4 * HOUR;
  for (let t = start + 4 * HOUR; t < start + 5 * HOUR; t += 50_000) w.look(t);
  assert.equal(w.look(start + 5 * HOUR).data.notListening, undefined);
});

test('`grace` waits longer, for a service that retries its webhooks', () => {
  const start = local(2027, 1, 1);
  const w = wait({ for: '1h', grace: '10m' }, start, 'webhook');
  w.look(start);
  assert.equal(w.look(start + 2 * HOUR), null);
  for (let t = 50_000; t < 600_000; t += 50_000) assert.equal(w.look(start + 2 * HOUR + t), null);
  assert.ok(w.look(start + 2 * HOUR + 600_000).data.notListening);
});

test('no reply in time wakes the agent once, and a one-time wait then ends for good', async () => {
  const mail = fakeSource();
  const out = sink();
  const dir = tmp();
  const def = { id: 'dana', source: mail.source, when: { 'data.from': { contains: 'dana' } }, missing: { for: '300ms', once: true, what: 'a reply from Dana' }, do: out.action };
  const l = new Listener(normalize(def), { stateDir: dir, onAlert: () => {} }).start();
  mail.send({ key: '1', data: { from: 'bob@x.com', title: 'hi' } });
  await until(() => l.status === 'done');
  assert.equal(out.read().length, 1);
  assert.equal(out.read()[0].data.title, 'a reply from Dana has not happened for 300ms');
  const again = new Listener(normalize(def), { stateDir: dir, onAlert: () => {} }).start();
  assert.equal(again.status, 'done');
});

test('a reply in time ends the wait and nothing runs', async () => {
  const mail = fakeSource();
  const out = sink();
  const l = new Listener(normalize({ id: 'dana2', source: mail.source, when: { 'data.from': { contains: 'dana' } }, missing: { for: '400ms', once: true }, do: out.action }), { stateDir: tmp(), onAlert: () => {} }).start();
  mail.send({ key: '1', data: { from: 'dana@x.com', title: 'Re: quote' } });
  await until(() => l.status === 'done');
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(out.read(), []);
  assert.equal(l.state.recent.at(-1).outcome, 'came in time');
});

test('while the service is down there is no false alarm; it is judged when it is back', async (t) => {
  const page = { status: 500 };
  const server = createServer((_, res) => res.writeHead(page.status).end('{"payments":[]}'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const out = sink();
  const l = new Listener(normalize({ id: 'pay', source: { type: 'poll', url: `http://127.0.0.1:${server.address().port}`, every: '30ms', items: 'payments', key: 'id' }, missing: { for: '100ms' }, do: out.action }), { stateDir: tmp(), onAlert: () => {} }).start();
  t.after(() => l.stop());
  await until(() => l.health[0].failingSince);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(out.read(), []);
  page.status = 200;
  await until(() => out.read().length === 1);
});

test('a file still being copied at the deadline is not missing', async (t) => {
  const dir = tmp();
  const out = sink();
  const l = new Listener(normalize({ id: 'backup', source: { type: 'folder', path: dir, every: '400ms' }, missing: { for: '400ms', once: true }, do: out.action }), { stateDir: tmp(), onAlert: () => {} }).start();
  t.after(() => l.stop());
  await until(() => l.health[0].okAt);
  for (let i = 0; i < 40; i++) { appendFileSync(path.join(dir, 'backup.tar'), 'x'); await new Promise((r) => setTimeout(r, 20)); }
  await until(() => l.status === 'done');
  assert.deepEqual(out.read(), []);
});

test('the rent that comes late does not count for next month', () => {
  const w = wait({ by: '18:00', on: [5] }, local(2027, 1, 1));
  w.ok(local(2027, 1, 5, 19));
  assert.ok(w.look(local(2027, 1, 5, 19)));
  assert.equal(w.m.happened('Rent received', null, local(2027, 1, 8)), 'came late');
  w.ok(local(2027, 2, 5, 19));
  assert.equal(w.look(local(2027, 2, 5, 19)).data.last.what, 'Rent received');
});

test('a missed night does not make the next backup, on time, count as late', () => {
  const w = wait({ by: '09:00' }, local(2027, 1, 1));
  w.ok(local(2027, 1, 1, 9, 1));
  assert.ok(w.look(local(2027, 1, 1, 9, 1)));
  assert.equal(w.m.happened('backup', null, local(2027, 1, 2, 8, 50)), 'came in time');
  w.ok(local(2027, 1, 2, 9, 1));
  assert.equal(w.look(local(2027, 1, 2, 9, 1)), null);
});

test('after days off, one that came for the first deadline does not hide that the last was missed', () => {
  const w = wait({ by: '09:00' }, local(2027, 1, 1));
  w.restart(local(2027, 1, 5, 12));
  w.m.happened('backup', local(2027, 1, 1, 8), local(2027, 1, 5, 12));
  w.ok(local(2027, 1, 5, 12));
  assert.match(w.look(local(2027, 1, 5, 12)).data.title, /5 Jan 2027, 09:00/);
});

test('how far back a match counts', () => {
  const now = local(2027, 1, 3, 12);
  const back = (def) => show(new Missing(def, {}, [{ type: 'poll' }], now).lookBack);
  assert.equal(back({ by: '18:00', on: [5] }), '2026-12-05 18:00');
  assert.equal(back({ by: '18:00', on: '2027-01-05' }), undefined);
  assert.equal(back({ by: '18:00', on: '2027-01-05', since: '2d' }), '2027-01-01 12:00');
  assert.equal(back({ for: '3d' }), '2026-12-31 12:00');
  assert.equal(back({ for: '3d', once: true }), undefined);
  assert.equal(back({ by: '18:00', since: 'now' }), undefined);
  assert.equal(show(lastDeadline({ by: '18:00', on: [31] }, local(2027, 3, 5))), '2027-02-28 18:00');
});

test('when a thing happened is read from the fields services use, never the future', () => {
  const now = Date.parse('2027-01-03T12:00:00Z');
  const t = (data, path) => { const v = timeOf({ data }, path, now); return v && new Date(v).toISOString().slice(0, 16); };
  assert.equal(t({ created_at: '2027-01-02T10:00:00Z', updated_at: '2027-01-03T10:00:00Z' }), '2027-01-02T10:00');
  assert.equal(t({ created: 1798884000 }), '2027-01-02T10:00');
  assert.equal(t({ date: new Date('2027-01-01T00:00:00Z') }), '2027-01-01T00:00');
  assert.equal(t({ fields: { paid: '2027-01-01T00:00:00Z' } }, 'data.fields.paid'), '2027-01-01T00:00');
  assert.equal(t({ date: '2030-01-01' }), null);
  assert.equal(t({ title: 'no time' }), null);
});

/** A service with a list, and a listener that waits on it. */
async function service(t, items, def, source = {}) {
  const s = { items, status: 200, headers: {}, asks: [], body: () => JSON.stringify({ list: s.items }) };
  const server = createServer((_, res) => { s.asks.push(Date.now()); res.writeHead(s.status, s.headers).end(s.body()); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = sink();
  const dir = tmp();
  s.url = `http://127.0.0.1:${server.address().port}`;
  s.start = (more = {}) => {
    s.l = new Listener(normalize({ id: 'svc', source: { type: 'poll', url: s.url, every: '30ms', items: 'list', key: 'id', hostGap: '0ms', ...source, ...more }, ...def, do: out.action }), { stateDir: dir, onAlert: () => {} }).start();
    return s.l;
  };
  s.read = out.read;
  t.after(async () => { await s.l?.stop(); server.closeAllConnections(); server.close(); });
  s.start();
  return s;
}
const ago = (n) => new Date(Date.now() - n).toISOString();
const rest = (n) => new Promise((r) => setTimeout(r, n));

test('a payment from before the listener was added counts, and nothing acts on it', async (t) => {
  const s = await service(t, [{ id: 1, title: 'Rent', created_at: ago(HOUR) }, { id: 2, title: 'Gym', created_at: ago(60_000) }], { when: { 'data.title': { eq: 'Rent' } }, missing: { by: '23:59', since: '1d', once: true } });
  await until(() => s.l.status === 'done');
  assert.deepEqual(s.read(), []);
  assert.deepEqual([s.l.state.recent.at(-1).what, s.l.state.recent.at(-1).outcome], ['Rent', 'had already happened']);
});

test('a backup that stopped before the listener was added is noticed at once', async (t) => {
  const s = await service(t, [{ id: 1, title: 'backup', created_at: ago(5 * DAY) }], { missing: { for: '3d' } });
  await until(() => s.read().length === 1);
  assert.equal(s.read()[0].data.last.what, 'backup');
});

test('an old email from someone does not count as the reply being waited for', async (t) => {
  const s = await service(t, [{ id: 1, title: 'Re: last week', created_at: ago(HOUR) }], { missing: { for: '300ms', once: true } });
  await until(() => s.l.status === 'done');
  assert.equal(s.read().length, 1);
});

test('a slow source is asked again as soon as the deadline passes', async (t) => {
  const s = await service(t, [], { missing: { for: '400ms' } }, { every: '10m' });
  const start = Date.now();
  await until(() => s.read().length === 1, 3000);
  assert.equal(s.asks.length, 2);
  assert.ok(Date.now() - start < 2000);
});

test('a wrong path in the answer is an error, not something that never came', async (t) => {
  const s = await service(t, [], { missing: { for: '50ms' } }, { items: 'nope' });
  await until(() => s.l.health[0].failingSince);
  await rest(200);
  assert.match(s.l.health[0].lastError, /"nope" is not in the answer, which has: list/);
  assert.deepEqual(s.read(), []);
});

test('a source is asked every `every`, quiet or not, and left alone when it says so', async (t) => {
  const s = await service(t, [], {}, { every: '40ms' });
  await until(() => s.asks.length >= 12, 1500);
  Object.assign(s, { status: 429, headers: { 'retry-after': '60' } });
  await until(() => s.l.health[0].failingSince);
  const n = s.asks.length;
  await rest(300);
  assert.equal(s.asks.length, n);
});

test('what was there first never acts: not after a restart before the first answer, nor when the listener is pointed elsewhere', async (t) => {
  const s = await service(t, [{ id: 1 }], {}, {});
  await s.l.stop();
  s.status = 500;
  const other = { url: `${s.url}/other` };
  s.items = [{ id: 7 }, { id: 8 }];
  s.start(other);
  await until(() => s.l.health[0].failingSince);
  await s.l.stop();
  s.status = 200;
  s.start(other);
  await until(() => s.l.health[0].okAt);
  s.items = [{ id: 7 }, { id: 8 }, { id: 9 }];
  await until(() => s.read().length >= 1);
  await rest(100);
  assert.deepEqual(s.read().map((e) => e.data.id), [9]);
});

for (const mode of ['poll', 'push']) {
  test(`mcp-events ${mode}: asked again at the deadline, what came while away counts, and silence is told without doubt`, async (t) => {
    const server = eventsServer();
    const http = await server.startHttp();
    t.after(() => http.close());
    const out = sink();
    const dir = tmp();
    const start = (missing) => new Listener(normalize({ id: `mcp-${mode}`, source: { type: 'mcp-events', url: http.url, event: 'order.created', mode, minPoll: 60_000 }, when: { 'data.data.order': { exists: true } }, missing, do: out.action }), { stateDir: dir, onAlert: () => {} }).start();
    const missing = { for: '1500ms' };
    let l = start(missing);
    await until(() => l.health[0].lookedAt);
    server.emit({ order: 1 });
    if (mode === 'push') await until(() => l.state.missing.last);
    await until(() => l.state.missing.last, 4000); // in poll mode only the look at the deadline can find it
    assert.deepEqual(out.read(), []);
    await l.stop();
    server.emit({ order: 2 });
    l = start(missing);
    t.after(() => l.stop());
    await until(() => l.state.missing.last.what && l.state.recent.filter((r) => r.outcome === 'came in time').length === 2, 4000);
    await until(() => out.read().length === 1, 5000);
    assert.equal(out.read()[0].data.notListening, undefined);
  });
}
