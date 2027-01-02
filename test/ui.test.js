// The local page: who may open it, what its key can do, and what it is told.
import { fakeSource, tmp, until } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { Daemon } from '../src/daemon.js';
import { Listener, normalize } from '../src/listener.js';
import { worthALook } from '../src/overview.js';

const TOKEN = 'the-token';
const HOOK = { source: { type: 'webhook' }, when: { 'data.status': 'down' }, do: { type: 'log' } };

async function start(t) {
  const dir = tmp();
  const d = await new Daemon({ dir, port: 0, stateDir: tmp(), token: TOKEN }).start();
  t.after(() => d.stop());
  const at = `http://127.0.0.1:${d.port}`;
  const ask = async (method, route, { key = TOKEN, body, headers } = {}) => {
    const res = await fetch(at + route, { method, headers: { ...(key && { authorization: `Bearer ${key}` }), ...headers }, body: body && JSON.stringify(body) });
    return { code: res.status, json: await res.json().catch(() => null), headers: res.headers };
  };
  const key = async () => (await ask('POST', '/ui/key', { key: null, body: { code: (await ask('POST', '/ui/code')).json.code } })).json.key;
  return { d, dir, at, ask, key };
}

test('the page itself holds nothing, and runs only its own script', async (t) => {
  const { at } = await start(t);
  const res = await fetch(`${at}/ui`);
  const html = await res.text();
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe/);
  assert.doesNotMatch(html, /<script(?! type="module" src=)|\son\w+=|style=/);
  for (const f of ['app.js', 'style.css', 'logo.svg']) assert.equal((await fetch(`${at}/ui/${f}`)).status, 200, f);
  assert.equal((await fetch(`${at}/ui/..%2fcli.js`)).status, 404);
  const rebound = await new Promise((r) => request(`${at}/ui`, { headers: { host: 'evil.example' } }, (x) => { x.resume(); r(x.statusCode); }).end());
  assert.equal(rebound, 404);
});

test('a code opens it once, and only the person can ask for one', async (t) => {
  const { ask } = await start(t);
  assert.equal((await ask('POST', '/ui/code', { key: null })).code, 401);
  assert.equal((await ask('POST', '/ui/code', { headers: { 'x-fourtheye-agent': 'a' } })).code, 403);
  const { code } = (await ask('POST', '/ui/code')).json;
  assert.equal((await ask('POST', '/ui/key', { key: null, body: { code }, headers: { origin: 'https://evil.example' } })).code, 403);
  const { key } = (await ask('POST', '/ui/key', { key: null, body: { code } })).json;
  assert.equal((await ask('GET', '/overview', { key })).code, 200);
  assert.equal((await ask('POST', '/ui/key', { key: null, body: { code } })).code, 401, 'a second time');
  assert.equal((await ask('POST', '/ui/key', { key: null, body: { code: 'x' } })).code, 401);
});

test('its key can look, decide, pause and stop, and nothing else', async (t) => {
  const { d, ask, key } = await start(t);
  const k = await key();
  await ask('POST', '/listeners', { body: { ...HOOK, id: 'a' } });
  for (const [m, r, body] of [['POST', '/listeners', { ...HOOK, id: 'b' }], ['POST', '/test', { definition: HOOK }], ['POST', '/replay', { id: 'a' }], ['POST', '/allow', { agent: 'x' }], ['POST', '/mcp', {}], ['GET', '/events'], ['POST', '/ui/code']]) {
    assert.equal((await ask(m, r, { key: k, body })).code, 403, `${m} ${r}`);
  }
  assert.equal((await ask('POST', '/listeners/a/pause', { key: k, headers: { origin: 'http://127.0.0.1:1' } })).code, 403, 'from another page on this computer');
  assert.equal((await ask('POST', '/listeners/a/pause', { key: k })).json.status, 'paused');
  assert.equal((await ask('POST', '/listeners/a/resume', { key: k })).json.status, 'running');
  assert.equal((await ask('GET', '/listeners/a/recent', { key: k })).code, 200);
  assert.equal((await ask('DELETE', '/listeners/a', { key: k })).code, 200);
  assert.equal(d.listeners.size, 0);
});

test('a listener that is removed leaves its file where it can be found again', async (t) => {
  const { d, dir, ask } = await start(t);
  writeFileSync(path.join(dir, 'by-hand.mjs'), 'export default { id: "a", source: { type: "webhook" }, do: { type: "log" } };');
  await d.sync();
  const { json } = await ask('DELETE', '/listeners/a');
  assert.equal(existsSync(path.join(dir, 'by-hand.mjs')), false);
  assert.ok(existsSync(json.kept));
  await ask('POST', '/listeners', { body: { ...HOOK, id: 'by-hand' } });
  await ask('DELETE', '/listeners/by-hand');
  assert.equal(readdirSync(path.dirname(json.kept)).length, 2);
});

test('what you paused stays paused for an agent, keeps what comes, and survives a restart', async (t) => {
  const f = fakeSource();
  const dir = tmp();
  const def = normalize({ id: 'p', source: f.source, do: { type: 'log' } });
  const first = new Listener(def, { stateDir: dir, onAlert() {} }).start();
  first.pause();
  f.send({ key: '1', data: { title: 'one' } });
  await until(() => first.state.held?.count === 1);
  await first.stop();
  const second = new Listener(def, { stateDir: dir, onAlert() {} }).start();
  t.after(() => second.stop());
  assert.equal(second.describe().status, 'paused');
  second.resume();
  await until(() => second.state.recent.at(-1).outcome === 'acted');

  const { ask } = await start(t);
  await ask('POST', '/listeners', { body: { ...HOOK, id: 'a' } });
  await ask('POST', '/listeners/a/pause');
  const agent = { headers: { 'x-fourtheye-agent': 'x' } };
  assert.equal((await ask('POST', '/listeners/a/resume', agent)).code, 403);
  assert.equal((await ask('POST', '/listeners/a/resume')).json.status, 'running');
});

test('the overview says what runs, who started it, how often it woke, and what waits', async (t) => {
  const { d, ask, key } = await start(t);
  await ask('POST', '/allow', { body: { agent: 'claude-code' } });
  await ask('POST', '/listeners', { body: { ...HOOK, id: 'mine', do: [{ type: 'log' }, { type: 'command', run: 'true', approve: true }] } });
  await ask('POST', '/listeners', { body: { ...HOOK, id: 'asked' }, headers: { 'x-fourtheye-agent': 'codex' } });
  await ask('POST', '/listeners', { body: { id: 'own', use: 'greenhouse-jobs', with: { company: 'x' }, do: { type: 'event' } }, headers: { 'x-fourtheye-agent': 'claude-code' } });
  await fetch(`http://127.0.0.1:${d.port}/hooks/mine`, { method: 'POST', body: '{"status":"down","title":"db is down"}' });
  await until(() => d.listeners.get('mine').listener.state.pending.length);
  const { json } = await ask('GET', '/overview', { key: await key() });
  const mine = json.listeners.find((l) => l.id === 'mine');
  assert.deepEqual(mine.week, [0, 0, 0, 0, 0, 0, 1]);
  assert.equal(mine.last.what, 'db is down');
  assert.equal(mine.startedBy, null);
  const own = json.listeners.find((l) => l.id === 'own');
  assert.deepEqual([own.startedBy, own.allowed, Boolean(own.until)], ['claude-code', true, true]);
  assert.deepEqual(json.waiting.map((w) => w.kind).sort(), ['action', 'listener']);
  assert.match(json.waiting.find((w) => w.kind === 'listener').words, /Listens to: webhook/);
  assert.equal(json.agents[0].agent, 'claude-code');
});

test('it points at what may not be needed, and says only what it knows', () => {
  const now = Date.now();
  const day = 86_400_000;
  const l = (more) => ({ status: 'running', createdAt: now - 30 * day, lastMatchAt: now - day, sources: [{}], recent: [], ...more });
  assert.equal(worthALook(l(), now), null);
  assert.match(worthALook(l({ lastMatchAt: now - 20 * day }), now), /Nothing matched for 20 days.*rare/);
  assert.match(worthALook(l({ lastMatchAt: null }), now), /Nothing has matched since you added it 30 days ago/);
  assert.equal(worthALook(l({ lastMatchAt: null, createdAt: now - 3 * day }), now), null);
  assert.equal(worthALook(l({ lastMatchAt: null, acts: new Date(now).toISOString() }), now), null);
  assert.match(worthALook(l({ status: 'expired' }), now), /over/);
  assert.match(worthALook(l({ status: 'paused', paused: { at: new Date(now - 5 * day).toISOString() } }), now), /Paused for 5 days/);
  assert.match(worthALook(l({ sources: [{ name: 'Gmail', failingSince: new Date(now - 2 * day).toISOString() }] }), now), /Gmail.*2 days/);
  assert.match(worthALook(l({ recent: Array(3).fill({ outcome: 'action failed: command (x)' }) }), now), /last 3 wakes failed/);
});

test('fourtheye open gives an address that works once, and fourtheye pause', async (t) => {
  const { d, ask } = await start(t);
  await ask('POST', '/listeners', { body: { ...HOOK, id: 'a' } });
  const bin = tmp();
  for (const n of ['open', 'xdg-open']) writeFileSync(path.join(bin, n), `#!/bin/sh\necho "$1" > '${bin}/opened'\n`, { mode: 0o755 });
  const run = (...args) => promisify(execFile)(process.execPath, ['src/cli.js', ...args], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, FOURTHEYE_PORT: String(d.port), FOURTHEYE_TOKEN: TOKEN } });
  const { stdout } = await run('open');
  const url = /http:\/\/127\.0\.0\.1:\d+\/ui#\w+/.exec(stdout)[0];
  assert.doesNotMatch(stdout, new RegExp(TOKEN));
  assert.ok(existsSync(path.join(bin, 'opened')));
  assert.equal((await ask('POST', '/ui/key', { key: null, body: { code: url.split('#')[1] } })).code, 200);
  assert.match((await run('pause', 'a')).stdout, /a: paused/);
});
