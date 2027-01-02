import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { tmp, until } from './helpers.js';
import { Daemon } from '../src/daemon.js';
import { testListener } from '../src/test-listener.js';

async function serve(body, status = 200) {
  const server = createServer((_, res) => { res.writeHead(status); res.end(JSON.stringify(body)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}

const jobs = { jobs: [{ id: 1, title: 'Intern' }, { id: 2, title: 'Manager' }] };

test('shows what a listener would send, without acting or saving', async () => {
  const site = await serve(jobs);
  const dir = tmp();
  const stateDir = tmp();
  const ran = path.join(tmp(), 'ran');
  const daemon = await new Daemon({ dir, port: 0, stateDir }).start();
  try {
    const definition = {
      id: 'jobs',
      source: { type: 'poll', url: site.url, items: 'jobs', key: 'id' },
      when: { 'data.title': { contains: 'intern' } },
      do: { type: 'command', run: `touch '${ran}'` },
    };
    const res = await fetch(`http://127.0.0.1:${daemon.port}/test`, { method: 'POST', body: JSON.stringify({ definition }) });
    const out = await res.json();
    assert.deepEqual(out.problems, []);
    assert.equal(out.ok, true);
    assert.deepEqual([out.seen, out.matched], [2, 1]);
    assert.deepEqual(out.events, [{ key: '1', data: { id: 1, title: 'Intern' } }]);
    assert.equal(existsSync(ran), false);
    assert.deepEqual([...readdirSync(dir), ...readdirSync(stateDir)], []);
    assert.equal(daemon.listeners.size, 0);
  } finally {
    site.close();
    await daemon.stop();
  }
});

test('says why a listener would send nothing', async () => {
  const site = await serve(jobs);
  const gone = await serve({}, 404);
  const source = { type: 'poll', url: site.url, items: 'jobs', key: 'id' };
  const tryIt = (def) => testListener(def, { seconds: 3 });
  try {
    const rule = await tryIt({ source, when: { 'data.title': 'Chef' } });
    assert.equal(rule.ok, false);
    assert.match(rule.problems[0], /"when" rule dropped all 2 events/);
    assert.deepEqual(rule.dropped, { key: '1', data: jobs.jobs[0] });

    const items = await tryIt({ source: { ...source, items: 'results' } });
    assert.match(items.problems[0], /found 0 items/);
    assert.match(items.notes[0], /"results" is not in the answer, which has: jobs/);

    assert.match((await tryIt({ source: { ...source, key: 'slug' } })).problems[0], /"slug" is missing from 2 of 2 items/);
    assert.match((await tryIt({ source: { ...source, dedupe: { from: 'data.title', match: '^.' }, url: site.url } })).problems.join(), /^$/);
    assert.match((await tryIt({ source: { ...source, dedupe: { from: 'data.title', match: 'n' } } })).problems[0], /same key \(n\)/);
    assert.match((await tryIt({ source: { type: 'poll', url: gone.url } })).problems[0], /HTTP 404/);
    await assert.rejects(tryIt({ source, when: { 'data.id': { near: 1 } } }), /"when" can't work: unknown rule operator "near"/);
    assert.match((await tryIt({ source: { type: 'webhook' } })).problems[0], /waits to be called/);
    assert.match((await tryIt({ source: { type: 'custom', module: './x.js' } })).problems[0], /fourtheye try/);
  } finally {
    site.close();
    gone.close();
  }
});

test('reads every item of a long list', async () => {
  const site = await serve({ jobs: Array.from({ length: 800 }, (_, id) => ({ id })) });
  try {
    const out = await testListener({ source: { type: 'poll', url: site.url, items: 'jobs', key: 'id' }, when: { 'data.id': 799 } }, { seconds: 5 });
    assert.deepEqual([out.ok, out.seen, out.matched], [true, 800, 1], out.problems.join());
  } finally {
    site.close();
  }
  const flood = await testListener({ source: { type: 'command', run: 'yes' } }, { seconds: 5 });
  assert.equal(flood.seen, 500);
  assert.match(flood.notes[0], /stopped after 500/);
});

test('watches a source that pushes, then stops it', async () => {
  const out = await testListener({ source: { type: 'command', run: 'echo \'{"n":1}\'; echo \'{"n":2}\'; exec sleep 30', key: 'n' } }, { seconds: 1 });
  assert.equal(out.ok, true, out.problems.join());
  assert.equal(out.seen, 2);
  assert.ok(out.durationMs < 5000);

  const quiet = await testListener({ source: { type: 'command', run: 'exec sleep 30' } }, { seconds: 1 });
  assert.equal(quiet.ok, true);
  assert.match(quiet.notes[0], /nothing arrived in 1s/);

  const broken = await testListener({ source: { type: 'command', run: 'echo no such topic >&2; exit 3' } }, { seconds: 5 });
  assert.match(broken.problems[0], /exited 3: no such topic/);
});

test('stopping a command source stops every process it started, pipelines included', async () => {
  // A unique sleep, so a stray one from elsewhere can't match.
  const alive = () => {
    try {
      execFileSync('pgrep', ['-f', 'sleep 41.73']);
      return true;
    } catch {
      return false; // pgrep exits 1 when nothing matches
    }
  };
  const out = await testListener({ source: { type: 'command', run: 'echo x; sleep 41.73 | cat' } }, { seconds: 1 });
  assert.equal(out.seen, 1);
  await until(() => !alive(), 3000);
});
