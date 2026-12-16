import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { sink, tmp, until } from './helpers.js';
import { Listener, normalize } from '../src/listener.js';
import { parseFeed } from '../src/sources/poll.js';

async function serve(handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('poll: existing jobs are the baseline, a new job fires once, unchanged answers use 304', async () => {
  const jobs = [{ id: 1, title: 'SDE 1' }, { id: 2, title: 'Data Analyst' }];
  let requests = 0;
  let notModified = 0;
  const srv = await serve((req, res) => {
    requests++;
    const etag = `"v${jobs.length}"`;
    if (req.headers['if-none-match'] === etag) {
      notModified++;
      res.writeHead(304).end();
      return;
    }
    res.writeHead(200, { etag, 'content-type': 'application/json' }).end(JSON.stringify({ jobs }));
  });
  const out = sink();
  const l = new Listener(
    normalize({
      id: 'board',
      source: { type: 'poll', url: srv.url, items: 'jobs', key: 'id', every: '30ms', max: '60ms', hostGap: '0ms' },
      do: out.action,
    }),
    { stateDir: tmp(), onAlert: () => {} },
  ).start();
  await until(() => notModified >= 1);
  assert.equal(out.read().length, 0, 'jobs that were already up do not fire');
  jobs.push({ id: 3, title: 'Forward Deployed Engineer' });
  await until(() => out.read().length === 1);
  assert.equal(out.read()[0].data.title, 'Forward Deployed Engineer');
  assert.ok(requests >= 3);
  await l.stop();
  srv.close();
});

test('sse: each event is delivered with its id', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('id: 1\ndata: {"price": 10}\n\n');
    res.write(': keepalive\n\nid: 2\nevent: tick\ndata: {"price": 11}\n\n');
  });
  const out = sink();
  const l = new Listener(normalize({ id: 'prices', source: { type: 'sse', url: srv.url }, do: out.action }), {
    stateDir: tmp(),
    onAlert: () => {},
  }).start();
  await until(() => out.read().length === 2);
  assert.deepEqual(out.read().map((s) => [s.key, s.data.price]), [['1', 10], ['2', 11]]);
  assert.equal(out.read()[1].type, 'tick');
  await l.stop();
  srv.close();
});

test('parseFeed reads RSS items and Atom entries', () => {
  const rss = '<rss><channel><item><title>A</title><link>https://a</link><guid>g1</guid></item></channel></rss>';
  const atom = '<feed><entry><title><![CDATA[B]]></title><link href="https://b"/><id>e1</id></entry></feed>';
  assert.deepEqual(parseFeed(rss)[0], { title: 'A', link: 'https://a', id: 'g1', published: undefined, summary: undefined });
  assert.equal(parseFeed(atom)[0].title, 'B');
  assert.equal(parseFeed(atom)[0].link, 'https://b');
});

test('a list of bare values keys each item by its value, even with a key path set', async () => {
  const { default: poll } = await import('../src/sources/poll.js');
  const server = createServer((req, res) => res.end(JSON.stringify([101, 102, 103])));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const ac = new AbortController();
  const ctx = { signal: ac.signal, cursor: {}, ok() {}, fail() {} };
  const keys = [];
  for await (const ev of poll({ url: `http://127.0.0.1:${server.address().port}/`, items: '.', key: 'id', hostGap: '0s' }, ctx)) {
    keys.push(ev.key);
    if (keys.length === 3) ac.abort();
  }
  assert.deepEqual(keys, ['101', '102', '103']);
  server.close();
});

test('a page that goes back to an earlier state is a change again', async () => {
  let body = 'up';
  const server = createServer((_, res) => res.end(body));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = sink();
  const url = `http://127.0.0.1:${server.address().port}/`;
  const listener = new Listener(
    normalize({ id: 'status', source: { type: 'poll', url, every: '20ms', max: '20ms', hostGap: '1ms' }, do: out.action }),
    { stateDir: tmp(), onAlert: () => {} },
  ).start();
  try {
    await until(() => listener.describe().sources[0].okAt);
    for (const [i, next] of ['down', 'up', 'down'].entries()) {
      body = next;
      await until(() => out.read().length === i + 1, 3000);
    }
    assert.deepEqual(out.read().map((e) => e.data), ['down', 'up', 'down']);
  } finally {
    await listener.stop();
    server.close();
  }
});
