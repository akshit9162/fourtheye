// The person says which wakes were worth it, and a changed rule is held against that.
import { sink, tmp, until } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Daemon } from '../src/daemon.js';
import { normalize } from '../src/listener.js';
import { worthALook } from '../src/overview.js';
import { Marks } from '../src/marks.js';

const TOKEN = 'the-token';
const DEF = { id: 'jobs', source: { type: 'webhook' }, when: { 'data.title': { contains: 'design' } } };

async function start(t, more = {}) {
  const out = sink();
  const keep = tmp();
  const d = await new Daemon({ dir: tmp(), port: 0, stateDir: keep, token: TOKEN }).start();
  t.after(() => d.stop());
  const ask = async (method, route, body, headers) => {
    const res = await fetch(`http://127.0.0.1:${d.port}${route}`, { method, headers: { authorization: `Bearer ${TOKEN}`, ...headers }, body: body && JSON.stringify(body) });
    return { code: res.status, json: await res.json().catch(() => null) };
  };
  const def = { ...DEF, do: out.action, ...more };
  await d.add(def);
  const wake = async (title) => {
    const n = out.read().length;
    await fetch(`http://127.0.0.1:${d.port}/hooks/jobs`, { method: 'POST', body: JSON.stringify({ title }) });
    await until(() => out.read().length > n);
    await until(async () => (await ask('GET', '/listeners/jobs/recent')).json.find((e) => e.what === title)?.outcome === 'acted');
    return (await ask('GET', '/listeners/jobs/recent')).json.find((e) => e.what === title).wake;
  };
  const mark = (w, useful, headers) => ask('POST', '/listeners/jobs/marks', { wake: w, useful }, headers);
  return { d, keep, def, ask, wake, mark };
}

test('a wake is marked, changed and unmarked, and everyone can see it', async (t) => {
  const { ask, wake, mark } = await start(t);
  const w = await wake('Designer');
  const shown = async () => (await ask('GET', '/listeners/jobs/recent')).json.find((e) => e.wake === w).useful;
  assert.equal(await shown(), undefined);
  assert.deepEqual((await mark(w, true)).json, { listener: 'jobs', useful: 1, notUseful: 0 });
  assert.equal(await shown(), true);
  assert.deepEqual((await mark(w, false)).json, { listener: 'jobs', useful: 0, notUseful: 1 });
  assert.equal(await shown(), false);
  assert.deepEqual((await ask('GET', '/listeners')).json[0].marked, { useful: 0, notUseful: 1 });
  assert.deepEqual((await ask('GET', '/overview')).json.listeners[0].marked, { useful: 0, notUseful: 1 });
  assert.deepEqual((await mark(w, null)).json, { listener: 'jobs', useful: 0, notUseful: 0 });
  assert.equal((await ask('GET', '/listeners')).json[0].marked, undefined);
  assert.equal((await mark('nope', true)).code, 404);
  assert.equal((await mark(w, 'yes')).code, 400);
});

test('only the person can say whether a wake was any use', async (t) => {
  const { wake, mark } = await start(t);
  const w = await wake('Designer');
  const r = await mark(w, true, { 'x-fourtheye-agent': 'claude-code' });
  assert.equal(r.code, 403);
  assert.match(r.json.error, /fourtheye useful/);
});

test('a replay says which of the marked wakes a changed rule keeps', async (t) => {
  const { ask, wake, mark, def } = await start(t);
  await mark(await wake('Senior designer'), true);
  await mark(await wake('Product design lead'), true);
  await mark(await wake('Design intern'), false);
  await mark(await wake('Interior design'), false);
  const replay = async (when) => (await ask('POST', '/replay', { definition: { ...def, when } })).json.report;
  assert.match((await ask('POST', '/replay', { id: 'jobs' })).json.report, /Design intern.*not useful/);
  assert.match(await replay(def.when), /You marked 2 wakes useful: this rule keeps both\. Of 2 not useful, it drops none\./);
  assert.match(await replay({ 'data.title': { contains: 'designer' } }), /You marked 2 wakes useful: this rule keeps 1\. Of 2 not useful, it drops both\./);
  await mark(await wake('Graphic designer'), null);
  assert.match(await replay({ 'data.title': { contains: 'designer' } }), /It would have missed: Product design lead/);
});

test('marks outlive the week of history and a restart, in a file only you can read, and go with the listener', async (t) => {
  const { d, keep, ask, wake, mark, def } = await start(t);
  await mark(await wake('Senior designer'), true);
  const file = path.join(keep, readdirSync(keep).find((f) => f.endsWith('.marks.json')));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  d.listeners.get('jobs').listener.history.remove();
  await d.add({ ...def, limit: { perHour: 5 } }); // an edit starts it again
  assert.deepEqual((await ask('GET', '/listeners')).json[0].marked, { useful: 1, notUseful: 0 });
  const { json } = await ask('POST', '/replay', { definition: { ...def, when: { 'data.title': 'Chef' } } });
  assert.match(json.report, /You marked 1 wake useful: this rule keeps none/);
  await ask('DELETE', '/listeners/jobs');
  assert.equal(existsSync(file), false);
});

test('without history the verdict is kept, and not what the event said', async (t) => {
  const { keep, ask, wake, mark } = await start(t, { history: false });
  await mark(await wake('Secret designer'), false);
  const all = new Marks('jobs', keep).all;
  assert.deepEqual([all.length, all[0].useful, all[0].events], [1, false, []]);
  assert.doesNotMatch(JSON.stringify(all), /Secret/);
  assert.doesNotMatch((await ask('POST', '/replay', { id: 'jobs' })).json.report, /You marked/);
});

test('one wake for several events is one mark, kept if any of them still matches', () => {
  const marks = new Marks('b', tmp());
  marks.set('w1', true, [{ key: '1', time: 't', data: { title: 'Designer' } }, { key: '2', time: 't', data: { title: 'Design intern' } }]);
  assert.deepEqual(marks.against(normalize({ ...DEF, when: { 'data.title': 'Designer' } })), { useful: 1, kept: 1, missed: [], notUseful: 0, dropped: 0 });
});

test('the page points at a listener whose wakes you keep marking as not useful', () => {
  const now = Date.now();
  const l = { status: 'running', createdAt: now, lastMatchAt: now, sources: [{}], recent: [] };
  const of = (...v) => v.map((useful) => ({ useful }));
  assert.equal(worthALook({ ...l, marks: of(false, false, true, true, true) }, now), null);
  assert.equal(worthALook({ ...l, marks: of(false, false) }, now), null, 'too few to say');
  assert.match(worthALook({ ...l, marks: of(true, false, false, true, false, false) }, now), /4 of the last 5 wakes you marked were not useful/);
});

test('fourtheye recent shows the id to mark, and fourtheye useful and useless mark it', async (t) => {
  const { d, wake } = await start(t);
  const w = await wake('Designer');
  const run = async (...args) => (await promisify(execFile)(process.execPath, ['src/cli.js', ...args], { env: { ...process.env, FOURTHEYE_PORT: String(d.port), FOURTHEYE_TOKEN: TOKEN } })).stdout;
  assert.match(await run('recent', 'jobs'), new RegExp(`wake ${w}`));
  assert.match(await run('useful', w), /jobs: marked useful/);
  assert.match(await run('recent', 'jobs'), new RegExp(`wake ${w}, useful`));
  assert.match(await run('useless', w), /jobs: marked not useful/);
  await assert.rejects(run('useful', 'nope'), /no wake nope/);
});
