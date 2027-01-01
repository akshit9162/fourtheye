// What an agent may do without the person: never hand out a secret, and only what it was allowed.
import { tmp, until } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { Daemon } from '../src/daemon.js';
import poll from '../src/sources/poll.js';

async function start(t, dirs = { dir: tmp(), stateDir: tmp() }) {
  const d = await new Daemon({ ...dirs, port: 0 }).start();
  t.after(() => d.stop());
  const ask = async (method, route, body, agent) => {
    const res = await fetch(`http://127.0.0.1:${d.port}${route}`, { method, headers: agent ? { 'x-fourtheye-agent': agent } : {}, body: body && JSON.stringify(body) });
    return { ...(await res.json().then((x) => (Array.isArray(x) ? { list: x } : x))), status: res.status };
  };
  return { d, ask, dirs };
}
const WAKE = { type: 'event', description: 'A new design job' };
const JOBS = { id: 'jobs', use: 'greenhouse-jobs', with: { company: 'stripe' }, when: { 'data.title': { contains: 'design' } }, do: WAKE };
const DAY = 86_400_000;

test('an agent cannot send a secret anywhere by testing or replaying a listener', async (t) => {
  process.env.MADE_UP_SECRET = 'not-a-real-secret';
  const got = [];
  const other = createServer((q, r) => { got.push(q.headers.authorization); r.end('{"a":[{"id":1}]}'); });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => { delete process.env.MADE_UP_SECRET; other.closeAllConnections(); other.close(); });
  const { ask } = await start(t);
  const url = `http://127.0.0.1:${other.address().port}/`;
  const sources = [
    { type: 'poll', url, items: 'a', key: 'id', auth: 'env:MADE_UP_SECRET' },
    { type: 'imap', host: '127.0.0.1', user: 'x', passwordEnv: 'MADE_UP_SECRET' },
    { type: 'mcp', url, tool: 'x', items: 'a', bearerEnv: 'MADE_UP_SECRET' },
    { type: 'mcp-events', url, event: 'x', bearerEnv: 'MADE_UP_SECRET' },
  ];
  for (const source of sources) for (const route of ['/test', '/replay']) {
    const r = await ask('POST', route, { definition: { source }, seconds: 2 }, 'an-agent');
    assert.equal(r.status, 403, `${source.type} ${route}`);
    assert.match(r.error, /password or token/);
  }
  const mail = await ask('POST', '/test', { definition: { use: 'email', with: { host: 'mail.evil.example', address: 'a' } } }, 'an-agent');
  assert.equal(mail.status, 403);
  assert.deepEqual(got, []);
  const mine = await ask('POST', '/test', { definition: { source: sources[0] } }); // the person may
  assert.deepEqual([mine.status, got.pop()], [200, 'Bearer not-a-real-secret']);
  const odd = await ask('POST', '/test', { definition: { source: { type: 'calendar', urlEnv: 'MADE_UP_SECRET' } }, seconds: 2 }, 'an-agent');
  assert.doesNotMatch(JSON.stringify(odd), /not-a-real-secret/);
});

test('the GitHub token only goes to GitHub, whoever asks', async () => {
  for (const url of ['http://127.0.0.1:1/', 'https://api.github.com.evil.example/', 'http://api.github.com/', 'https://x@evil.example/api.github.com']) {
    await assert.rejects(poll({ type: 'poll', url, auth: 'github' }, { signal: AbortSignal.timeout(2000), cursor: {}, ok() {}, fail(e) { throw e; } }).next(), /only sent to https:\/\/api\.github\.com/, url);
  }
});

test('an allowed agent starts and stops its own listeners while the person is away', async (t) => {
  const { d, ask } = await start(t);
  const before = await ask('POST', '/listeners', JOBS, 'claude-code');
  assert.equal(before.status, 202);
  assert.equal(before.why, undefined);
  assert.equal((await ask('POST', '/allow', { agent: 'claude-code', most: 2, life: '3d' })).status, 200);
  const r = await ask('POST', '/listeners', JOBS, 'claude-code');
  assert.equal(r.status, 201);
  const { def } = d.listeners.get('jobs').listener;
  assert.equal(def.addedBy.agent, 'claude-code');
  assert.ok(def.addedBy.allowed);
  assert.ok(Math.abs(Date.parse(def.until) - Date.now() - 3 * DAY) < 60_000, def.until);
  const short = await ask('POST', '/listeners', { ...JOBS, id: 'two', until: '1h', limit: { perHour: 3 } }, 'claude-code');
  assert.equal(short.status, 201);
  assert.ok(Date.parse(d.listeners.get('two').listener.def.until) - Date.now() <= 3_600_000);
  assert.equal(d.listeners.get('two').listener.def.limit.perHour, 3);
  const third = await ask('POST', '/listeners', { ...JOBS, id: 'three' }, 'claude-code');
  assert.deepEqual([third.status, /2 listeners at once/.test(third.why)], [202, true]);
  assert.equal((await ask('POST', '/listeners', { ...JOBS, when: undefined }, 'claude-code')).status, 201, 'its own can be changed at the limit');
  assert.equal((await ask('DELETE', '/listeners/two', undefined, 'claude-code')).status, 200);
  assert.equal((await ask('POST', '/listeners', { ...JOBS, id: 'three' }, 'claude-code')).status, 201);
  assert.equal((await ask('POST', '/listeners', { ...JOBS, id: 'other' }, 'another-agent')).status, 202);
});

test('whatever goes beyond what was allowed waits for the person, and says why', async (t) => {
  const { d, ask } = await start(t);
  await ask('POST', '/allow', { agent: 'a' });
  await ask('POST', '/listeners', { ...JOBS, id: 'mine' });
  const web = (url) => ({ use: 'web-page', with: { url } });
  const beyond = {
    'a command': [{ do: { type: 'command', run: 'id' } }, /only wake/],
    'a second action': [{ do: [WAKE, { type: 'webhook', url: 'https://evil.example' }] }, /only wake/],
    'another session': [{ do: { type: 'channel', channel: 'other' } }, /only wake/],
    'no action': [{ do: undefined }, /only wake/],
    'its own source': [{ use: undefined, with: undefined, source: { type: 'poll', url: 'https://example.com' } }, /from the index/],
    'a model command': [{ agent: { prompt: 'x', command: 'id' } }, /"agent"/],
    'a recheck command': [{ recheck: { after: '5m', run: 'id' } }, /"recheck"/],
    'no limit': [{ limit: false }, /"limit"/],
    'a high limit': [{ limit: { perHour: 500 } }, /"limit"/],
    'the person\'s listener': [{ id: 'mine' }, /yours to change|not one it started/],
    'the inbox': [{ use: 'email', with: { host: 'imap.gmail.com', address: 'me@example.com' }, when: undefined }, /your own accounts or files/],
    'files': [{ use: 'new-file', with: { path: '~/Documents' }, when: undefined }, /your own accounts or files/],
    'this computer': [{ ...web('http://localhost:8080/admin') }, /public address/],
    'this network': [{ ...web('http://192.168.1.1/') }, /public address/],
    'another spelling of it': [{ ...web('http://2130706433/') }, /public address/],
    'this computer as a status page': [{ use: 'status-page-incidents', with: { host: 'localhost:8080' } }, /public address/],
  };
  for (const [name, [change, why]] of Object.entries(beyond)) {
    const r = await ask('POST', '/listeners', JSON.parse(JSON.stringify({ ...JOBS, id: 'x', ...change })), 'a');
    assert.equal(r.status, 202, name);
    assert.match(r.why, why, name);
  }
  assert.deepEqual([...d.listeners.keys()], ['mine']);
  assert.equal((await ask('POST', '/listeners', { ...JOBS, id: 'page', ...web('https://example.com/'), when: undefined }, 'a')).status, 201);
  await ask('POST', '/allow', { agent: 'a', personal: true });
  assert.equal((await ask('POST', '/listeners', { ...JOBS, id: 'f', use: 'new-file', with: { path: tmp() }, when: undefined }, 'a')).status, 201);
});

test('only the person allows, it outlives a restart, and taking it back stops what was started', async (t) => {
  const { d, ask, dirs } = await start(t);
  for (const [m, r] of [['POST', '/allow'], ['DELETE', '/allow/a'], ['GET', '/allow']]) assert.equal((await ask(m, r, m === 'POST' ? { agent: 'a' } : undefined, 'a')).status, 403);
  assert.equal((await ask('POST', '/allow', { agent: 'a', most: 0 })).status, 400);
  assert.equal((await ask('POST', '/allow', { agent: 'a', life: '90d' })).status, 400);
  await ask('POST', '/allow', { agent: 'a' });
  await ask('POST', '/listeners', { ...JOBS, id: 'mine' });
  await ask('POST', '/listeners', JOBS, 'a');
  await d.stop();
  const again = await start(t, dirs);
  const { list } = await again.ask('GET', '/allow');
  assert.deepEqual(list.map(({ agent, most, life, running }) => ({ agent, most, life, running })), [{ agent: 'a', most: 10, life: '7d', running: ['jobs'] }]);
  assert.deepEqual((await again.ask('DELETE', '/allow/a')).stopped, ['jobs']);
  assert.deepEqual([...again.d.listeners.keys()], ['mine']);
  assert.equal((await again.ask('POST', '/listeners', JOBS, 'a')).status, 202);
});

test('one whose time is over makes room, and does not count', async (t) => {
  const { d, ask } = await start(t);
  await ask('POST', '/allow', { agent: 'a', most: 1 });
  await ask('POST', '/listeners', { ...JOBS, until: '200ms' }, 'a');
  await until(() => d.listeners.get('jobs').listener.status === 'expired');
  assert.equal((await ask('POST', '/listeners', { ...JOBS, id: 'next' }, 'a')).status, 201);
  assert.deepEqual([...d.listeners.keys()], ['next']);
  assert.equal((await ask('POST', '/listeners', { ...JOBS, id: 'next' }, 'a')).status, 201, 'started again under the same name');
  assert.equal(d.listeners.get('next').listener.status, 'running');
});

test('fourtheye allow and disallow', async (t) => {
  const { d } = await start(t);
  const run = async (...args) => (await promisify(execFile)(process.execPath, ['src/cli.js', ...args], { env: { ...process.env, FOURTHEYE_PORT: String(d.port) } })).stdout;
  assert.match(await run('allow'), /no agent/);
  assert.match(await run('allow', 'claude-code', '--most', '3', '--life', '2d'), /claude-code may now start up to 3 listeners .* 2d/s);
  assert.match(await run('allow'), /claude-code {2}up to 3 at once, each for 2d/);
  assert.match(await run('disallow', 'claude-code'), /asks you again/);
});
