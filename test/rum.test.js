import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { cleanBeacon, fingerprint, windowOf } from '../src/rum.js';
import { handle } from '../rum/collector/worker.js';

test('cleanBeacon keeps known kinds and poor vitals only, and strips query strings', () => {
  const b = cleanBeacon({ site: 'shop', page: '/cart?token=secret#x', events: [
    { kind: 'error', message: 'x is undefined', source: 'app.js:10' },
    { kind: 'vital', name: 'lcp', value: 1200 },          // good: dropped
    { kind: 'vital', name: 'lcp', value: 6100 },
    { kind: 'keystroke', value: 'password' },            // unknown: dropped
    { kind: 'dead_click', target: 'Stop <button>' },
  ] });
  assert.deepEqual(b.events.map((e) => e.kind), ['error', 'vital', 'dead_click']);
  assert.equal(b.events[0].page, '/cart');
  assert.equal(cleanBeacon({ site: '', events: [] }), null);
});

test('fingerprint: the same error with different numbers or lines is one bug', () => {
  const e = (message, source) => ({ kind: 'error', page: '/', message, source });
  assert.equal(fingerprint('s', e('item 12 missing', 'app.js:10:4')), fingerprint('s', e('item 99 missing', 'app.js:88:1')));
  assert.notEqual(fingerprint('s', e('a', 'app.js:1')), fingerprint('s', e('b', 'app.js:1')));
  assert.equal(windowOf(16 * 60_000), 15 * 60_000);
});

// D1's prepare().bind().run()/all() over Node's built-in SQLite, so the collector's real SQL runs.
function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../rum/collector/schema.sql', import.meta.url), 'utf8'));
  return { prepare: (sql) => ({ bind: (...args) => ({ run: async () => db.prepare(sql).run(...args), all: async () => ({ results: db.prepare(sql).all(...args) }) }) }) };
}

test('collector: beacons group per bug per 15 minutes, and only groups seen min times are served', async () => {
  const env = { DB: d1(), RUM_TOKEN: 't', SITES: 'shop' };
  const beacon = (events, site = 'shop') => new Request('https://c/b', { method: 'POST', body: JSON.stringify({ site, page: '/', events }) });
  const dead = { kind: 'dead_click', target: 'Stop <button>' };
  const t0 = Date.UTC(2026, 11, 19, 10, 1);
  for (let i = 0; i < 3; i++) assert.equal((await handle(beacon([dead]), env, t0 + i * 1000)).status, 204);
  await handle(beacon([{ kind: 'error', message: 'once', source: 'a.js:1' }]), env, t0);
  await handle(beacon([dead], 'evil'), env, t0);                                     // not an allowed site
  await handle(beacon([dead]), env, t0 + 20 * 60_000);                               // next window
  assert.equal((await handle(new Request('https://c/events'), env, t0)).status, 401);
  const res = await handle(new Request('https://c/events?min=3', { headers: { authorization: 'Bearer t' } }), env, t0 + 21 * 60_000);
  const { events } = await res.json();
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].kind, events[0].count, events[0].sample.target], ['dead_click', 3, 'Stop <button>']);
  assert.match(events[0].id, /^shop\|dead_click\|\/\|Stop <button>@\d+$/);
});

const PW = process.env.FOURTHEYE_PLAYWRIGHT;
test('rum.js in a real browser: a dead button clicked fast reports rage and dead clicks; a working one does not', { skip: !PW && 'set FOURTHEYE_PLAYWRIGHT to a playwright index.mjs' }, async () => {
  const { chromium } = await import(PW);
  const snippet = readFileSync(new URL('../rum/rum.js', import.meta.url), 'utf8');
  const beacons = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { beacons.push(JSON.parse(b)); res.writeHead(204, { 'access-control-allow-origin': '*' }).end(); });
      return;
    }
    if (req.url === '/rum.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(snippet);
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><script src="/rum.js" data-site="t" data-to="/b"></script>
      <button id="stop">Stop</button><button id="go" onclick="this.textContent='Going'">Go</button><p id="out"></p>`);
  }).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(base);
    for (let i = 0; i < 3; i++) await page.click('#stop');
    await page.waitForTimeout(1300);
    await page.click('#go');
    await page.waitForTimeout(1300);
    await page.goto('about:blank');                       // pagehide sends the beacon
    await new Promise((r) => setTimeout(r, 500));
    const events = beacons.flatMap((b) => b.events);
    assert.ok(events.some((e) => e.kind === 'rage_click' && e.target === 'Stop <button>'), JSON.stringify(events));
    assert.ok(events.some((e) => e.kind === 'dead_click' && e.target === 'Stop <button>'));
    assert.ok(!events.some((e) => e.kind === 'dead_click' && e.target.startsWith('Go')), 'a click that changed the page is not dead');
  } finally {
    await browser.close();
    server.close();
  }
});

test('poll auth "env:NAME" sends the token from the environment and refuses to run without it', async () => {
  const { default: poll } = await import('../src/sources/poll.js');
  let seen;
  const server = createServer((req, res) => { seen = req.headers.authorization; res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ events: [{ id: 'a', count: 3 }] })); }).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/events`;
  const run = async () => {
    const ac = new AbortController();
    const gen = poll({ type: 'poll', url, items: 'events', key: 'id', auth: 'env:RUM_TEST_TOKEN', every: '1h' }, { signal: ac.signal, cursor: {}, ok() {}, fail() {}, log() {} });
    try { return (await gen.next()).value; } finally { ac.abort(); await gen.return(); }
  };
  try {
    process.env.RUM_TEST_TOKEN = 'sekret';
    const ev = await run();
    assert.equal(seen, 'Bearer sekret');
    assert.equal(ev.key, 'a');
    delete process.env.RUM_TEST_TOKEN;
    await assert.rejects(run(), /RUM_TEST_TOKEN is not set/);
  } finally {
    server.close();
  }
});
