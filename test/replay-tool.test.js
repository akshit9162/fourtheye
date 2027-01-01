// An agent can see what a listener would have done last week before it asks for it.
import { sink, tmp, until } from './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Daemon } from '../src/daemon.js';
import { TOOLS } from '../src/mcp.js';

const replay = (args) => TOOLS.find((t) => t.name === 'replay_listener').run(args, 'some-agent');

async function daemon(t) {
  const d = await new Daemon({ dir: tmp(), port: 0, stateDir: tmp() }).start();
  process.env.FOURTHEYE_PORT = String(d.port);
  t.after(() => { delete process.env.FOURTHEYE_PORT; return d.stop(); });
  return d;
}

test('a listener that is not added yet is replayed from what its source holds', async (t) => {
  await daemon(t);
  const ago = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
  const jobs = createServer((_, res) => res.end(JSON.stringify({ jobs: [{ id: 1, title: 'Product designer', created_at: ago(5) }, { id: 2, title: 'Engineer', created_at: ago(9) }, { id: 3, title: 'Designer', created_at: ago(900) }] })));
  await new Promise((r) => jobs.listen(0, '127.0.0.1', r));
  t.after(() => { jobs.closeAllConnections(); jobs.close(); });
  const definition = { source: { type: 'poll', url: `http://127.0.0.1:${jobs.address().port}/`, items: 'jobs', key: 'id' }, when: { 'data.title': { contains: 'design' } } };
  const r = await replay({ definition });
  assert.equal(r.wakes, 1);
  assert.match(r.report, /Product designer/);
  assert.equal((await replay({ definition, span: '60d' })).wakes, 2);
});

test('a running listener is replayed by its id, or with an edit, and nothing runs', async (t) => {
  const d = await daemon(t);
  const out = sink();
  const def = { id: 'parcel', source: { type: 'webhook' }, when: { 'data.status': 'late' }, do: out.action };
  await d.add(def);
  const send = (status) => fetch(`http://127.0.0.1:${d.port}/hooks/parcel`, { method: 'POST', body: JSON.stringify({ status }) });
  await send('late');
  await send('lost');
  await until(async () => out.read().length === 1 && (await replay({ id: 'parcel' })).events === 2);
  assert.equal((await replay({ id: 'parcel' })).wakes, 1);
  assert.equal((await replay({ definition: { ...def, when: { 'data.status': { in: ['late', 'lost'] } } } })).wakes, 2);
  assert.equal(out.read().length, 1);
  await assert.rejects(replay({ id: 'nope' }), /no such listener/);
  await assert.rejects(replay({}), /"id" or "definition"/);
});

test('a good test points to the replay, and words in a field nothing reads are refused before the person is asked', async (t) => {
  const d = await daemon(t);
  const tool = (name, definition) => TOOLS.find((x) => x.name === name).run({ definition }, 'some-agent');
  const feed = createServer((_, res) => res.end('{"jobs":[{"id":1,"title":"Designer"}]}'));
  await new Promise((r) => feed.listen(0, '127.0.0.1', r));
  t.after(() => { feed.closeAllConnections(); feed.close(); });
  const def = { id: 'jobs', source: { type: 'poll', url: `http://127.0.0.1:${feed.address().port}/`, items: 'jobs', key: 'id' } };
  assert.match((await tool('test_listener', def)).next, /replay_listener/);
  const wrong = { ...def, do: { type: 'notify', title: 'Job', message: '{{data.title}}' } };
  const tested = await tool('test_listener', wrong);
  assert.equal(tested.ok, false);
  assert.match(tested.problems.join(), /notify doesn't read "message"; put the words in "text"/);
  assert.equal(tested.next, undefined);
  await assert.rejects(tool('add_listener', wrong), /put the words in "text"/);
  assert.deepEqual(d.proposals.list(), []);
  assert.equal((await tool('add_listener', { ...def, do: { type: 'notify', text: '{{data.title}}' } })).id, 'jobs');
});

test('an agent cannot run a command by replaying a listener', async (t) => {
  await daemon(t);
  await assert.rejects(replay({ definition: { source: { type: 'mcp', command: 'touch /tmp/x', tool: 'a', items: 'b' } } }), /would run a command or a tool/);
});
